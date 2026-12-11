// Note delivery (docs/spec.md A "Note delivery", B10): every note a transaction
// creates is also published on-chain, encrypted to its owner's X25519 key
// (derived from the identity wallet's signature, keys.ts), in the pools'
// encryptedOutput / encryptedRefund / encryptedBridgeMessage fields. Those
// bytes are part of the external data each proof is bound to, so nobody can
// swap them. recovery.ts rebuilds a private balance from them on any device.
// Plaintexts: a note is SPP's 48 bytes `amount (16 LE) ‖ blinding (32 LE)`;
// a bridge message is `amount (32 BE) ‖ claim_secret (32 BE) ‖ deadline_bucket
// (8 BE)`, 72 bytes.
import { bytesToHex, hex32, hexToBytes } from './hex'
import { prover } from './zk/prover'
import type { Hex } from './zk/types'

function be(value: bigint, size: number): Uint8Array {
  const out = new Uint8Array(size)
  for (let i = size - 1, v = value; i >= 0; i--, v >>= 8n) out[i] = Number(v & 0xffn)
  return out
}
const le = (value: bigint, size: number) => be(value, size).reverse()
const fromBe = (bytes: Uint8Array) => bytes.reduce((v, b) => (v << 8n) | BigInt(b), 0n)
const fromLe = (bytes: Uint8Array) => fromBe(bytes.slice().reverse())

/** A note's delivery plaintext. */
export const notePlaintext = (amount: bigint, blinding: Hex): Hex => bytesToHex(new Uint8Array([...le(amount, 16), ...le(BigInt(blinding), 32)]))

/** A note from its delivery plaintext; null when there is none or it is not 48 bytes. */
export function readNote(plaintext: Hex | null): { amount: bigint; blinding: Hex } | null {
  if (!plaintext) return null
  const b = hexToBytes(plaintext)
  if (b.length !== 48) return null
  return { amount: fromLe(b.slice(0, 16)), blinding: hex32(fromLe(b.slice(16))) }
}

/** A bridge message's delivery plaintext. */
export const bridgePlaintext = (amount: bigint, claimSecret: Hex, deadlineBucket: bigint): Hex =>
  bytesToHex(new Uint8Array([...be(amount, 32), ...be(BigInt(claimSecret), 32), ...be(deadlineBucket, 8)]))

/** A bridge message from its delivery plaintext; null when there is none or it is not 72 bytes. */
export function readBridge(plaintext: Hex | null): { amount: bigint; claimSecret: Hex; deadlineBucket: bigint } | null {
  if (!plaintext) return null
  const b = hexToBytes(plaintext)
  if (b.length !== 72) return null
  return {
    amount: fromBe(b.slice(0, 32)),
    claimSecret: hex32(fromBe(b.slice(32, 64))),
    deadlineBucket: fromBe(b.slice(64)),
  }
}

/** A note's encrypted output, for its owner's encryption key. */
export const sealNote = (encPk: Hex, amount: bigint, blinding: Hex) => prover.encryptTo(encPk, notePlaintext(amount, blinding))

/** The two encrypted outputs of a two-output transaction, both for one owner. */
export const sealOutputs = async (encPk: Hex, outputs: { amount: bigint | string; blinding: Hex }[]) => {
  const [output0, output1] = await Promise.all(outputs.map((o) => sealNote(encPk, BigInt(o.amount), o.blinding)))
  return { output0, output1 }
}

/** A bridge message's encrypted payload, for its owner's encryption key. */
export const sealBridge = (encPk: Hex, amount: bigint, claimSecret: Hex, deadlineBucket: bigint) =>
  prover.encryptTo(encPk, bridgePlaintext(amount, claimSecret, deadlineBucket))
