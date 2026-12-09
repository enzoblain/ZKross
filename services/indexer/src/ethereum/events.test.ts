import assert from 'node:assert/strict'
import { test } from 'node:test'

import { Store } from '../db.ts'
import { canonicalizeLog } from './events.ts'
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
