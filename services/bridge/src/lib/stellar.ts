// The Stellar pool from TypeScript. Calls go through the `stellar` CLI, which
// converts JSON arguments using the contract's own spec and simulates before
// sending; events are read with the Stellar SDK's RPC client.
import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { rpc, scValToNative, type xdr } from "@stellar/stellar-sdk";
import { STELLAR_RPC, env } from "./config.ts";
import { type Ct, type Hex, type Proved, bridgeInSignals, bridgeOutSignals, hex32, transactSignals } from "./prover.ts";

export { hex32 };

/** The CLI prints whole transactions and long errors: allow more than Node's 1 MiB default. */
const MAX_BUFFER = 64 * 1024 * 1024;
const execFileAsync = promisify(execFile);
const server = new rpc.Server(STELLAR_RPC);

export type Invoked = { result: any; txHash?: string };

/**
 * The `stellar contract invoke` arguments. `mode` is `send` (simulate, sign
 * and submit), `simulate` (a read) or `build` (the unsigned, unsimulated
 * transaction). Non-string arguments are passed as JSON, bigints as decimals.
 */
export function invokeArgv(
  source: string,
  contract: string,
  fn: string,
  args: Record<string, unknown> = {},
  mode: "send" | "simulate" | "build" = "send",
): string[] {
  const argv = ["contract", "invoke", "--id", contract, "--source", source, "--network", "testnet"];
  if (mode === "simulate") argv.push("--send=no");
  if (mode === "build") argv.push("--build-only");
  argv.push("--", fn);
  for (const [k, v] of Object.entries(args)) argv.push(`--${k}`, typeof v === "string" ? v : JSON.stringify(v, bigintsAsDecimals));
  return argv;
}

function bigintsAsDecimals(_key: string, v: unknown) {
  return typeof v === "bigint" ? v.toString() : v;
}

/**
 * Runs `stellar contract invoke` synchronously; `send: false` only simulates
 * (a read). The result is the CLI's last output line, parsed as JSON when it
 * is JSON; the transaction hash is read from its log.
 * @throws with the tail of the CLI's output when it fails
 */
export function invoke(source: string, contract: string, fn: string, args: Record<string, unknown> = {}, send = true): Invoked {
  const r = spawnSync("stellar", invokeArgv(source, contract, fn, args, send ? "send" : "simulate"), { encoding: "utf8", maxBuffer: MAX_BUFFER });
  if (r.status !== 0) throw new Error(`stellar ${fn} failed: ${(r.stderr || r.stdout).trim().split("\n").slice(-6).join("\n")}`);
  const out = r.stdout.trim().split("\n").pop() ?? "";
  let result: any = out;
  try {
    result = JSON.parse(out);
  } catch {
    // Not JSON (a bare symbol or address): keep the text.
  }
  const txHash = r.stderr.match(/Signing transaction: ([0-9a-f]{64})/)?.[1];
  return { result, txHash };
}

/** The CLI identity reads simulate as: any funded account with no role on the pools. Never the
 * pool admin (zkross-deployer), whose key would otherwise have to sit on the service host. */
export const READER_IDENTITY = env.ZKROSS_STELLAR_READER_IDENTITY ?? "zkross-reader";
if (READER_IDENTITY === "zkross-deployer") throw new Error("ZKROSS_STELLAR_READER_IDENTITY must not be the pool admin identity");

/** The arguments of a read: a simulation as the reader identity. */
export const viewArgv = (contract: string, fn: string, args: Record<string, unknown> = {}) =>
  invokeArgv(READER_IDENTITY, contract, fn, args, "simulate");

/** Calls a view function by simulation, as the reader identity, and returns its result. */
export const view = (contract: string, fn: string, args: Record<string, unknown> = {}) => invoke(READER_IDENTITY, contract, fn, args, false).result;

/**
 * The unsigned, unsimulated transaction of a contract call (base64 XDR), with
 * JSON arguments encoded from the contract's spec. Asynchronous, so it never
 * blocks a long-running service.
 */
export async function buildInvoke(source: string, contract: string, fn: string, args: Record<string, unknown>): Promise<string> {
  const { stdout } = await execFileAsync("stellar", invokeArgv(source, contract, fn, args, "build"), { encoding: "utf8", maxBuffer: MAX_BUFFER });
  return stdout.trim().split("\n").pop() ?? "";
}

/** The shared Stellar RPC client. */
export { server as rpcServer };

export type StellarEvent = { name: string; topics: any[]; data: any; ledger: number; txHash: string };

