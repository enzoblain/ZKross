// The Ethereum pool from TypeScript: its ABI, proof structs in the contract's
// form, and tree leaves rebuilt from its events.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { type Address, type PublicClient, getAbiItem, parseAbi } from "viem";
import { REPO } from "./config.ts";
import { type Ct, type Hex, type Proved, bridgeInSignals, bridgeOutSignals, hex32, transactSignals } from "./prover.ts";

export { REPO };

const BUILT_ABI = path.join(REPO, "contracts/ethereum/out/ShieldedPool.sol/ShieldedPool.json");
/** ShieldedPool's ABI: from a local forge build, else the copy scripts/build/export-abi.sh commits for the frontend. */
export const poolAbi = fs.existsSync(BUILT_ABI)
  ? JSON.parse(fs.readFileSync(BUILT_ABI, "utf8")).abi
  : (await import(pathToFileURL(path.join(REPO, "apps/frontend/src/lib/abi/shielded-pool.ts")).href)).shieldedPoolAbi;

/** The ERC-20 calls the scripts make (`mint` exists only on the local MockUSDC). */
export const erc20Abi = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function approve(address, uint256) returns (bool)",
  "function transfer(address, uint256) returns (bool)",
  "function mint(address, uint256)",
]);

const words8 = (p: Proved) => p.words.map(BigInt) as readonly bigint[];

function ct(c: Ct) {
  return { r: { x: BigInt(c.r.x), y: BigInt(c.r.y) }, c1: BigInt(c.c1), c2: BigInt(c.c2), c3: BigInt(c.c3) };
}

/** ShieldedPool's `Proof` from policy_tx_2_2_gvk_T public signals. */
export function transactProof(p: Proved) {
  const s = transactSignals(p);
  return {
    proof: words8(p),
    root: BigInt(s.root),
    inputNullifiers: s.inputNullifiers.map(BigInt),
    outputCommitment0: BigInt(s.outputCommitments[0]),
    outputCommitment1: BigInt(s.outputCommitments[1]),
    publicAmount: BigInt(s.publicAmount),
    extDataHash: s.extDataHash,
    outputGvkCiphertexts: s.outputCiphertexts.map(ct),
    inputGvkCiphertexts: s.inputCiphertexts.map(ct),
  };
}

/** ShieldedPool's `BridgeOutProof` from bridge_out public signals. */
export function bridgeOutProof(p: Proved) {
  const s = bridgeOutSignals(p);
  return {
    proof: words8(p),
    root: BigInt(s.root),
    inputNullifiers: s.inputNullifiers.map(BigInt),
    changeCommitment0: BigInt(s.changeCommitments[0]),
    changeCommitment1: BigInt(s.changeCommitments[1]),
    bridgeMessage: BigInt(s.bridgeMessage),
    refundCommitment: BigInt(s.refundCommitment),
    deadlineBucket: BigInt(s.deadlineBucket),
    extDataHash: s.extDataHash,
    ciphertexts: s.ciphertexts.map(ct),
  };
}

/** ShieldedPool's `BridgeInProof` from bridge_in public signals. */
export function bridgeInProof(p: Proved) {
  const s = bridgeInSignals(p);
  return {
    proof: words8(p),
    remoteRoot: BigInt(s.remoteRoot),
    claimNullifier: BigInt(s.claimNullifier),
    outputCommitment0: BigInt(s.outputCommitments[0]),
    outputCommitment1: BigInt(s.outputCommitments[1]),
    deadlineBucket: BigInt(s.deadlineBucket),
    extDataHash: s.extDataHash,
    ciphertexts: s.ciphertexts.map(ct),
  };
}

/** Note-tree leaves in index order, from NewCommitment events. */
export async function noteLeaves(client: PublicClient, pool: Address, fromBlock: bigint): Promise<Hex[]> {
  const logs = await client.getLogs({ address: pool, event: getAbiItem({ abi: poolAbi, name: "NewCommitment" }) as any, fromBlock });
  const leaves: Hex[] = [];
  for (const l of logs as any[]) leaves[Number(l.args.index)] = hex32(l.args.commitment);
  return leaves;
}

/** Outbox leaves (pairs (C, 0)) in index order, from BridgeOut events. */
export async function outboxLeaves(client: PublicClient, pool: Address, fromBlock: bigint): Promise<Hex[]> {
  const logs = await client.getLogs({ address: pool, event: getAbiItem({ abi: poolAbi, name: "BridgeOut" }) as any, fromBlock });
  const leaves: Hex[] = [];
  for (const l of logs as any[]) {
    const i = Number(l.args.outboxIndex);
    leaves[i] = hex32(l.args.bridgeMessage);
    leaves[i + 1] = hex32(0);
  }
  return leaves;
}
