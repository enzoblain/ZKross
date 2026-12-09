// Turns a raw Stellar pool event (topics and value as ScVals) into the
// canonical event of docs/indexer.md ("Event kinds") and the rows derived
// from it. Both sources (RPC and data lake) feed the same function, so they
// give identical rows by construction.
import { scValToNative, type xdr } from '@stellar/stellar-sdk'

/** A pool event as either source returns it, before any interpretation. */
export type RawEvent = {
  /** RPC event id: `<toid, 19 digits>-<event index, 10 digits>`. */
  id: string
  ledger: number
  txHash: string
  /** 1-based position of the transaction in its ledger (apply order). */
  txIndex: number
  /** Ledger close time, ms since 1970. */
  time: number
  topics: xdr.ScVal[]
  value: xdr.ScVal
}

export type CanonEvent = {
  id: string
  ledger: number
  txHash: string
  /** Canonical kind, or the raw topic name when the kind is unknown. */
  name: string
  known: boolean
  data: Record<string, unknown>
  /** Topics and value as base64 XDR, so any decoding can be redone. */
  raw: string
}

export type Kind = 'h32' | 'int' | 'dec' | 'bytes' | 'gvk' | 'gvkOpt' | 'str' | 'bool'
type Spec = { name: string; topics: [string, Kind][]; fields: [string, Kind][] }

const SPECS: Record<string, Spec> = {
  new_commitment_event: {
    name: 'new_commitment',
    topics: [['commitment', 'h32']],
    fields: [['index', 'int'], ['encrypted_output', 'bytes'], ['gvk_ciphertext', 'gvkOpt']],
  },
  new_nullifier_event: {
    name: 'new_nullifier',
    topics: [['nullifier', 'h32']],
    fields: [['gvk_ciphertext', 'gvkOpt']],
  },
  bridge_out_event: {
    name: 'bridge_out',
    topics: [['bridge_message', 'h32']],
    fields: [
      ['outbox_index', 'int'],
      ['deadline_bucket', 'dec'],
      ['refund_commitment', 'h32'],
      ['refund_ciphertext', 'gvkOpt'],
      ['bridge_ciphertext', 'gvkOpt'],
      ['encrypted_refund', 'bytes'],
      ['encrypted_bridge_message', 'bytes'],
    ],
  },
  bridge_in_event: { name: 'bridge_in', topics: [['claim_nullifier', 'h32']], fields: [['remote_root', 'h32']] },
  remote_root_posted_event: { name: 'remote_root_posted', topics: [['root', 'h32']], fields: [] },
  bridge_finalized_event: { name: 'bridge_finalized', topics: [['bridge_message', 'h32']], fields: [] },
  bridge_refunded_event: {
    name: 'bridge_refunded',
    topics: [['bridge_message', 'h32']],
    fields: [['refund_commitment', 'h32'], ['index', 'int']],
  },
  liquidity_added_event: { name: 'liquidity_added', topics: [['from', 'str']], fields: [['amount', 'dec']] },
  deposit_pause_changed: { name: 'deposit_pause_changed', topics: [], fields: [['paused', 'bool']] },
  deposit_pause_repeated: { name: 'deposit_pause_repeated', topics: [], fields: [['paused', 'bool']] },
  admin_transfer_proposed: {
    name: 'admin_transfer_proposed',
    topics: [],
    fields: [['admin', 'str'], ['pending_admin', 'str']],
  },
  admin_transfer_cancelled: {
    name: 'admin_transfer_cancelled',
    topics: [],
    fields: [['admin', 'str'], ['pending_admin', 'str']],
  },
  admin_transfer_accepted: {
    name: 'admin_transfer_accepted',
    topics: [],
    fields: [['old_admin', 'str'], ['new_admin', 'str']],
  },
  asp_membership_updated: {
    name: 'asp_membership_updated',
    topics: [],
    fields: [['old_tree', 'str'], ['new_tree', 'str']],
  },
  asp_non_membership_updated: {
    name: 'asp_non_membership_updated',
    topics: [],
    fields: [['old_tree', 'str'], ['new_tree', 'str']],
  },
}

/** 32-byte value as `0x` plus 64 lowercase hex digits. */
export const hex32 = (v: bigint | number | string) => `0x${BigInt(v).toString(16).padStart(64, '0')}`

export const toHex = (v: unknown) => {
  if (typeof v === 'string') return v.toLowerCase()
  const bytes = v instanceof Uint8Array ? v : Uint8Array.from(v as ArrayLike<number>)
  return `0x${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`
}

/** A GVK ciphertext as `{rx, ry, c1, c2, c3}`; null when absent or all zero (refund notes). */
export function gvk(v: unknown): Record<string, string> | null {
  if (v === null || v === undefined) return null
  const o = v as { r: { x: bigint; y: bigint }; c1: bigint; c2: bigint; c3: bigint }
  const out = { rx: hex32(o.r.x), ry: hex32(o.r.y), c1: hex32(o.c1), c2: hex32(o.c2), c3: hex32(o.c3) }
  return Object.values(out).every((x) => BigInt(x) === 0n) ? null : out
}

export function convert(kind: Kind, v: unknown): unknown {
  switch (kind) {
    case 'h32':
      return hex32(v as bigint)
    case 'int':
      return Number(v)
    case 'dec':
      return BigInt(v as bigint).toString()
    case 'bytes':
      return toHex(v)
    case 'gvk':
    case 'gvkOpt':
      return gvk(v)
    case 'str':
      return String(v)
    case 'bool':
      return Boolean(v)
  }
}

/** Interprets a raw event; unknown kinds keep their decoded payload and `known: false`. */
export function canonicalize(e: RawEvent): CanonEvent {
  const topics = e.topics.map((t) => scValToNative(t))
  const rawName = String(topics[0])
  const value = scValToNative(e.value) as unknown
  const raw = JSON.stringify({ topics: e.topics.map((t) => t.toXDR('base64')), value: e.value.toXDR('base64') })
  const base = { id: e.id, ledger: e.ledger, txHash: e.txHash, raw }
  const spec = SPECS[rawName]
  if (!spec) return { ...base, name: rawName, known: false, data: { topics: topics.slice(1).map(plain), value: plain(value) } }
  const data: Record<string, unknown> = {}
  spec.topics.forEach(([key, kind], i) => (data[key] = convert(kind, topics[i + 1])))
  const map = (value ?? {}) as Record<string, unknown>
  for (const [key, kind] of spec.fields) data[key] = convert(kind, map[key])
  return { ...base, name: spec.name, known: true, data }
}

/** JSON-safe form of an arbitrary decoded value (bigint, bytes). */
function plain(v: unknown): unknown {
  if (typeof v === 'bigint') return v.toString()
  if (v instanceof Uint8Array) return toHex(v)
  if (Array.isArray(v)) return v.map(plain)
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)]))
  return v
}
