// Hex encodings shared by the prover client, the pools and note delivery.
// Field elements travel as 32-byte, 0x-prefixed big-endian hex (docs/spec.md A).
import type { Hex } from './zk/types'

/** A field element or other 256-bit value as 0x-prefixed, zero-padded 32-byte hex. */
export const hex32 = (value: bigint | number | string): Hex => `0x${BigInt(value).toString(16).padStart(64, '0')}`

/** Bytes as 0x-prefixed lowercase hex. */
export const bytesToHex = (bytes: Uint8Array): Hex =>
  `0x${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`

/**
 * Hex, with or without its 0x prefix, as bytes.
 * @throws when the string has an odd length or a non-hex digit.
 */
export function hexToBytes(hex: string): Uint8Array {
  const digits = hex.startsWith('0x') ? hex.slice(2) : hex
  if (digits.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(digits)) throw new Error(`Not a hex byte string: ${hex}`)
  return Uint8Array.from(digits.match(/../g) ?? [], (b) => Number.parseInt(b, 16))
}
