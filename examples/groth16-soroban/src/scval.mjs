/**
 * Turns the hex output of `encode.mjs` into Soroban contract arguments for
 * `@stellar/stellar-sdk`. Used by the browser page and the tests.
 */
import { Buffer } from 'buffer';
import { nativeToScVal, xdr } from '@stellar/stellar-sdk';

/**
 * Builds the `Proof` struct argument. A Soroban struct is an `ScMap` whose
 * symbol keys are sorted, which `a`, `b`, `c` already are.
 * @param {{a: string, b: string, c: string}} proof hex from `encodeProof`
 * @returns {xdr.ScVal}
 */
export function proofToScVal(proof) {
  return xdr.ScVal.scvMap(
    ['a', 'b', 'c'].map(
      (key) =>
        new xdr.ScMapEntry({
          key: xdr.ScVal.scvSymbol(key),
          val: xdr.ScVal.scvBytes(Buffer.from(proof[key], 'hex')),
        }),
    ),
  );
}

/**
 * Builds the `Vec<U256>` public-inputs argument.
 * @param {string[]} inputs decimal strings from `encodePublicSignals`
 * @returns {xdr.ScVal}
 */
export function publicInputsToScVal(inputs) {
  return xdr.ScVal.scvVec(inputs.map((s) => nativeToScVal(BigInt(s), { type: 'u256' })));
}
