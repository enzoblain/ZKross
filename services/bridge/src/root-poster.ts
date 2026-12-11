// Root poster (docs/history/hackathon/plan.md Phase 5, docs/spec.md B6):
// copies each chain's outbox root to the other chain. Stellar ledgers are
// final when closed. Ethereum roots are read at the block ZKROSS_ETH_ROOT_BLOCK
// names:
//   finalized (default)  ~15 min after a bridge out; can't be reorged away
//   safe                 ~7-12 min; a reorg past it is very unlikely
//   <n>                  n blocks below the head, e.g. 3 (~1 min); testnet only
// A root posted from a block that is later reorged away would let a claim on
// Stellar spend liquidity for a bridge out that no longer exists.
// Holds its own keys (STELLAR poster identity, SEPOLIA_POSTER_KEY).
// Before posting, the root read from the source pool's RPC is checked against
// the outbox the indexer (ZKROSS_INDEXER_URL) rebuilt from that pool's events,
// which it reads from another source (the Stellar data lake, its own Sepolia
// RPC): a root they disagree on is not posted, and nothing is posted while the
// indexer reports a root-check mismatch for the source chain.
//
//   tsx src/root-poster.ts            loop every ZKROSS_POST_INTERVAL s (60)
//   tsx src/root-poster.ts --once     one round, then exit
import { type Address, createPublicClient, createWalletClient, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { SEPOLIA_RPC, deployments, env, links, need } from "./lib/config.ts";
import { poolAbi } from "./lib/eth.ts";
import { Indexer, type IndexerChain } from "./lib/indexer.ts";
import { heartbeat, serveHealth, untilNextRound } from "./lib/health.ts";
import * as stellar from "./lib/stellar.ts";

const STELLAR_POOL = deployments.stellarTestnet.zkross.pool as string;
const ETH_POOL = deployments.sepolia.zkross?.pool as Address | undefined;
const pub = createPublicClient({ chain: sepolia, transport: http(SEPOLIA_RPC) });

const ETH_ROOT_BLOCK = env.ZKROSS_ETH_ROOT_BLOCK ?? "finalized";
if (!["finalized", "safe"].includes(ETH_ROOT_BLOCK) && !/^\d+$/.test(ETH_ROOT_BLOCK)) {
  throw new Error(`ZKROSS_ETH_ROOT_BLOCK must be finalized, safe or a number of blocks, not "${ETH_ROOT_BLOCK}"`);
}

/** The Sepolia block whose outbox root may be posted (see ZKROSS_ETH_ROOT_BLOCK). */
async function ethRootBlock(): Promise<bigint> {
  if (ETH_ROOT_BLOCK === "finalized" || ETH_ROOT_BLOCK === "safe") {
    return (await pub.getBlock({ blockTag: ETH_ROOT_BLOCK })).number;
  }
  return (await pub.getBlockNumber()) - BigInt(ETH_ROOT_BLOCK);
}

export type Posted = { direction: string; root: string; tx: string };

/**
 * Throws unless the indexer agrees that `root` is the outbox root of `chain`'s
 * pool after `count` leaves, and has no root-check mismatch for that chain.
 */
export async function confirmRoot(indexer: Pick<Indexer, "outboxRoot" | "verified">, chain: IndexerChain, count: number, root: bigint) {
  if ((await indexer.verified(chain)) === false) throw new Error(`the indexer reports a root-check mismatch on ${chain}: not posting`);
  const indexed = await indexer.outboxRoot(chain, count);
  if (indexed === null) throw new Error(`the indexer has fewer than ${count} ${chain} outbox leaves yet: not posting`);
  if (indexed !== root) throw new Error(`the ${chain} outbox root ${root} disagrees with the indexer's ${indexed} at ${count} leaves: not posting`);
}

const indexer = new Indexer();

/** Stellar outbox root -> Sepolia pool. */
export async function postStellarRoot(): Promise<Posted | null> {
  if (!ETH_POOL) throw new Error("no Sepolia pool in deployments.json");
  const count = Number(stellar.view(STELLAR_POOL, "outbox_next_index"));
  if (count === 0) return null;
  const root = BigInt(stellar.view(STELLAR_POOL, "get_outbox_root"));
  const known = await pub.readContract({ address: ETH_POOL, abi: poolAbi, functionName: "isKnownRemoteRoot", args: [root] });
  if (known) return null;
  // The two views may straddle a ledger: then the root and the count disagree and the check refuses until the next round.
  await confirmRoot(indexer, "stellar", count, root);
  const wallet = createWalletClient({ account: privateKeyToAccount(need("SEPOLIA_POSTER_KEY") as `0x${string}`), chain: sepolia, transport: http(SEPOLIA_RPC) });
  const hash = await wallet.writeContract({ address: ETH_POOL, abi: poolAbi, functionName: "postRemoteRoot", args: [root] });
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== "success") throw new Error(`postRemoteRoot reverted: ${hash}`);
  return { direction: "Stellar -> Sepolia", root: root.toString(), tx: links.sepoliaTx(hash) };
}

