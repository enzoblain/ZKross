// Calls the native zkross-prover binary (prover/) for every hash, circuit
// input and proof, so no Poseidon2 is reimplemented here, and names the
// circuits' public signals once for both chains' proof encoders. Field
// elements are 0x-prefixed 32-byte big-endian hex strings.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// The prover binary and the circuits' keys are build outputs kept outside the
// checkout; each path can be overridden on its own.
const BUILD = process.env.ZKROSS_BUILD ?? path.join(os.homedir(), "zkross-build");
const BIN = process.env.ZKROSS_PROVER ?? path.join(BUILD, "prover-target/release/zkross-prover");
const CIRCUITS = process.env.ZKROSS_CIRCUITS ?? path.join(BUILD, "circuits");

/** BN254 scalar field size `r`. */
export const R = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
export type Hex = `0x${string}`;

/** Runs one prover subcommand and parses the JSON it prints. */
function run(args: string[]): any {
  const out = execFileSync(BIN, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return JSON.parse(out);
}

/** Passes `obj` to `f` as a JSON file in a private temporary folder, removed afterwards (requests can exceed argv limits). */
function withFile(obj: unknown, f: (p: string) => any): any {
  const p = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "zkp-")), "req.json");
  fs.writeFileSync(p, JSON.stringify(obj, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
  try {
    return f(p);
  } finally {
    fs.rmSync(path.dirname(p), { recursive: true, force: true });
  }
}

/** A field element (bigint, decimal or 0x-hex string, number) as 0x and 64 lowercase hex digits. */
export const hex32 = (v: bigint | string | number): Hex => `0x${BigInt(v).toString(16).padStart(64, "0")}`;

/** A random field element (for blindings, salts, claim secrets, keys). */
export function randomField(): Hex {
  const b = new Uint8Array(32);
  crypto.getRandomValues(b);
  return hex32(BigInt("0x" + Buffer.from(b).toString("hex")) % R);
}

export const pubkey = (sk: string): Hex => run(["pubkey", sk]).pk;
export const commitment = (amount: string, pk: string, blinding: string): Hex => run(["commitment", amount, pk, blinding]).commitment;
export const adminKey = (dPriv: string): { x: Hex; y: Hex } => run(["admin-key", dPriv]);
export const treeRoot = (levels: number, leaves: string[]): Hex => withFile({ levels, leaves }, (p) => run(["tree-root", p])).root;
export const bridgeMessage = (m: object): { bridge_message: Hex; claim_nullifier: Hex } =>
  withFile(m, (p) => run(["bridge-message", p]));
export const decrypt = (dPriv: string, ciphertexts: Ct[]): { notes: { pk: Hex; amount: string; blinding: Hex; commitment: Hex }[] } =>
  withFile(
    { d_priv: dPriv, ciphertexts: ciphertexts.map((c) => ({ rx: c.r.x, ry: c.r.y, c1: c.c1, c2: c.c2, c3: c.c3 })) },
    (p) => run(["decrypt", p])
  );

export type Built = { circuit: string; inputs: Record<string, unknown>; [k: string]: any };
export const buildTransact = (req: object): Built => withFile(req, (p) => run(["build-transact", p]));
export const buildBridgeOut = (req: object): Built => withFile(req, (p) => run(["build-bridge-out", p]));
export const buildBridgeIn = (req: object): Built => withFile(req, (p) => run(["build-bridge-in", p]));

/** A Groth16 proof: its 256 bytes (a, b, c uncompressed), the same as eight 32-byte words (Solidity form), and the public signals. */
export type Proved = { proof: Hex; words: Hex[]; public_signals: Hex[] };

/** Proves a request built by one of the `build*` functions with that circuit's key, witness graph and R1CS. */
export function prove(built: Built): Proved {
  const c = built.circuit;
  return withFile(built, (p) =>
    run([
      "prove",
      p,
      "--pk",
      path.join(CIRCUITS, `${c}_proving_key.bin`),
      "--graph",
      path.join(CIRCUITS, `${c}.graph.bin`),
      "--r1cs",
      path.join(CIRCUITS, `${c}.r1cs`),
    ])
  );
}

/** A Global View Key ciphertext: an ephemeral BabyJubJub point and three field elements. */
export type Ct = { r: { x: Hex; y: Hex }; c1: Hex; c2: Hex; c3: Hex };

/** Ciphertext `i` of `n` from field-major public signals (docs/spec.md A, B8). */
export function ciphertext(s: Hex[], i: number, n: number): Ct {
  return { r: { x: s[2 * i], y: s[2 * i + 1] }, c1: s[2 * n + i], c2: s[3 * n + i], c3: s[4 * n + i] };
}

// The public-signal layouts of the three circuits. Each starts with its GVK
// ciphertexts (five signals each), then the admin key D (two signals) and the
// nonce; the indices below follow from that. lib/eth.ts and lib/stellar.ts
// encode these named fields for their chain, so the layout lives here once.

/** policy_tx_2_2_gvk_T: 4 ciphertexts (in0, in1, out0, out1), D, nonce, root, publicAmount, extDataHash, 2 nullifiers, 2 commitments. */
export function transactSignals(p: Proved) {
  const s = p.public_signals;
  return {
    root: s[23],
    publicAmount: s[24],
    extDataHash: s[25],
    inputNullifiers: [s[26], s[27]],
    outputCommitments: [s[28], s[29]],
    inputCiphertexts: [ciphertext(s, 0, 4), ciphertext(s, 1, 4)],
    outputCiphertexts: [ciphertext(s, 2, 4), ciphertext(s, 3, 4)],
  };
}

/** bridge_out: 6 ciphertexts, D, nonce, root, extDataHash, 2 nullifiers, 2 change commitments, C, refund, scale, asset, src, dst, deadline. */
export function bridgeOutSignals(p: Proved) {
  const s = p.public_signals;
  return {
    root: s[33],
    extDataHash: s[34],
    inputNullifiers: [s[35], s[36]],
    changeCommitments: [s[37], s[38]],
    bridgeMessage: s[39],
    refundCommitment: s[40],
    deadlineBucket: s[45],
    ciphertexts: [0, 1, 2, 3, 4, 5].map((i) => ciphertext(s, i, 6)),
  };
}

/** bridge_in: 2 ciphertexts, D, nonce, remoteRoot, extDataHash, claim nullifier, 2 commitments, scale, asset, src, dst, deadline. */
export function bridgeInSignals(p: Proved) {
  const s = p.public_signals;
  return {
    remoteRoot: s[13],
    extDataHash: s[14],
    claimNullifier: s[15],
    outputCommitments: [s[16], s[17]],
    deadlineBucket: s[22],
    ciphertexts: [ciphertext(s, 0, 2), ciphertext(s, 1, 2)],
  };
}
