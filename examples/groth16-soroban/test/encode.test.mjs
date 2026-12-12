import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { scValToNative, xdr } from '@stellar/stellar-sdk';
import * as snarkjs from 'snarkjs';
import {
  BN254_P,
  BN254_R,
  encodeProof,
  encodePublicSignals,
  encodeVerificationKey,
  fieldToHex,
  g1ToHex,
  g2ToHex,
} from '../src/encode.mjs';
import { proofToScVal, publicInputsToScVal } from '../src/scval.mjs';

// snarkjs keeps a pool of worker threads on a global curve object; stop it
// or the test process never exits.
after(() => globalThis.curve_bn128?.terminate());

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (path) => JSON.parse(readFileSync(`${root}${path}`, 'utf8'));
const vk = read('contract/fixtures/snarkjs/verification_key.json');
const proof = read('contract/fixtures/snarkjs/proof.json');
const publicSignals = read('contract/fixtures/snarkjs/public.json');

// The proving tests need the keys from `npm run setup` (CI runs it first).
const keys = { wasm: `${root}build/multiplier.wasm`, zkey: `${root}build/multiplier_final.zkey` };
const noKeys = !existsSync(keys.zkey) && 'no keys in build/: run npm run setup';

test('the fixture proof verifies against the fixture key', async () => {
  assert.equal(await snarkjs.groth16.verify(vk, publicSignals, proof), true);
});

test('a fresh setup proves and verifies', { skip: noKeys }, async () => {
  const fresh = await snarkjs.groth16.fullProve({ a: '6', b: '7', tag: '1' }, keys.wasm, keys.zkey);
  assert.deepEqual(fresh.publicSignals, ['42', '1']);
  const freshVk = read('build/verification_key.json');
  assert.equal(await snarkjs.groth16.verify(freshVk, fresh.publicSignals, fresh.proof), true);
  // Its proof goes through the same encoder.
  assert.equal(encodeProof(fresh.proof).b.length, 256);
});

test('a factor equal to 1 cannot be proved', { skip: noKeys }, async () => {
  await assert.rejects(snarkjs.groth16.fullProve({ a: '1', b: '42', tag: '1' }, keys.wasm, keys.zkey));
});

test('a factor of 64 bits or more cannot be proved', { skip: noKeys }, async () => {
  // Without the range checks, a = 2, b = c / 2 mod r would "factor" any c.
  const c = 33n;
  const halfC = (c * ((BN254_R + 1n) / 2n)) % BN254_R;
  await assert.rejects(
    snarkjs.groth16.fullProve({ a: '2', b: halfC.toString(), tag: '1' }, keys.wasm, keys.zkey),
  );
  await assert.rejects(
    snarkjs.groth16.fullProve({ a: '2', b: (1n << 64n).toString(), tag: '1' }, keys.wasm, keys.zkey),
  );
});

test('encoded fixtures match the snarkjs fixtures', () => {
  // `npm run fixtures` rewrites both after a new setup or proof.
  assert.deepEqual(read('contract/fixtures/vk.json'), encodeVerificationKey(vk));
  assert.deepEqual(read('contract/fixtures/proof.json'), {
    proof: encodeProof(proof),
    public_inputs: encodePublicSignals(publicSignals),
  });
});

test('G2 coordinates are written imaginary part first', () => {
  const hex = g2ToHex([
    ['1', '2'],
    ['3', '4'],
    ['1', '0'],
  ]);
  const words = hex.match(/.{64}/g).map((w) => BigInt(`0x${w}`));
  assert.deepEqual(words, [2n, 1n, 4n, 3n]);
});

test('encoded sizes match the Soroban types', () => {
  const p = encodeProof(proof);
  assert.deepEqual([p.a.length, p.b.length, p.c.length], [128, 256, 128]);
  const k = encodeVerificationKey(vk);
  assert.equal(k.ic.length, vk.nPublic + 1);
  assert.equal(k.beta.length, 256);
});

test('field elements out of range are rejected', () => {
  assert.throws(() => fieldToHex(BN254_P, BN254_P), RangeError);
  assert.throws(() => fieldToHex(-1n, BN254_P), RangeError);
  assert.equal(fieldToHex(BN254_R - 1n, BN254_R).length, 64);
  assert.throws(() => encodePublicSignals([BN254_R.toString()]), RangeError);
});

test('field elements are written as 32 big-endian bytes', () => {
  assert.equal(fieldToHex('255', BN254_P), `${'0'.repeat(62)}ff`);
  assert.equal(fieldToHex(1n << 248n, BN254_P), `01${'0'.repeat(62)}`);
});

test('a point that is not affine (z = 1) is rejected', () => {
  // snarkjs always writes affine points; anything else is a different format.
  assert.throws(() => g1ToHex(['1', '2', '0']), /affine/);
  assert.throws(() => g2ToHex([['1', '2'], ['3', '4'], ['1', '1']]), /affine/);
});

test('a key that is not Groth16 on BN254 is rejected', () => {
  assert.throws(() => encodeVerificationKey({ ...vk, curve: 'bls12381' }));
  assert.throws(() => encodeVerificationKey({ ...vk, IC: vk.IC.slice(1) }));
});

test('contract arguments decode to the values the contract expects', () => {
  // Round trip through XDR, as the RPC server sees the arguments.
  const roundTrip = (scVal) => scValToNative(xdr.ScVal.fromXDR(scVal.toXDR('base64'), 'base64'));
  const encoded = encodeProof(proof);
  const decoded = roundTrip(proofToScVal(encoded));
  assert.deepEqual(Object.keys(decoded), ['a', 'b', 'c']);
  for (const key of ['a', 'b', 'c']) {
    assert.equal(Buffer.from(decoded[key]).toString('hex'), encoded[key]);
  }
  assert.deepEqual(
    roundTrip(publicInputsToScVal(encodePublicSignals(publicSignals))),
    publicSignals.map(BigInt),
  );
});
