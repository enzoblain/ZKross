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
  // A BigInt cannot be serialised, so storing the second event throws after the first was written.
  const bad = { ...canonicalize(newCommitment(2, 1)), data: { oops: 1n } }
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

test('knows which transaction hashes are stored, per chain, past one query chunk', () => {
  const store = new Store(':memory:')
  const tx = (hash: string) => ({ hash, ledger: 1, position: 1, time: 0, sender: 'G', usdc: [] })
  const stored = Array.from({ length: 600 }, (_, i) => `h${i}`)
  store.applyBatch('stellar', [], stored.map(tx), cursor(2))
  const known = store.knownTxHashes('stellar', [...stored, 'h599', 'new'])
  assert.equal(known.size, 600)
  assert.ok(known.has('h599') && !known.has('new'))
  assert.equal(store.knownTxHashes('ethereum', ['h1']).size, 0)
})
