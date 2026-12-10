// Turns the latest setup and proof in build/ into the committed fixtures:
//   contract/fixtures/snarkjs/   the snarkjs files as they are
//   contract/fixtures/vk.json     VerificationKey struct (constructor argument)
//   contract/fixtures/proof.json  { proof, public_inputs } in the Soroban layout
// Run after `npm run setup` and `npm run prove` when the circuit changes. The
// encoder tests check the encoded files still match the snarkjs ones.
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  encodeProof,
  encodePublicSignals,
  encodeVerificationKey,
} from '../src/encode.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (path) => JSON.parse(readFileSync(`${root}${path}`, 'utf8'));
const write = (path, value) =>
  writeFileSync(`${root}${path}`, `${JSON.stringify(value, null, 2)}\n`);

for (const name of ['verification_key.json', 'proof.json', 'public.json']) {
  copyFileSync(`${root}build/${name}`, `${root}contract/fixtures/snarkjs/${name}`);
}
write('contract/fixtures/vk.json', encodeVerificationKey(read('build/verification_key.json')));
write('contract/fixtures/proof.json', {
  proof: encodeProof(read('build/proof.json')),
  public_inputs: encodePublicSignals(read('build/public.json')),
});
console.log('Wrote contract/fixtures/ from build/');
