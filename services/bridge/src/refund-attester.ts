// Refund attester (docs/spec.md B12): after each pending message's deadline plus
// the one-hour grace, decrypts the message's GVK ciphertext with the admin
// key, derives its claim nullifier, checks whether the other chain spent it,
// signs "claimed" (0x02, finalize) or "not claimed" (0x01, refund), and
// submits the settlement on the source chain.
//
// The messages come from the indexer (ZKROSS_INDEXER_URL): the Stellar RPC
// keeps about 7 days of events, so it cannot list them from the deploy
// ledger. Each candidate is confirmed pending on its pool before anything is
// signed. Sepolia claims are read at the finalized block, and only once that
// block is past the message's deadline. One failing message is logged and
// skipped; the others go on. Sepolia settlements are paid from the
// attester's own account (SEPOLIA_ATTESTER_KEY), not the root poster's.
//
//   tsx src/refund-attester.ts            loop every ZKROSS_ATTEST_INTERVAL s (300)
//   tsx src/refund-attester.ts --once
import { type Address, createPublicClient, createWalletClient, http } from "viem";
import { privateKeyToAccount, sign } from "viem/accounts";
import { sepolia } from "viem/chains";
import { SEPOLIA_CHAIN_ID, SEPOLIA_RPC, STELLAR_CHAIN_ID, deployments, env, links, need } from "./lib/config.ts";
import { poolAbi } from "./lib/eth.ts";
import { Indexer, type IndexedBridgeOut, type IndexerChain } from "./lib/indexer.ts";
import { runRounds } from "./lib/health.ts";
import * as zk from "./lib/prover.ts";
import * as stellar from "./lib/stellar.ts";

const S = deployments.stellarTestnet.zkross;
const E = deployments.sepolia.zkross;
const pub = createPublicClient({ chain: sepolia, transport: http(SEPOLIA_RPC) });

/** Seconds after a message's deadline before it may be settled (docs/spec.md B5). */
export const GRACE = 3600n;
/** Seconds per deadline bucket: a bucket is an hour number (docs/spec.md B5). */
const BUCKET = 3600n;
/** `BridgeStatus.Pending`, the `PendingMessage.status` of a message neither finalized nor refunded: the same number on both pools (docs/spec.md B12). */
const PENDING = 1;
/** The status byte an attestation signs (docs/spec.md B12). */
const ATTESTED = { notClaimed: 1, claimed: 2 } as const;
/** docs/spec.md B2: USDC is asset 1 on both pools. */
const USDC_ASSET_ID = "1";

export type Chain = "stellar" | "sepolia";
/** A bridge message as the attester sees it: its source chain, C, deadline bucket and GVK ciphertext. */
export type Message = { chain: Chain; c: bigint; deadline: bigint; ct: zk.Ct };
export type Settled = { chain: string; c: string; status: "finalized" | "refunded"; tx: string };
export type Failed = { chain: string; c: string; error: string };

/** The indexer's name for a chain. */
export const indexerChain = (c: Chain): IndexerChain => (c === "stellar" ? "stellar" : "ethereum");

/** The first second at which a message's deadline has passed. */
const deadlineSeconds = (m: Message) => m.deadline * BUCKET;

/** An indexed bridge out as a message, or null when it has no GVK ciphertext. */
export function messageOf(chain: Chain, b: IndexedBridgeOut): Message | null {
  const g = b.bridgeCiphertext;
  if (!g) return null;
  return {
    chain,
    c: BigInt(b.bridgeMessage),
    deadline: BigInt(b.deadlineBucket),
    ct: { r: { x: zk.hex32(g.rx), y: zk.hex32(g.ry) }, c1: zk.hex32(g.c1), c2: zk.hex32(g.c2), c3: zk.hex32(g.c3) },
  };
}

/** What a round reads and writes on the chains; tests replace it. */
export type Chains = {
  /** Is the message still pending on its source pool? */
  isPending(m: Message): Promise<boolean>;
  /** Was claim nullifier `cn` spent on the destination chain? null: cannot tell yet (wait). */
  claimed(m: Message, cn: bigint): Promise<boolean | null>;
  /** Signs and submits the settlement; returns a transaction link. */
  settle(m: Message, claimed: boolean): Promise<string>;
};

export type AttesterDeps = {
  indexer: Pick<Indexer, "bridgeOuts">;
  chains: Chains;
  claimNullifierOf(m: Message): bigint;
  now(): bigint;
};

/** Unsettled indexed messages past their deadline plus the grace, on both chains. */
export async function due(deps: Pick<AttesterDeps, "indexer" | "now">, chains: Chain[]): Promise<Message[]> {
  const now = deps.now();
  const out: Message[] = [];
  for (const chain of chains)
    for (const b of await deps.indexer.bridgeOuts(indexerChain(chain))) {
      if (b.settlement !== null) continue;
      const m = messageOf(chain, b);
      if (m && now >= deadlineSeconds(m) + GRACE) out.push(m);
    }
  return out;
}

/** One pass over the due messages. A message that fails is reported in `failed` and does not stop the others. */
export async function round(deps: AttesterDeps = liveDeps()): Promise<{ settled: Settled[]; failed: Failed[] }> {
  const settled: Settled[] = [];
  const failed: Failed[] = [];
  for (const m of await due(deps, E ? ["stellar", "sepolia"] : ["stellar"])) {
    try {
      if (!(await deps.chains.isPending(m))) continue;
      const isClaimed = await deps.chains.claimed(m, deps.claimNullifierOf(m));
      if (isClaimed === null) continue;
      const tx = await deps.chains.settle(m, isClaimed);
      settled.push({ chain: m.chain, c: m.c.toString(), status: isClaimed ? "finalized" : "refunded", tx });
    } catch (e) {
      failed.push({ chain: m.chain, c: m.c.toString(), error: (e as Error).message.split("\n")[0] });
    }
  }
  return { settled, failed };
}

