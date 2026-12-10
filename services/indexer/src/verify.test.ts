import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { Store } from './db.ts'
import { bridgeOutEvent, noteEvent, SEPOLIA, sepoliaStore } from './test-helpers.ts'
import { ChainTrees } from './trees/chain-trees.ts'
import { toHex } from './trees/merkle.ts'
import { checkRemoteRoots, checkRoots, RootChecker, type PoolReader } from './verify.ts'
import type { CanonEvent } from './events.ts'

/** A pool as the recorded Sepolia one: its roots, outbox and the 90-root history reduced to the current root. */
function recordedPool(over: Partial<{ known: (root: bigint) => boolean; root: string; nextIndex: number; ledger: number }> = {}) {
  const calls: number[] = []
  const reader: PoolReader = {
    isKnownRoot: async (root, at) => {
      calls.push(at)
      return over.known ? over.known(root) : toHex(root) === SEPOLIA.root
    },
    outbox: async (at) => ({ root: BigInt(over.root ?? SEPOLIA.outboxRoot), nextIndex: over.nextIndex ?? SEPOLIA.outboxNextIndex, ledger: over.ledger ?? at }),
  }
  return { reader, calls }
}

const verifiedColumns = (store: Store, chain: string) => ({
  ...(store.db.prepare('SELECT verified, verified_at FROM cursors WHERE chain = ?').get(chain) as { verified: number | null; verified_at: number | null }),
})

describe('checkRoots', () => {
  it('verifies the recorded Sepolia events against the on-chain roots and fills cursors.verified', async () => {
    const store = sepoliaStore()
    const { reader, calls } = recordedPool()
    const check = await checkRoots(store, 'ethereum', new ChainTrees(store, 'ethereum'), reader, SEPOLIA.block, () => 1234)
    assert.equal(check.verified, true)
    assert.deepEqual(calls, [SEPOLIA.block])
    assert.equal(check.notes.root, SEPOLIA.root)
    assert.equal(check.outbox.match, true)
    assert.deepEqual(verifiedColumns(store, 'ethereum'), { verified: 1, verified_at: 1234 })
  })

  it('fails when a note is missing (the root is not known)', async () => {
    const store = new Store(':memory:')
    store.applyBatch('ethereum', SEPOLIA.notes.slice(0, -2).map((c, i) => noteEvent(i, c)), [], { next: 10, rpcCursor: null })
    const check = await checkRoots(store, 'ethereum', new ChainTrees(store, 'ethereum'), recordedPool({ nextIndex: 0, root: SEPOLIA.outboxRoot }).reader, 9)
    assert.equal(check.verified, false)
    assert.equal(check.notes.known, false)
    assert.equal(verifiedColumns(store, 'ethereum').verified, 0)
  })

  it('fails when the outbox holds more leaves than the pool (extra events)', async () => {
    const store = sepoliaStore()
    store.applyBatch('ethereum', [bridgeOutEvent(SEPOLIA.outboxNextIndex, 77n, SEPOLIA.block + 1)], [], { next: SEPOLIA.block + 2, rpcCursor: null })
    const check = await checkRoots(store, 'ethereum', new ChainTrees(store, 'ethereum'), recordedPool().reader, SEPOLIA.block + 1)
    assert.equal(check.verified, false)
    assert.equal(check.outbox.match, false)
  })

  it('fails when the outbox has as many leaves as the pool but another root', async () => {
    const store = sepoliaStore()
    const check = await checkRoots(store, 'ethereum', new ChainTrees(store, 'ethereum'), recordedPool({ root: toHex(5n) }).reader, SEPOLIA.block)
    assert.equal(check.verified, false)
  })

  it('fails when the pool, read at an ingested ledger, has more outbox leaves (a missing last bridge out)', async () => {
    const store = sepoliaStore()
    store.setVerified('ethereum', true, 1)
    const check = await checkRoots(store, 'ethereum', new ChainTrees(store, 'ethereum'), recordedPool({ nextIndex: SEPOLIA.outboxNextIndex + 2 }).reader, SEPOLIA.block, () => 9)
    assert.equal(check.verified, false)
    assert.equal(check.outbox.match, false)
    assert.deepEqual(verifiedColumns(store, 'ethereum'), { verified: 0, verified_at: 9 })
  })

  it('leaves the result open while the pool, read at a later ledger, has more outbox leaves, keeping the stored one', async () => {
    const store = sepoliaStore()
    store.setVerified('ethereum', true, 1)
    const pool = recordedPool({ nextIndex: SEPOLIA.outboxNextIndex + 2, ledger: SEPOLIA.block + 3 })
    const check = await checkRoots(store, 'ethereum', new ChainTrees(store, 'ethereum'), pool.reader, SEPOLIA.block)
    assert.equal(check.verified, null)
    assert.equal(check.outbox.match, null)
    assert.deepEqual(verifiedColumns(store, 'ethereum'), { verified: 1, verified_at: 1 })
  })
})

