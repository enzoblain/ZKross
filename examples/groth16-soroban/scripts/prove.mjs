// Proves the multiplier statement in Node, writes the snarkjs files and
// prints the Soroban arguments.
//
// Usage: node scripts/prove.mjs [a] [b] [tag]   (defaults: 3 11 42)
// Needs the keys from `npm run setup`; writes build/proof.json and
// build/public.json.
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as snarkjs from 'snarkjs';
import { encodeProof, encodePublicSignals } from '../src/encode.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const [a = '3', b = '11', tag = '42'] = process.argv.slice(2);

const { proof, publicSignals } = await snarkjs.groth16.fullProve(
  { a, b, tag },
  `${root}build/multiplier.wasm`,
  `${root}build/multiplier_final.zkey`,
);
writeFileSync(`${root}build/proof.json`, `${JSON.stringify(proof, null, 2)}\n`);
writeFileSync(`${root}build/public.json`, `${JSON.stringify(publicSignals, null, 2)}\n`);

console.log('public signals [c, tag]:', publicSignals.join(', '));
console.log(`--proof '${JSON.stringify(encodeProof(proof))}'`);
console.log(`--public_inputs '${JSON.stringify(encodePublicSignals(publicSignals))}'`);
// snarkjs keeps worker threads alive; nothing else is pending.
process.exit(0);
