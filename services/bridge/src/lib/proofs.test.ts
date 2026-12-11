// Offline checks of the proof encoders: both chains read the same public
// signals at the circuits' indices, and the Stellar CLI gets the right argv.
//   node --import tsx --test src/lib/proofs.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import * as eth from "./eth.ts";
import { type Hex, type Proved, hex32 } from "./prover.ts";
import * as stellar from "./stellar.ts";

/** A proof whose public signal `i` is the number 1000 + i, so every field names the index it came from. */
const proved = (signals: number): Proved => ({
  proof: `0x${"ab".repeat(64)}${"cd".repeat(128)}${"ef".repeat(64)}`,
  words: Array.from({ length: 8 }, (_, i) => hex32(i + 1)),
  public_signals: Array.from({ length: signals }, (_, i) => hex32(1000 + i)),
});
const at = (i: number) => BigInt(1000 + i);

test("transact proofs read root, amount, hash, nullifiers, commitments and ciphertexts at their indices", () => {
  const p = proved(30);
  const e = eth.transactProof(p);
  assert.deepEqual([e.root, e.publicAmount, BigInt(e.extDataHash)], [at(23), at(24), at(25)]);
  assert.deepEqual([...e.inputNullifiers, e.outputCommitment0, e.outputCommitment1], [at(26), at(27), at(28), at(29)]);
  // Field-major ciphertexts: R.x and R.y pairs first, then each c column (docs/spec.md B8).
  assert.deepEqual(e.inputGvkCiphertexts[1], { r: { x: at(2), y: at(3) }, c1: at(9), c2: at(13), c3: at(17) });
  assert.deepEqual(e.outputGvkCiphertexts[0], { r: { x: at(4), y: at(5) }, c1: at(10), c2: at(14), c3: at(18) });
  assert.deepEqual(e.proof, [1n, 2n, 3n, 4n, 5n, 6n, 7n, 8n]);

  const s = stellar.transactProof(p);
  assert.deepEqual([s.root, s.public_amount, s.ext_data_hash], [String(at(23)), String(at(24)), hex32(at(25)).slice(2)]);
  assert.deepEqual(s.input_nullifiers, [String(at(26)), String(at(27))]);
  assert.deepEqual(s.output_gvk_ciphertexts[0], { r: { x: String(at(4)), y: String(at(5)) }, c1: String(at(10)), c2: String(at(14)), c3: String(at(18)) });
  assert.deepEqual(s.proof, { a: "ab".repeat(64), b: "cd".repeat(128), c: "ef".repeat(64) });
  assert.deepEqual([s.asp_membership_root, s.asp_non_membership_root], ["0", "0"]);
});

test("bridge-out proofs read C, the refund note and the deadline bucket at their indices", () => {
  const p = proved(46);
  const e = eth.bridgeOutProof(p);
  assert.deepEqual([e.root, BigInt(e.extDataHash), e.bridgeMessage, e.refundCommitment, e.deadlineBucket], [at(33), at(34), at(39), at(40), at(45)]);
  assert.deepEqual([...e.inputNullifiers, e.changeCommitment0, e.changeCommitment1], [at(35), at(36), at(37), at(38)]);
  assert.equal(e.ciphertexts.length, 6);
  assert.deepEqual(e.ciphertexts[5], { r: { x: at(10), y: at(11) }, c1: at(17), c2: at(23), c3: at(29) });

  const s = stellar.bridgeOutProof(p);
  assert.deepEqual([s.root, s.bridge_message, s.refund_commitment], [String(at(33)), String(at(39)), String(at(40))]);
  assert.equal(s.deadline_bucket, 1045);
  assert.deepEqual(s.ciphertexts[5], { r: { x: String(at(10)), y: String(at(11)) }, c1: String(at(17)), c2: String(at(23)), c3: String(at(29)) });
});

test("bridge-in proofs read the remote root, claim nullifier and deadline bucket at their indices", () => {
  const p = proved(23);
  const e = eth.bridgeInProof(p);
  assert.deepEqual([e.remoteRoot, BigInt(e.extDataHash), e.claimNullifier, e.outputCommitment0, e.outputCommitment1, e.deadlineBucket], [
    at(13), at(14), at(15), at(16), at(17), at(22),
  ]);
  assert.deepEqual(e.ciphertexts[1], { r: { x: at(2), y: at(3) }, c1: at(5), c2: at(7), c3: at(9) });

  const s = stellar.bridgeInProof(p);
  assert.deepEqual([s.remote_root, s.claim_nullifier, s.deadline_bucket], [String(at(13)), String(at(15)), 1022]);
});

test("hex32 pads any field form to 32 bytes", () => {
  const h: Hex = hex32(255n);
  assert.equal(h, `0x${"0".repeat(62)}ff`);
  assert.equal(hex32("0xff"), h);
  assert.equal(hex32("255"), h);
  assert.equal(hex32(255), h);
});

test("invoke arguments: JSON with decimal bigints, and one flag per mode", () => {
  const argv = stellar.invokeArgv("me", "CPOOL", "transact", { proof: { root: 5n }, note: "raw" });
  assert.deepEqual(argv, ["contract", "invoke", "--id", "CPOOL", "--source", "me", "--network", "testnet", "--", "transact", "--proof", '{"root":"5"}', "--note", "raw"]);
  assert.ok(stellar.invokeArgv("me", "C", "f", {}, "simulate").includes("--send=no"));
  assert.ok(stellar.invokeArgv("me", "C", "f", {}, "build").includes("--build-only"));
  // Flags go before `--`: after it they would be the function's own arguments.
  const built = stellar.invokeArgv("me", "C", "f", {}, "build");
  assert.ok(built.indexOf("--build-only") < built.indexOf("--"));
});
