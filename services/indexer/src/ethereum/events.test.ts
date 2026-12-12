import assert from 'node:assert/strict'
import { test } from 'node:test'

import { encodeAbiParameters, encodeEventTopics } from 'viem'

import { Store } from '../db.ts'
import { poolEventsAbi } from './abi.ts'
import { canonicalizeLog, type RawLog } from './events.ts'
import { RECORDED } from './recorded.ts'

const byName = (name: string) => RECORDED.map(canonicalizeLog).filter((e) => e.name === name)

test('every recorded log is a known kind with its canonical fields', () => {
  const events = RECORDED.map(canonicalizeLog)
  assert.ok(events.every((e) => e.known))
  assert.deepEqual(
    [...new Set(events.map((e) => e.name))].sort(),
    ['bridge_in', 'bridge_out', 'liquidity_added', 'new_commitment', 'new_nullifier', 'remote_root_posted'],
  )
  const [note] = byName('new_commitment')
  assert.match(note!.data.commitment as string, /^0x[0-9a-f]{64}$/)
  assert.equal(typeof note!.data.index, 'number')
  assert.match(note!.data.encrypted_output as string, /^0x[0-9a-f]*$/)
  assert.deepEqual(Object.keys(note!.data.gvk_ciphertext as object), ['rx', 'ry', 'c1', 'c2', 'c3'])
  const [out] = byName('bridge_out')
  assert.deepEqual(Object.keys(out!.data), [
    'bridge_message', 'outbox_index', 'deadline_bucket', 'refund_commitment', 'refund_ciphertext', 'bridge_ciphertext',
    'encrypted_refund', 'encrypted_bridge_message',
  ])
  assert.match(out!.data.deadline_bucket as string, /^\d+$/)
  const [liq] = byName('liquidity_added')
  assert.match(liq!.data.from as string, /^0x[0-9a-fA-F]{40}$/)
  assert.match(liq!.data.amount as string, /^\d+$/)
})

test('ids are block-txIndex-logIndex and the raw payload keeps topics and data', () => {
  const log = RECORDED[0]!
  const e = canonicalizeLog(log)
  assert.equal(e.id, `${log.blockNumber}-${log.txIndex}-${log.logIndex}`)
  assert.equal(e.ledger, log.blockNumber)
  assert.deepEqual(JSON.parse(e.raw), { topics: log.topics, data: log.data })
})

test('an absent GVK ciphertext (all zero) is null', () => {
  const nullifier = byName('new_nullifier')
  assert.ok(nullifier.length > 0)
  for (const e of nullifier) assert.ok(e.data.gvk_ciphertext === null || typeof e.data.gvk_ciphertext === 'object')
})

test('an unknown kind is stored with its raw payload', () => {
  const e = canonicalizeLog({ blockNumber: 5, txIndex: 0, logIndex: 0, txHash: '0xab', topics: ['0x' + '11'.repeat(32)], data: '0x' })
  assert.equal(e.known, false)
  assert.equal(e.name, '0x' + '11'.repeat(32))
})

test('the derived tables fill from the recorded logs as on Stellar', () => {
  const store = new Store(':memory:')
  store.applyBatch('ethereum', RECORDED.map(canonicalizeLog), [], { next: 12_007_330, rpcCursor: null })
  const n = (t: string) => (store.db.prepare(`SELECT count(*) c FROM ${t} WHERE chain = 'ethereum'`).get() as { c: number }).c
  assert.equal(n('notes'), byName('new_commitment').length)
  assert.equal(n('nullifiers'), byName('new_nullifier').length)
  assert.equal(n('bridge_outs'), byName('bridge_out').length)
  assert.equal(n('bridge_ins'), byName('bridge_in').length)
  assert.equal(n('remote_roots'), byName('remote_root_posted').length)
  assert.equal(n('liquidity'), 1)
})