// The live chains.

/** The claim nullifier of a message, from its GVK ciphertext decrypted with the admin key. */
export function claimNullifierOf(m: Message): bigint {
  const [n] = zk.decrypt(need("ZKROSS_GVK_PRIV"), [m.ct]).notes;
  const src = m.chain === "stellar" ? STELLAR_CHAIN_ID : SEPOLIA_CHAIN_ID;
  const dst = m.chain === "stellar" ? SEPOLIA_CHAIN_ID : STELLAR_CHAIN_ID;
  const r = zk.bridgeMessage({
    amount: n.amount,
    asset_id: USDC_ASSET_ID,
    src_chain: src.toString(),
    dst_chain: dst.toString(),
    recipient_pk: n.pk,
    claim_secret: n.blinding,
    deadline_bucket: m.deadline.toString(),
  });
  if (BigInt(r.bridge_message) !== m.c) throw new Error(`decrypted fields do not rebuild C ${m.c}`);
  return BigInt(r.claim_nullifier);
}

/** Reads a Sepolia claim at the finalized block; null while that block is not past the deadline (a claim may still land below it). */
export async function sepoliaClaimed(
  client: { getBlock(a: { blockTag: "finalized" }): Promise<{ number: bigint; timestamp: bigint }>; readContract(a: any): Promise<unknown> },
  pool: Address,
  m: Message,
  cn: bigint,
): Promise<boolean | null> {
  const block = await client.getBlock({ blockTag: "finalized" });
  if (block.timestamp < deadlineSeconds(m)) return null;
  return (await client.readContract({ address: pool, abi: poolAbi, functionName: "isClaimed", args: [cn], blockNumber: block.number })) as boolean;
}

/** The Sepolia account that pays for the attester's settlements: its own, never the root poster's. */
export const sepoliaSubmitter = () => privateKeyToAccount(need("SEPOLIA_ATTESTER_KEY") as `0x${string}`);

function liveChains(): Chains {
  const attester = () => need("ZKROSS_ATTESTER_KEY") as `0x${string}`;
  return {
    async isPending(m) {
      if (m.chain === "stellar") return stellar.view(S.pool, "get_pending_message", { bridge_message: m.c.toString() })?.status === PENDING;
      const p: any = await pub.readContract({ address: E.pool as Address, abi: poolAbi, functionName: "getPendingMessage", args: [m.c] });
      return Number(p.status) === PENDING;
    },
    async claimed(m, cn) {
      // A Stellar message is claimed on Sepolia, and the other way round. Stellar ledgers are final when closed.
      if (m.chain === "stellar") return sepoliaClaimed(pub as any, E.pool, m, cn);
      return stellar.view(S.pool, "is_claimed", { claim_nullifier: cn.toString() }) === true;
    },
    async settle(m, isClaimed) {
      const status = isClaimed ? ATTESTED.claimed : ATTESTED.notClaimed;
      const fn = isClaimed ? "finalize" : "refund";
      if (m.chain === "stellar") {
        const digest = stellar.view(S.pool, "attestation_digest", { bridge_message: m.c.toString(), status });
        const sig = await sign({ hash: `0x${digest}`, privateKey: attester(), to: "hex" });
        const { txHash } = stellar.invoke("zkross-attester", S.pool, fn, { bridge_message: m.c.toString(), attestation: sig.slice(2) });
        return links.stellarTx(txHash ?? "");
      }
      const digest = (await pub.readContract({ address: E.pool, abi: poolAbi, functionName: "attestationDigest", args: [m.c, status] })) as `0x${string}`;
      const sig = await sign({ hash: digest, privateKey: attester(), to: "hex" });
      const wallet = createWalletClient({ account: sepoliaSubmitter(), chain: sepolia, transport: http(SEPOLIA_RPC) });
      const hash = await wallet.writeContract({ address: E.pool, abi: poolAbi, functionName: fn, args: [m.c, sig] });
      const r = await pub.waitForTransactionReceipt({ hash });
      if (r.status !== "success") throw new Error(`${fn} reverted: ${hash}`);
      return links.sepoliaTx(hash);
    },
  };
}

/** The attester's dependencies on the live indexer and chains. */
export function liveDeps(): AttesterDeps {
  return { indexer: new Indexer(), chains: liveChains(), claimNullifierOf, now: () => BigInt(Math.floor(Date.now() / 1000)) };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await runRounds({
    name: "refund-attester",
    intervalMs: Number(env.ZKROSS_ATTEST_INTERVAL ?? 300) * 1000,
    once: process.argv.includes("--once"),
    healthPort: env.ZKROSS_ATTESTER_HEALTH_PORT ? Number(env.ZKROSS_ATTESTER_HEALTH_PORT) : undefined,
    round: async () => {
      const { settled, failed } = await round();
      for (const s of settled) console.log(`[refund-attester] ${s.chain} ${s.status} ${s.c}: ${s.tx}`);
      for (const f of failed) console.error(`[refund-attester] ${f.chain} ${f.c}: ${f.error}`);
      // A settlement that failed (account out of funds, RPC down) fails the round.
      return failed.length;
    },
  });
}
