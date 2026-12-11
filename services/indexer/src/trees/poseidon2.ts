// SPP's Poseidon2 Merkle node hash (`soroban_utils::poseidon2_compress`,
// docs/spec.md A: `compress(l, r) = perm_t2(l, r)[0] + l`) and the tree's zero
// hashes, in TypeScript. The round constants and zero hashes are read from
// the vector file the Solidity port is generated from
// (contracts/ethereum/test/fixtures/spp/poseidon2_vectors.json, taken out of
// SPP's own code), so no constant is copied by hand; poseidon2.test.ts checks
// the result against that file's vectors.
//
// Why not the `zkross-prover` WebAssembly module, as docs/indexer.md first
// planned: it only exists after `scripts/build/stage-zk.sh` (a Rust and
// wasm-bindgen build), which CI does not run, so the tree tests would be
// skipped there. The trees only need `compress`, which is short.
import fs from 'node:fs'
import path from 'node:path'

import { REPO } from '../config.ts'

/** BN254 scalar field size `r`. */
export const R = 0x30644e72e131a029b85045b68181585d2833e84879b9709143e1f593f0000001n

export const VECTORS_FILE = path.join(REPO, 'contracts/ethereum/test/fixtures/spp/poseidon2_vectors.json')

type Params = { d: number; rounds_f: number; rounds_p: number; mat_diag_m_1: number[]; round_constants: string[][] }
const vectors = JSON.parse(fs.readFileSync(VECTORS_FILE, 'utf8')) as { t2: Params; zero_hashes: string[] }

/** The t = 2 round constants, one row per round: 4 full, 56 partial (first entry only), 4 full. */
const RC: bigint[][] = (() => {
  const p = vectors.t2
  if (p.d !== 5 || p.rounds_f !== 8 || p.rounds_p !== 56 || p.round_constants.length !== 64 || p.mat_diag_m_1.join() !== '1,2') {
    throw new Error(`${VECTORS_FILE}: unexpected Poseidon2 t = 2 parameters`)
  }
  return p.round_constants.map((row) => row.map((c) => BigInt(c)))
})()

const sbox = (x: bigint) => {
  const x2 = (x * x) % R
  return (((x2 * x2) % R) * x) % R
}

/**
 * SPP's Merkle node: the Poseidon2 t = 2 permutation of [left, right], first
 * output plus `left`.
 * @throws when an input is not below `r` (SPP's contract panics there)
 */
export function compress(left: bigint, right: bigint): bigint {
  if (left < 0n || right < 0n || left >= R || right >= R) throw new Error('Poseidon2 input is not a field element')
  let a = left
  let b = right
  // External matrix circ(2, 1): x_i += a + b.
  let s = (a + b) % R
  a = (a + s) % R
  b = (b + s) % R
  for (let i = 0; i < 64; i++) {
    const row = RC[i]!
    if (i < 4 || i >= 60) {
      a = sbox((a + row[0]!) % R)
      b = sbox((b + row[1]!) % R)
      s = (a + b) % R
      a = (a + s) % R
      b = (b + s) % R
    } else {
      // Partial round: S-box on the first element; internal matrix sum + diag(1, 2) * x.
      a = sbox((a + row[0]!) % R)
      s = (a + b) % R
      a = (s + a) % R
      b = (s + 2n * b) % R
    }
  }
  return (a + left) % R
}

/** `ZERO[i]`: the root of an empty subtree of height `i` (`ZERO[0]` is the "XLM" empty leaf). */
export const ZERO: readonly bigint[] = vectors.zero_hashes.map((z) => BigInt(z))
