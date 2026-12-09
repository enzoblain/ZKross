import assert from 'node:assert/strict'
import { test } from 'node:test'

import { Store } from '../db.ts'
import type { EthClient } from './client.ts'
import { canonicalizeLog } from './events.ts'
import { RECORDED } from './recorded.ts'
import { EthereumIngester } from './ingest.ts'
import type { RawLog } from './events.ts'

const NOTE = RECORDED.find((l) => canonicalizeLog(l).name === 'new_commitment')!

/** A fake chain: logs per block, a hash per block that changes when a fork replaces it. */
class FakeChain {
  head: number
  finalized: number
  generation = 0
  forkFrom = Infinity
  logsAt = new Map<number, RawLog[]>()
  calls = { logs: [] as [number, number][], details: [] as string[], times: 0 }
  failLogs = 0
  constructor(head: number, finalized: number) {
    this.head = head
    this.finalized = finalized
  }
  /** One recorded log placed in `block`, at transaction `tx`. */
  put(block: number, tx = 0) {
    const log: RawLog = { ...NOTE, blockNumber: block, blockHash: this.hash(block), txIndex: tx, logIndex: 0, txHash: `0x${block.toString(16).padStart(8, '0')}${tx}`.padEnd(66, '0') }
    this.logsAt.set(block, [...(this.logsAt.get(block) ?? []), log])
  }
  /** Replaces every block from `from` on: new hashes, and no log unless put again. */
  fork(from: number) {
    this.generation++
    this.forkFrom = from
    for (const b of [...this.logsAt.keys()]) if (b >= from) this.logsAt.delete(b)
  }
  hash(n: number) {
    return `0x${(n >= this.forkFrom ? this.generation : 0).toString(16)}-${n}`
  }
  client(): EthClient {
    return {
      head: async () => this.head,
      finalized: async () => this.finalized,
      blockHash: async (n) => (n > this.head ? null : this.hash(n)),
      logs: async (from, to) => {
        this.calls.logs.push([from, to])
        if (this.failLogs-- > 0) throw new Error('node down')
        return [...this.logsAt.entries()].filter(([b]) => b >= from && b <= to).sort(([a], [b]) => a - b).flatMap(([, l]) => l)
      },
      blockTime: async (n) => {
        this.calls.times++
        return 1_700_000_000_000 + n * 12_000
      },
      txDetails: async (hash) => {
        this.calls.details.push(hash)
        return { sender: '0xsender', usdc: [{ from: '0xa', to: '0xb', amount: '5' }] }
      },
    }
  }
}

const DEPLOY = 100
const make = (chain: FakeChain, store = new Store(':memory:'), chunk = 30) =>
  new EthereumIngester({ store, client: chain.client(), deployBlock: DEPLOY, chunk, sleep: async () => {} })
const catchUp = async (i: EthereumIngester) => {
  while (await i.step());
}
const count = (store: Store, table: string) => (store.db.prepare(`SELECT count(*) c FROM ${table} WHERE chain = 'ethereum'`).get() as { c: number }).c

function chainWithEvents() {
  const chain = new FakeChain(250, 230)
  for (const b of [100, 101, 129, 130, 160, 240]) chain.put(b)
  chain.put(240, 1)
  return chain
}

test('reads from the deploy block to the head in chunks and stores every event once', async () => {
  const store = new Store(':memory:')
  const chain = chainWithEvents()
  const ingester = make(chain, store)
  await catchUp(ingester)
  assert.deepEqual(chain.calls.logs, [[100, 129], [130, 159], [160, 189], [190, 219], [220, 249], [250, 250]])
  assert.equal(count(store, 'events'), 7)
  assert.equal(count(store, 'transactions'), 7)
  assert.equal(store.cursor('ethereum', 0).next, 251)
  assert.equal(ingester.status.head, 250)
  // Details are fetched once per transaction, and carry block, position, time, sender and USDC moves.
  assert.equal(chain.calls.details.length, 7)
  const tx = store.db.prepare("SELECT * FROM transactions WHERE chain = 'ethereum' AND ledger = 240 AND position = 1").get() as Record<string, unknown>
  assert.equal(tx.sender, '0xsender')
  assert.equal(tx.time, 1_700_000_000_000 + 240 * 12_000)
  assert.equal(tx.usdc, JSON.stringify([{ from: '0xa', to: '0xb', amount: '5' }]))
})

test('records the hash of each batch end above finalized only', async () => {
  const store = new Store(':memory:')
  await catchUp(make(chainWithEvents(), store))
  // Batches ending at 129..219 are at or below finalized (230); 249 and 250 are above, and 249 is superseded in use.
  assert.deepEqual(store.anchors('ethereum').map((a) => a.number), [250, 249])
})

test('a restart resumes from the cursor and reads nothing twice', async () => {
  const store = new Store(':memory:')
  const chain = chainWithEvents()
  await catchUp(make(chain, store))
  const before = chain.calls.details.length
  chain.head = 262
  chain.put(255)
  const again = make(chain, store)
  await catchUp(again)
  assert.equal(count(store, 'events'), 8)
  assert.equal(chain.calls.details.length, before + 1)
  assert.deepEqual(chain.calls.logs.at(-1), [251, 262])
})