/** Sepolia outbox root (at ethRootBlock) -> Stellar pool. */
export async function postEthereumRoot(): Promise<Posted | null> {
  if (!ETH_POOL) throw new Error("no Sepolia pool in deployments.json");
  // Both reads at the same block, so the root matches the leaf count.
  const blockNumber = await ethRootBlock();
  const read = (functionName: string) =>
    pub.readContract({ address: ETH_POOL, abi: poolAbi, functionName, blockNumber } as any) as Promise<bigint>;
  const count = Number(await read("outboxNextIndex"));
  if (count === 0) return null;
  const root = await read("getOutboxRoot");
  if (stellar.view(STELLAR_POOL, "is_known_remote_root", { root: root.toString() }) === true) return null;
  await confirmRoot(indexer, "ethereum", count, root);
  const { txHash } = stellar.invoke("zkross-poster", STELLAR_POOL, "post_remote_root", { root: root.toString() });
  return { direction: "Sepolia -> Stellar", root: root.toString(), tx: links.stellarTx(txHash ?? "") };
}

/** Directions that failed in the latest round, for the heartbeat. */
let failures = 0;

export async function round(): Promise<Posted[]> {
  const out: Posted[] = [];
  failures = 0;
  for (const f of [postStellarRoot, postEthereumRoot]) {
    try {
      const p = await f();
      if (p) out.push(p);
    } catch (e) {
      failures++;
      console.error(`[root-poster] ${f.name}: ${(e as Error).message}`);
    }
  }
  return out;
}

/**
 * Posts roots every ZKROSS_POST_INTERVAL seconds (60), or once. Reports its
 * liveness to the relayer's /health when run in the same process, and on
 * ZKROSS_POSTER_HEALTH_PORT (loopback) when that is set.
 */
export async function runRootPoster(once = false) {
  const interval = Number(env.ZKROSS_POST_INTERVAL ?? 60) * 1000;
  const hb = heartbeat("root-poster", interval);
  if (!once && env.ZKROSS_POSTER_HEALTH_PORT) serveHealth(hb, Number(env.ZKROSS_POSTER_HEALTH_PORT));
  for (;;) {
    const roundStart = Date.now();
    try {
      for (const p of await round()) console.log(`[root-poster] ${p.direction} root ${p.root}: ${p.tx}`);
      hb.beat(failures > 0 ? new Error("a direction failed") : undefined);
    } catch (e) {
      console.error(`[root-poster] ${(e as Error).message}`);
      hb.beat(e);
    }
    if (once) break;
    await new Promise((r) => setTimeout(r, untilNextRound(roundStart, interval)));
  }
}

if (import.meta.url === `file://${process.argv[1]}`) await runRootPoster(process.argv.includes("--once"));
