import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { Store } from '../db.ts'
import { bridgeOutEvent, noteEvent, SEPOLIA, sepoliaStore, STELLAR } from '../test-helpers.ts'
import { ChainTrees } from './chain-trees.ts'
import { MerkleTree, rootFromPath, toHex } from './merkle.ts'

const cursor = (next: number) => ({ next, rpcCursor: null })

describe('ChainTrees', () => {
  it("rebuilds the Sepolia pool's on-chain note and outbox roots from its events", () => {
    const trees = new ChainTrees(sepoliaStore(), 'ethereum').sync()
    assert.equal(trees.notes.size, SEPOLIA.nextIndex)
    assert.equal(trees.outbox.size, SEPOLIA.outboxNextIndex)
    assert.equal(toHex(trees.notes.root()), SEPOLIA.root)
    assert.equal(toHex(trees.outbox.root()), SEPOLIA.outboxRoot)
    for (let i = 0; i < trees.notes.size; i++) {
      assert.equal(toHex(rootFromPath(trees.notes.leaf(i), i, trees.notes.path(i))), SEPOLIA.root)
    }
    for (let i = 0; i < trees.outbox.size; i++) {
      assert.equal(toHex(rootFromPath(trees.outbox.leaf(i), i, trees.outbox.path(i))), SEPOLIA.outboxRoot)
    }
    assert.deepEqual(trees.gaps, { notes: null, outbox: null })
  })

  it("rebuilds the Stellar pool's on-chain outbox root and accepted note root from its events", () => {
    const store = new Store(':memory:')
    const events = [...STELLAR.notes.map((c, i) => noteEvent(i, c, 1000 + i)), ...STELLAR.outbox.map((c, i) => bridgeOutEvent(2 * i, c, 2000 + i))]
    store.applyBatch('stellar', events, [], cursor(STELLAR.ledger + 1))
    const trees = new ChainTrees(store, 'stellar').sync()
    assert.equal(trees.notes.size, STELLAR.nextIndex)
    assert.equal(trees.outbox.size, STELLAR.outboxNextIndex)
    assert.equal(toHex(trees.notes.root()), STELLAR.root)
    assert.equal(toHex(trees.outbox.root()), STELLAR.outboxRoot)
    for (let i = 0; i < trees.outbox.size; i++) {
      assert.equal(toHex(rootFromPath(trees.outbox.leaf(i), i, trees.outbox.path(i))), STELLAR.outboxRoot)
    }
  })

  it('appends new rows on sync', () => {
    const store = new Store(':memory:')
    const trees = new ChainTrees(store, 'stellar')
    store.applyBatch('stellar', [noteEvent(0, 5n), noteEvent(1, 6n), bridgeOutEvent(0, 9n)], [], cursor(101))
    trees.sync()
    store.applyBatch('stellar', [noteEvent(2, 7n, 101), noteEvent(3, 8n, 101)], [], cursor(102))
    trees.sync()
    const expected = new MerkleTree()
    for (const leaf of [5n, 6n, 7n, 8n]) expected.append(leaf)
    assert.equal(trees.notes.root(), expected.root())
    assert.deepEqual(trees.outbox.leaves(), [9n, 0n])
  })

  it('rebuilds after a rollback replaced rows it had used', () => {
    const store = new Store(':memory:')
    const trees = new ChainTrees(store, 'ethereum')
    store.applyBatch('ethereum', [noteEvent(0, 5n, 10), noteEvent(1, 6n, 10)], [], cursor(11))
    store.applyBatch('ethereum', [noteEvent(2, 7n, 11), noteEvent(3, 8n, 11)], [], cursor(12))
    trees.sync()
    store.rollback('ethereum', 11)
    store.applyBatch('ethereum', [noteEvent(2, 70n, 11), noteEvent(3, 80n, 11)], [], cursor(12))
    trees.sync()
    assert.deepEqual(trees.notes.leaves(), [5n, 6n, 70n, 80n])
  })

  it('stops at a missing leaf and reports the gap until it arrives', () => {
    const store = new Store(':memory:')
    const trees = new ChainTrees(store, 'stellar')
    store.applyBatch('stellar', [noteEvent(0, 5n), noteEvent(1, 6n), noteEvent(4, 9n), noteEvent(5, 10n)], [], cursor(101))
    trees.sync()
    assert.equal(trees.notes.size, 2)
    assert.equal(trees.gaps.notes, 2)
    store.applyBatch('stellar', [noteEvent(2, 7n), noteEvent(3, 8n)], [], cursor(102))
    trees.sync()
    assert.equal(trees.notes.size, 6)
    assert.equal(trees.gaps.notes, null)
  })
})
