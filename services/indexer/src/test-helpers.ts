// Builders for synthetic pool events in tests: the ScVals a contract emits.
import fs from 'node:fs'

import { nativeToScVal, xdr } from '@stellar/stellar-sdk'

import { Store } from './db.ts'
import type { CanonEvent, RawEvent } from './events.ts'
import { toHex } from './trees/merkle.ts'

const sym = (s: string) => nativeToScVal(s, { type: 'symbol' })
const u256 = (n: bigint | number) => nativeToScVal(BigInt(n), { type: 'u256' })

/** A GvkCiphertext struct value (a Soroban map with symbol keys). */
export const gvkValue = (r: [bigint | number, bigint | number], c: [bigint | number, bigint | number, bigint | number]) =>
  nativeToScVal(
    { r: { x: BigInt(r[0]), y: BigInt(r[1]) }, c1: BigInt(c[0]), c2: BigInt(c[1]), c3: BigInt(c[2]) },
    { type: { r: ['symbol', { x: ['symbol', 'u256'], y: ['symbol', 'u256'] }], c1: ['symbol', 'u256'], c2: ['symbol', 'u256'], c3: ['symbol', 'u256'] } as never },
  )

/** A map of already-built ScVals under symbol keys, sorted as Soroban does. */
export function structValue(fields: Record<string, xdr.ScVal>): xdr.ScVal {
  return xdr.ScVal.scvMap(
    Object.keys(fields)
      .sort()
      .map((k) => new xdr.ScMapEntry({ key: sym(k), val: fields[k]! })),
  )
}

export const bytes = (hex: string) => nativeToScVal(Buffer.from(hex, 'hex'), { type: 'bytes' })
export const u32 = (n: number) => nativeToScVal(n, { type: 'u32' })
export const u64 = (n: bigint | number) => nativeToScVal(BigInt(n), { type: 'u64' })
export const bigU256 = u256
export { sym }

export const ZERO_GVK = () => gvkValue([0, 0], [0, 0, 0])
export const none = () => xdr.ScVal.scvVoid()

let counter = 0
/** A raw event as the sources deliver it. */
export function rawEvent(
  topics: xdr.ScVal[],
  value: xdr.ScVal,
  where: { ledger?: number; txIndex?: number; txHash?: string; time?: number; eventIndex?: number } = {},
): RawEvent {
  const ledger = where.ledger ?? 100
  const txIndex = where.txIndex ?? 1
  const toid = (BigInt(ledger) << 32n) | (BigInt(txIndex) << 12n)
  return {
    id: `${toid.toString().padStart(19, '0')}-${(where.eventIndex ?? counter++).toString().padStart(10, '0')}`,
    ledger,
    txHash: where.txHash ?? `${ledger.toString(16).padStart(8, '0')}${txIndex.toString(16).padStart(2, '0')}`.padEnd(64, '0'),
    txIndex,
    time: where.time ?? 1_700_000_000_000 + ledger * 5000,
    topics,
    value,
  }
}

export const newCommitment = (commitment: number, index: number, where = {}) =>
  rawEvent(
    [sym('new_commitment_event'), u256(commitment)],
    structValue({ index: u32(index), encrypted_output: bytes('aabb'), gvk_ciphertext: gvkValue([1, 2], [3, 4, 5]) }),
    where,
  )

let canonCounter = 0
/** A canonical `new_commitment` event. */
export function noteEvent(index: number, commitment: bigint | string, ledger = 100): CanonEvent {
  return {
    id: `n-${canonCounter++}`,
    ledger,
    txHash: `0x${ledger.toString(16).padStart(64, '0')}`,
    name: 'new_commitment',
    known: true,
    data: { commitment: typeof commitment === 'string' ? commitment : toHex(commitment), index, encrypted_output: '0xaa', gvk_ciphertext: null },
    raw: '{}',
  }
}

/** A canonical `bridge_out` event. */
export function bridgeOutEvent(outboxIndex: number, message: bigint | string, ledger = 100): CanonEvent {
  return {
    id: `b-${canonCounter++}`,
    ledger,
    txHash: `0x${ledger.toString(16).padStart(64, '0')}`,
    name: 'bridge_out',
    known: true,
    data: {
      bridge_message: typeof message === 'string' ? message : toHex(message),
      outbox_index: outboxIndex,
      deadline_bucket: '493000',
      refund_commitment: toHex(1n),
      refund_ciphertext: null,
      bridge_ciphertext: null,
      encrypted_refund: '0xbb',
      encrypted_bridge_message: '0xcc',
    },
    raw: '{}',
  }
}

/** Real Sepolia pool leaves and the roots the pool reported at `block` (recorded for task 1.4). */
export const SEPOLIA = JSON.parse(fs.readFileSync(new URL('./fixtures/sepolia-trees.json', import.meta.url), 'utf8')) as {
  block: number
  notes: string[]
  outbox: string[]
  root: string
  nextIndex: number
  outboxRoot: string
  outboxNextIndex: number
}

/** A store holding the recorded Sepolia leaves as events. */
export function sepoliaStore(): Store {
  const store = new Store(':memory:')
  const events = [...SEPOLIA.notes.map((c, i) => noteEvent(i, c, 1000 + i)), ...SEPOLIA.outbox.map((c, i) => bridgeOutEvent(2 * i, c, 2000 + i))]
  store.applyBatch('ethereum', events, [], { next: SEPOLIA.block + 1, rpcCursor: null })
  return store
}

/**
 * Real Stellar pool leaves recorded at `ledger` (task 1.4): `root` is the note
 * root rebuilt from them, which the pool's `is_known_root` accepted then, and
 * `outboxRoot` / `outboxNextIndex` are what `get_outbox_root` and
 * `outbox_next_index` returned.
 */
export const STELLAR = JSON.parse(fs.readFileSync(new URL('./fixtures/stellar-trees.json', import.meta.url), 'utf8')) as {
  ledger: number
  notes: string[]
  outbox: string[]
  root: string
  nextIndex: number
  outboxRoot: string
  outboxNextIndex: number
}
