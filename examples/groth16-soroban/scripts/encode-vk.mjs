// Encodes build/verification_key.json into build/vk.json, the constructor
// argument of the contract (`stellar contract deploy ... -- --vk-file-path build/vk.json`).
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { encodeVerificationKey } from '../src/encode.mjs';

const build = fileURLToPath(new URL('../build/', import.meta.url));
const vk = JSON.parse(readFileSync(`${build}verification_key.json`, 'utf8'));
writeFileSync(`${build}vk.json`, `${JSON.stringify(encodeVerificationKey(vk), null, 2)}\n`);
console.log('Wrote build/vk.json');