describe('RootChecker', () => {
  it('skips a check whose answer cannot have changed, and runs again when the trees change', async () => {
    const store = sepoliaStore()
    const trees = new ChainTrees(store, 'ethereum')
    let t = 0
    const { reader, calls } = recordedPool({ known: () => true, nextIndex: -1 })
    reader.outbox = async () => {
      trees.sync()
      return { root: trees.outbox.root(), nextIndex: trees.outbox.size, ledger: 5 }
    }
    const checker = new RootChecker({ store, chain: 'ethereum', trees, reader, at: () => 5, now: () => t })
    await checker.run()
    await checker.run()
    assert.equal(calls.length, 1)
    assert.equal(checker.last?.verified, true)
    store.applyBatch('ethereum', [noteEvent(SEPOLIA.nextIndex, 3n, SEPOLIA.block + 1)], [], { next: SEPOLIA.block + 2, rpcCursor: null })
    await checker.run()
    assert.equal(calls.length, 2)
    t += 11 * 60_000
    await checker.run()
    assert.equal(calls.length, 3)
  })

  it('keeps a failure to read the pool for the status and does not throw', async () => {
    const store = sepoliaStore()
    const reader: PoolReader = {
      isKnownRoot: async () => {
        throw new Error('HTTP request failed. URL: https://eth-sepolia.example/v2/secret-key')
      },
      outbox: async () => ({ root: 0n, nextIndex: 0, ledger: 0 }),
    }
    const checker = new RootChecker({ store, chain: 'ethereum', trees: new ChainTrees(store, 'ethereum'), reader, at: () => 5 })
    await checker.run()
    assert.equal(checker.error, 'HTTP request failed. URL: <url>')
    assert.equal(checker.last, null)
    assert.equal(verifiedColumns(store, 'ethereum').verified, null)
  })

  it('reports a tree failure as a check error, not an ingestion stall', async () => {
    const store = sepoliaStore()
    const trees = new ChainTrees(store, 'ethereum')
    trees.sync = () => {
      throw new Error('database is locked')
    }
    const checker = new RootChecker({ store, chain: 'ethereum', trees, reader: recordedPool().reader, at: () => 5 })
    await checker.run()
    assert.equal(checker.error, 'database is locked')
  })
})

/** A canonical `remote_root_posted` event. */
const rootPosted = (root: string, ledger: number): CanonEvent => ({
  id: `r-${ledger}`,
  ledger,
  txHash: `0x${ledger.toString(16).padStart(64, '0')}`,
  name: 'remote_root_posted',
  known: true,
  data: { root },
  raw: '{}',
})

describe('checkRemoteRoots', () => {
  it('flags a posted remote root that is not an outbox root of the paired pool', () => {
    const store = sepoliaStore()
    const sepolia = new ChainTrees(store, 'ethereum').sync()
    const earlier = toHex(sepolia.outbox.root(2))
    const fabricated = toHex(123n)
    store.applyBatch('stellar', [rootPosted(earlier, 10), rootPosted(SEPOLIA.outboxRoot, 11), rootPosted(fabricated, 12)], [], { next: 13, rpcCursor: null })
    const check = checkRemoteRoots(store, 'stellar', sepolia)
    assert.equal(check.posted, 3)
    assert.deepEqual(check.unmatched, [fabricated])
    assert.equal(check.pairedOutboxCount, SEPOLIA.outbox.length * 2)
  })

  it('does not accept the root of an odd leaf count (half a bridge out) or of the empty outbox', () => {
    const store = sepoliaStore()
    const sepolia = new ChainTrees(store, 'ethereum').sync()
    const odd = toHex(sepolia.outbox.root(1))
    const empty = toHex(sepolia.outbox.root(0))
    store.applyBatch('stellar', [rootPosted(odd, 10), rootPosted(empty, 11)], [], { next: 12, rpcCursor: null })
    assert.deepEqual(checkRemoteRoots(store, 'stellar', sepolia).unmatched, [odd, empty])
  })
})
