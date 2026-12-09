import assert from 'node:assert/strict'
import { test } from 'node:test'

import { Store } from './db.ts'
import { canonicalize } from './events.ts'
import { newCommitment } from './test-helpers.ts'

const cursor = (next: number) => ({ next, rpcCursor: null })

test('writes events, derived rows and the cursor together; a second write is a no-op', () => {
  const store = new Store(':memory:')
  const events = [canonicalize(newCommitment(1, 0)), canonicalize(newCommitment(2, 1))]
  assert.equal(store.applyBatch('stellar', events, [], cursor(101)), 2)
  assert.equal(store.applyBatch('stellar', events, [], cursor(101)), 0)
  assert.equal((store.db.prepare('SELECT count(*) c FROM events').get() as { c: number }).c, 2)
  assert.equal((store.db.prepare('SELECT count(*) c FROM notes').get() as { c: number }).c, 2)
  assert.equal(store.cursor('stellar', 5).next, 101)
})

test('seq follows the order events were written', () => {
  const store = new Store(':memory:')
  store.applyBatch('stellar', [canonicalize(newCommitment(1, 0))], [], cursor(2))
  store.applyBatch('stellar', [canonicalize(newCommitment(2, 1))], [], cursor(3))
  const seqs = (store.db.prepare('SELECT seq FROM events ORDER BY seq').all() as { seq: number }[]).map((r) => r.seq)
  assert.deepEqual(seqs, [1, 2])
})

test('a failing batch writes nothing, cursor included', () => {
  const store = new Store(':memory:')
  const bad = { ...canonicalize(newCommitment(2, 1)), data: { ...canonicalize(newCommitment(2, 1)).data, index: undefined } }
  // `notes.leaf_index` is NOT NULL, so deriving the second event throws.
  assert.throws(() => store.applyBatch('stellar', [canonicalize(newCommitment(1, 0)), bad], [], cursor(50)))
  assert.equal((store.db.prepare('SELECT count(*) c FROM events').get() as { c: number }).c, 0)
  assert.equal(store.cursor('stellar', 7).next, 7)
})

test('refuses a database built for another pool', () => {
  const store = new Store(':memory:')
  store.checkIdentity({ 'stellar.pool': 'A' })
  store.checkIdentity({ 'stellar.pool': 'A' })
  assert.throws(() => store.checkIdentity({ 'stellar.pool': 'B' }), /new file/)
})

test('rebuildDerived recomputes the derived tables from events', () => {
  const store = new Store(':memory:')
  store.applyBatch('stellar', [canonicalize(newCommitment(1, 0))], [], cursor(2))
  store.db.exec('DELETE FROM notes')
  store.rebuildDerived()
  assert.equal((store.db.prepare('SELECT count(*) c FROM notes').get() as { c: number }).c, 1)
})