/** Contract events from `startLedger` on (RPC keeps about 7 days). */
export async function events(contract: string, startLedger: number): Promise<StellarEvent[]> {
  const all: StellarEvent[] = [];
  let cursor: string | undefined;
  for (;;) {
    const filters = [{ type: "contract", contractIds: [contract] }];
    const req: any = cursor ? { cursor, filters, limit: 200 } : { startLedger, filters, limit: 200 };
    const res = await server.getEvents(req);
    for (const e of res.events) {
      const topics = e.topic.map((t: xdr.ScVal) => scValToNative(t));
      all.push({ name: String(topics[0]), topics, data: scValToNative(e.value), ledger: e.ledger, txHash: e.txHash });
    }
    // The RPC scans a bounded ledger range per request, so a short page is not
    // the end: stop only once the cursor no longer advances.
    if (res.events.length < 200 && res.cursor === cursor) break;
    cursor = res.cursor;
  }
  return all;
}

/** Note-tree leaves in index order, from NewCommitmentEvent. */
export function noteLeaves(evs: StellarEvent[]): Hex[] {
  const leaves: Hex[] = [];
  for (const e of evs) if (e.name === "new_commitment_event") leaves[Number(e.data.index)] = hex32(e.topics[1]);
  return leaves;
}

/** Outbox leaves (pairs (C, 0)), from BridgeOutEvent. */
export function outboxLeaves(evs: StellarEvent[]): Hex[] {
  const leaves: Hex[] = [];
  for (const e of evs)
    if (e.name === "bridge_out_event") {
      const i = Number(e.data.outbox_index);
      leaves[i] = hex32(e.topics[1]);
      leaves[i + 1] = hex32(0);
    }
  return leaves;
}

// Proof structs in the CLI's JSON form: field elements as decimal strings,
// byte strings as hex without 0x.

const dec = (h: Hex) => BigInt(h).toString();
const strip = (h: Hex) => h.slice(2);

/** The proof's a (G1, 64 bytes), b (G2, 128 bytes) and c (G1, 64 bytes), as hex. */
function groth16(p: Proved) {
  const b = strip(p.proof);
  return { a: b.slice(0, 128), b: b.slice(128, 384), c: b.slice(384, 512) };
}

function ct(c: Ct) {
  return { r: { x: dec(c.r.x), y: dec(c.r.y) }, c1: dec(c.c1), c2: dec(c.c2), c3: dec(c.c3) };
}

/** pool-gvk `Proof` from policy_tx_2_2_gvk_T public signals (open policy: no ASP roots). */
export function transactProof(p: Proved) {
  const s = transactSignals(p);
  return {
    proof: groth16(p),
    root: dec(s.root),
    input_nullifiers: s.inputNullifiers.map(dec),
    output_commitment0: dec(s.outputCommitments[0]),
    output_commitment1: dec(s.outputCommitments[1]),
    public_amount: dec(s.publicAmount),
    ext_data_hash: strip(s.extDataHash),
    asp_membership_root: "0",
    asp_non_membership_root: "0",
    output_gvk_ciphertexts: s.outputCiphertexts.map(ct),
    input_gvk_ciphertexts: s.inputCiphertexts.map(ct),
  };
}

/** pool-gvk `BridgeOutProof` from bridge_out public signals. */
export function bridgeOutProof(p: Proved) {
  const s = bridgeOutSignals(p);
  return {
    proof: groth16(p),
    root: dec(s.root),
    input_nullifiers: s.inputNullifiers.map(dec),
    change_commitment0: dec(s.changeCommitments[0]),
    change_commitment1: dec(s.changeCommitments[1]),
    bridge_message: dec(s.bridgeMessage),
    refund_commitment: dec(s.refundCommitment),
    deadline_bucket: Number(BigInt(s.deadlineBucket)),
    ext_data_hash: strip(s.extDataHash),
    ciphertexts: s.ciphertexts.map(ct),
  };
}

/** pool-gvk `BridgeInProof` from bridge_in public signals. */
export function bridgeInProof(p: Proved) {
  const s = bridgeInSignals(p);
  return {
    proof: groth16(p),
    remote_root: dec(s.remoteRoot),
    claim_nullifier: dec(s.claimNullifier),
    output_commitment0: dec(s.outputCommitments[0]),
    output_commitment1: dec(s.outputCommitments[1]),
    deadline_bucket: Number(BigInt(s.deadlineBucket)),
    ext_data_hash: strip(s.extDataHash),
    ciphertexts: s.ciphertexts.map(ct),
  };
}
