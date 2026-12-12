/**
 * Converts snarkjs Groth16 JSON (proof, verification key, public signals) into
 * the byte layout the Soroban BN254 host functions expect.
 *
 * Soroban (like the EVM precompiles) takes:
 *   - field elements as 32-byte big-endian integers;
 *   - G1 points as x || y (64 bytes);
 *   - G2 points as x.c1 || x.c0 || y.c1 || y.c0 (128 bytes): imaginary part
 *     first. snarkjs JSON stores each Fp2 the other way round, as [c0, c1],
 *     so G2 coordinates must be swapped. Forgetting it is the most common bug.
 *
 * Every function returns lowercase hex strings without a 0x prefix, which the
 * Stellar CLI accepts for BytesN arguments and the browser turns into Buffers.
 *
 * This module has no dependency so that Node scripts, tests and the browser
 * page share one encoder.
 */

/** BN254 base field modulus p: point coordinates must be below it. */
export const BN254_P =
  21888242871839275222246405745257275088696311157297823662689037894645226208583n;

/** BN254 scalar field size r: every public input must be below it. */
export const BN254_R =
  21888242871839275222246405745257275088548364400416034343698204186575808495617n;

/**
 * Encodes a decimal string or bigint below `modulus` as 32 big-endian bytes.
 * @param {string|bigint} value
 * @param {bigint} modulus exclusive upper bound
 * @returns {string} 64 hex characters
 * @throws {RangeError} if the value is negative or not below the modulus
 */
export function fieldToHex(value, modulus) {
  const n = BigInt(value);
  if (n < 0n || n >= modulus) {
    throw new RangeError(`field element ${n} is out of range`);
  }
  return n.toString(16).padStart(64, '0');
}

/**
 * Encodes a snarkjs G1 point `[x, y, z]` (affine, z = 1) as 64 bytes.
 * @param {string[]} point
 * @returns {string} 128 hex characters
 */
export function g1ToHex(point) {
  assertAffine(point[2], '1');
  return fieldToHex(point[0], BN254_P) + fieldToHex(point[1], BN254_P);
}

/**
 * Encodes a snarkjs G2 point `[[x.c0, x.c1], [y.c0, y.c1], [z.c0, z.c1]]`
 * (affine, z = 1) as 128 bytes, imaginary part first.
 * @param {string[][]} point
 * @returns {string} 256 hex characters
 */
export function g2ToHex(point) {
  const [x, y, z] = point;
  assertAffine(z[0], '1');
  assertAffine(z[1], '0');
  return (
    fieldToHex(x[1], BN254_P) +
    fieldToHex(x[0], BN254_P) +
    fieldToHex(y[1], BN254_P) +
    fieldToHex(y[0], BN254_P)
  );
}

/**
 * Encodes a snarkjs `proof.json` as the contract's `Proof` struct.
 * @param {{pi_a: string[], pi_b: string[][], pi_c: string[]}} proof
 * @returns {{a: string, b: string, c: string}}
 */
export function encodeProof(proof) {
  return { a: g1ToHex(proof.pi_a), b: g2ToHex(proof.pi_b), c: g1ToHex(proof.pi_c) };
}

/**
 * Encodes a snarkjs `verification_key.json` as the contract's
 * `VerificationKey` struct.
 * @param {object} vk snarkjs Groth16 verification key on bn128
 * @returns {{alpha: string, beta: string, gamma: string, delta: string, ic: string[]}}
 * @throws {Error} if the key is not a Groth16 key on BN254
 */
export function encodeVerificationKey(vk) {
  if (vk.protocol !== 'groth16' || vk.curve !== 'bn128') {
    throw new Error(`expected a groth16 key on bn128, got ${vk.protocol} on ${vk.curve}`);
  }
  if (vk.IC.length !== vk.nPublic + 1) {
    throw new Error(`IC has ${vk.IC.length} points for ${vk.nPublic} public signals`);
  }
  return {
    alpha: g1ToHex(vk.vk_alpha_1),
    beta: g2ToHex(vk.vk_beta_2),
    gamma: g2ToHex(vk.vk_gamma_2),
    delta: g2ToHex(vk.vk_delta_2),
    ic: vk.IC.map(g1ToHex),
  };
}

/**
 * Checks snarkjs public signals and returns them as decimal strings, the form
 * the Stellar CLI and `nativeToScVal(..., { type: 'u256' })` accept.
 *
 * The contract rejects values ≥ r itself; checking here gives a clear error
 * before a transaction is built.
 * @param {string[]} signals
 * @returns {string[]}
 * @throws {RangeError} if a signal is not below r
 */
export function encodePublicSignals(signals) {
  return signals.map((s) => {
    fieldToHex(s, BN254_R);
    return BigInt(s).toString();
  });
}

/**
 * Checks one projective coordinate of a snarkjs point, which writes every
 * point in affine form (z = 1). Any other z means the input is not snarkjs
 * output, and dropping z would encode a different point.
 * @param {string} actual
 * @param {string} expected
 * @throws {Error} if they differ
 */
function assertAffine(actual, expected) {
  if (String(actual) !== expected) {
    throw new Error(`expected an affine point (z = ${expected}), got z = ${actual}`);
  }
}