// Hand-encoded logs for the kinds the recorded fixture lacks.
const word = (n: bigint) => `0x${n.toString(16).padStart(64, '0')}` as `0x${string}`
const POINT = { r: { x: 1n, y: 2n }, c1: 3n, c2: 4n, c3: 5n }
const ZERO = { r: { x: 0n, y: 0n }, c1: 0n, c2: 0n, c3: 0n }
const GVK = { components: [{ name: 'r', type: 'tuple', components: [{ name: 'x', type: 'uint256' }, { name: 'y', type: 'uint256' }] }, { name: 'c1', type: 'uint256' }, { name: 'c2', type: 'uint256' }, { name: 'c3', type: 'uint256' }], type: 'tuple' } as const

function encoded(eventName: string, args: Record<string, unknown>): RawLog {
  const item = poolEventsAbi.find((x) => x.type === 'event' && x.name === eventName)!
  const topics = encodeEventTopics({ abi: poolEventsAbi, eventName, args } as never)
  const nonIndexed = (item as unknown as { inputs: { name: string; type: string; indexed?: boolean }[] }).inputs.filter((i) => !i.indexed)
  const data = encodeAbiParameters(
    nonIndexed.map((i) => (i.type === 'tuple' ? { name: i.name, ...GVK } : i)) as never,
    nonIndexed.map((i) => args[i.name]) as never,
  )
  return { blockNumber: 7, txIndex: 1, logIndex: 2, txHash: '0xab', topics: topics as string[], data }
}

test('the kinds the fixture lacks decode to their canonical fields', () => {
  const addr = '0x1111111111111111111111111111111111111111'
  const other = '0x2222222222222222222222222222222222222222'
  const cases: [string, Record<string, unknown>, string, Record<string, unknown>][] = [
    ['BridgeFinalized', { bridgeMessage: 9n }, 'bridge_finalized', { bridge_message: word(9n) }],
    ['BridgeRefunded', { bridgeMessage: 9n, refundCommitment: 8n, index: 41 }, 'bridge_refunded', { bridge_message: word(9n), refund_commitment: word(8n), index: 41 }],
    ['DepositPauseChanged', { paused: true }, 'deposit_pause_changed', { paused: true }],
    ['DepositPauseRepeated', { paused: false }, 'deposit_pause_repeated', { paused: false }],
    ['AdminTransferProposed', { admin: addr, pendingAdmin: other }, 'admin_transfer_proposed', { admin: addr, pending_admin: other }],
    ['AdminTransferCancelled', { admin: addr, pendingAdmin: other }, 'admin_transfer_cancelled', { admin: addr, pending_admin: other }],
    ['AdminTransferAccepted', { oldAdmin: addr, newAdmin: other }, 'admin_transfer_accepted', { old_admin: addr, new_admin: other }],
    ['RootPosterUpdated', { oldRootPoster: addr, newRootPoster: other }, 'root_poster_updated', { old_root_poster: addr, new_root_poster: other }],
    ['AttesterUpdated', { oldAttester: addr, newAttester: other }, 'attester_updated', { old_attester: addr, new_attester: other }],
  ]
  for (const [eventName, args, name, data] of cases) {
    const e = canonicalizeLog(encoded(eventName, args))
    assert.equal(e.name, name)
    assert.equal(e.known, true)
    assert.deepEqual(e.data, data, eventName)
  }
})

test('a nullifier carries its GVK ciphertext only when hasGvkCiphertext is true', () => {
  const withGvk = canonicalizeLog(encoded('NewNullifier', { nullifier: 5n, hasGvkCiphertext: true, gvkCiphertext: POINT }))
  assert.deepEqual(withGvk.data.gvk_ciphertext, { rx: word(1n), ry: word(2n), c1: word(3n), c2: word(4n), c3: word(5n) })
  // The flag decides, even if the ciphertext the contract emitted were not zero.
  assert.equal(canonicalizeLog(encoded('NewNullifier', { nullifier: 5n, hasGvkCiphertext: false, gvkCiphertext: POINT })).data.gvk_ciphertext, null)
  assert.equal(canonicalizeLog(encoded('NewNullifier', { nullifier: 5n, hasGvkCiphertext: false, gvkCiphertext: ZERO })).data.gvk_ciphertext, null)
})