test('a node failure writes nothing and the next step retries the same blocks', async () => {
  const store = new Store(':memory:')
  const chain = chainWithEvents()
  chain.failLogs = 1
  const ingester = make(chain, store)
  await assert.rejects(ingester.step(), /node down/)
  assert.equal(count(store, 'events'), 0)
  assert.equal(store.cursor('ethereum', DEPLOY).next, DEPLOY)
  await catchUp(ingester)
  assert.equal(count(store, 'events'), 7)
})

test('a reorg above finalized rolls back the changed blocks, re-reads them and counts it', async () => {
  const store = new Store(':memory:')
  const chain = chainWithEvents()
  const ingester = make(chain, store)
  await catchUp(ingester)
  assert.equal(count(store, 'notes') > 0, true)
  // Blocks 245 and later are replaced: the event of block 240 stays, and a new one lands in block 247.
  chain.fork(245)
  chain.put(247)
  await catchUp(ingester)
  assert.equal(store.reorgs('ethereum'), 1)
  const blocks = (store.db.prepare("SELECT ledger FROM events WHERE chain = 'ethereum' ORDER BY seq").all() as { ledger: number }[]).map((r) => r.ledger)
  assert.deepEqual(blocks, [100, 101, 129, 130, 160, 240, 240, 247])
  assert.equal(store.cursor('ethereum', 0).next, 251)
})

test('a reorg that removes events deletes them with their derived rows and transactions', async () => {
  const store = new Store(':memory:')
  const chain = chainWithEvents()
  const ingester = make(chain, store)
  await catchUp(ingester)
  const notes = count(store, 'notes')
  chain.fork(235) // block 240's two events are gone, nothing replaces them
  await catchUp(ingester)
  assert.equal(count(store, 'events'), 5)
  assert.equal(count(store, 'transactions'), 5)
  assert.ok(count(store, 'notes') <= notes)
  assert.equal(count(store, 'notes'), 1)
  assert.equal((store.db.prepare("SELECT count(*) c FROM notes WHERE seq NOT IN (SELECT seq FROM events)").get() as { c: number }).c, 0)
})

test('when no recorded hash matches, it goes back to just after finalized', async () => {
  const store = new Store(':memory:')
  const chain = chainWithEvents()
  const ingester = make(chain, store)
  await catchUp(ingester)
  chain.fork(231) // every recorded anchor (249, 250) changed; finalized is 230
  chain.put(233)
  await catchUp(ingester)
  assert.equal(store.reorgs('ethereum'), 1)
  assert.deepEqual(chain.calls.logs.at(-1), [231, 250])
  const blocks = (store.db.prepare("SELECT ledger FROM events WHERE chain = 'ethereum' ORDER BY seq").all() as { ledger: number }[]).map((r) => r.ledger)
  assert.deepEqual(blocks, [100, 101, 129, 130, 160, 233])
})

test('finalized blocks never roll back, and hashes at or below finalized are pruned', async () => {
  const store = new Store(':memory:')
  const chain = chainWithEvents()
  const ingester = make(chain, store)
  await catchUp(ingester)
  chain.finalized = 250
  await ingester.step()
  assert.deepEqual(store.anchors('ethereum'), [])
  assert.equal(store.reorgs('ethereum'), 0)
})

test('a block that changes while its batch is read is not stored', async () => {
  const store = new Store(':memory:')
  const chain = chainWithEvents()
  const client = chain.client()
  let reads = 0
  const flaky = { ...client, blockHash: async (n: number) => (n === 250 && reads++ === 1 ? '0xother' : client.blockHash(n)) }
  const ingester = new EthereumIngester({ store, client: flaky, deployBlock: DEPLOY, chunk: 200, sleep: async () => {} })
  await assert.rejects(ingester.step(), /changed while it was read/)
  assert.equal(count(store, 'events'), 0)
})

test('a block the node cannot serve yet is not a reorg: the poll fails and nothing is rolled back', async () => {
  const store = new Store(':memory:')
  const chain = chainWithEvents()
  const client = chain.client()
  let lagging = false
  const flaky = { ...client, blockHash: async (n: number) => (lagging && n === 250 ? null : client.blockHash(n)) }
  const ingester = new EthereumIngester({ store, client: flaky, deployBlock: DEPLOY, chunk: 30, sleep: async () => {} })
  await catchUp(ingester)
  const seqs = store.db.prepare('SELECT seq FROM events ORDER BY seq').all()
  lagging = true
  await assert.rejects(ingester.step(), /not available from the node yet/)
  assert.equal(store.reorgs('ethereum'), 0)
  assert.deepEqual(store.db.prepare('SELECT seq FROM events ORDER BY seq').all(), seqs)
  assert.equal(store.cursor('ethereum', 0).next, 251)
  lagging = false
  await catchUp(ingester)
  assert.equal(store.reorgs('ethereum'), 0)
})

test('logs of the anchored block that carry another block hash fail the batch', async () => {
  const store = new Store(':memory:')
  const chain = chainWithEvents()
  chain.put(250)
  const client = chain.client()
  const stale = { ...client, logs: async (f: number, t: number) => (await client.logs(f, t)).map((l) => (l.blockNumber === 250 ? { ...l, blockHash: '0xstale' } : l)) }
  const ingester = new EthereumIngester({ store, client: stale, deployBlock: DEPLOY, chunk: 200, sleep: async () => {} })
  await assert.rejects(ingester.step(), /another chain/)
  assert.equal(count(store, 'events'), 0)
})
