import assert from 'node:assert/strict'
import { test } from 'node:test'

import { Store, type Cursor } from '../db.ts'
import { newCommitment } from '../test-helpers.ts'
import type { DataLakeSource } from './datalake-source.ts'
import { StellarIngester } from './ingest.ts'
import type { RpcSource } from './rpc-source.ts'
import type { Batch } from './types.ts'

// The chain: ledgers 10..59 hold one event each; the RPC window starts at 40
// and the margin is 5, so ledgers below 45 come from the data lake.
const DEPLOY = 10
const eventsAt = (from: number, to: number) => Array.from({ length: Math.max(0, to - from) }, (_, i) => newCommitment(from + i, from + i - DEPLOY, { ledger: from + i, txIndex: 1 }))

function harness(options: { lakeFailures?: number; rpcFailures?: number; head?: number } = {}) {
  let lakeFailures = options.lakeFailures ?? 0
  let rpcFailures = options.rpcFailures ?? 0
  const calls = { lake: [] as number[], rpc: [] as Cursor[], details: [] as string[] }
  const head = options.head ?? 59
  const lake = {
    checkNetwork: async () => {},
    read: async (cursor: Cursor, until: number): Promise<Batch> => {
      calls.lake.push(cursor.next)
      if (lakeFailures-- > 0) throw new Error('lake down')
      const end = Math.min(until, cursor.next + 10)
      return { events: eventsAt(cursor.next, end), cursor: { next: end, rpcCursor: null }, head: end - 1 }
    },
  } as unknown as DataLakeSource
  const rpc = {
    window: async () => ({ oldest: 40, latest: head }),
    read: async (cursor: Cursor): Promise<Batch> => {
      calls.rpc.push(cursor)
      if (rpcFailures-- > 0) throw new Error('rpc down')
      const from = cursor.next
      // Pages of at most 4 events; the cursor is the next ledger to read.
      const end = Math.min(head + 1, from + 4)
      return { events: eventsAt(from, end), cursor: { next: end, rpcCursor: `c${end}` }, head }
    },
  } as unknown as RpcSource
  const sleeps: number[] = []
  const make = (store: Store) =>
    new StellarIngester({
      store, rpc, lake, deployLedger: DEPLOY, rpcMargin: 5,
      details: async (hash) => { calls.details.push(hash); return { sender: 'GSENDER', usdc: [] } },
      sleep: async (ms) => { sleeps.push(ms) },
    })
  return { calls, sleeps, make }
}

const count = (store: Store, table: string) => (store.db.prepare(`SELECT count(*) c FROM ${table}`).get() as { c: number }).c

async function catchUp(ingester: StellarIngester) {
  while (await ingester.step());
}

test('reads the data lake up to the RPC window, then RPC, and stores every event once', async () => {
  const store = new Store(':memory:')
  const { calls, make } = harness()
  const ingester = make(store)
  await catchUp(ingester)
  assert.equal(count(store, 'events'), 50)
  assert.equal(count(store, 'notes'), 50)
  assert.ok(calls.lake.length > 0 && calls.rpc.length > 0)
  assert.equal(Math.max(...calls.lake) < 45, true)
  assert.equal(calls.rpc[0]!.next, 45)
  assert.equal(store.cursor('stellar', 0).next, 60)
  // One details lookup per transaction, never repeated.
  assert.equal(new Set(calls.details).size, calls.details.length)
  assert.equal(count(store, 'transactions'), 50)
})

test('a restart resumes from the stored cursor and writes nothing twice', async () => {
  const store = new Store(':memory:')
  const first = harness()
  const a = first.make(store)
  for (let i = 0; i < 3; i++) await a.step()
  const stopped = store.cursor('stellar', 0)
  assert.ok(stopped.next > DEPLOY)

  const second = harness()
  await catchUp(second.make(store))
  assert.equal(second.calls.lake[0], stopped.next)
  assert.equal(count(store, 'events'), 50)
})

test('a failing source writes nothing and the next attempt covers the same ledgers', async () => {
  const store = new Store(':memory:')
  const { calls, make } = harness({ lakeFailures: 2 })
  const ingester = make(store)
  await assert.rejects(ingester.step(), /lake down/)
  await assert.rejects(ingester.step(), /lake down/)
  assert.equal(count(store, 'events'), 0)
  assert.equal(store.cursor('stellar', DEPLOY).next, DEPLOY)
  await catchUp(ingester)
  assert.equal(count(store, 'events'), 50)
  assert.deepEqual(calls.lake.slice(0, 3), [10, 10, 10])
})

test('run retries with a doubling backoff, reports the stall, and recovers', async () => {
  const store = new Store(':memory:')
  const { sleeps, make } = harness({ lakeFailures: 3, rpcFailures: 1 })
  const ingester = make(store)
  const controller = new AbortController()
  const original = ingester.step.bind(ingester)
  ingester.step = async () => {
    const moved = await original()
    if (!moved) controller.abort()
    return moved
  }
  await ingester.run(controller.signal, 5000)
  assert.deepEqual(sleeps.slice(0, 4), [1000, 2000, 4000, 1000])
  assert.equal(ingester.status.stalled, false)
  assert.equal(count(store, 'events'), 50)
})

test('a stall is visible in the status until a read succeeds', async () => {
  const store = new Store(':memory:')
  const { make } = harness({ lakeFailures: 1 })
  const ingester = make(store)
  const controller = new AbortController()
  let seen: string | null = null
  const sleep = (ingester as unknown as { o: { sleep: (ms: number) => Promise<void> } }).o
  sleep.sleep = async () => { seen = ingester.status.lastError; controller.abort() }
  await ingester.run(controller.signal, 5000)
  assert.equal(seen, 'lake down')
  assert.equal(ingester.status.stalled, true)
})

test('caught up means no movement: the poll waits instead of spinning', async () => {
  const store = new Store(':memory:')
  const { make } = harness()
  const ingester = make(store)
  await catchUp(ingester)
  assert.equal(await ingester.step(), false)
})

test('nothing past the head: caught up without calling RPC', async () => {
  const store = new Store(':memory:')
  const { calls, make } = harness({ head: 5 })
  const ingester = make(store)
  assert.equal(await ingester.step(), false)
  assert.equal(calls.rpc.length + calls.lake.length, 0)
})

test('the status carries the stored cursor even when the first read fails', async () => {
  const store = new Store(':memory:')
  const ingester = harness({ lakeFailures: 1 }).make(store)
  await assert.rejects(ingester.step())
  assert.equal(ingester.status.next, DEPLOY)
})

test('run stops at once when the signal aborted during a step', async () => {
  const store = new Store(':memory:')
  const { make } = harness({ lakeFailures: 1 })
  const ingester = make(store)
  const controller = new AbortController()
  const original = ingester.step.bind(ingester)
  ingester.step = async () => {
    controller.abort()
    return original()
  }
  // The injected sleep is bypassed to exercise the default one.
  ;(ingester as unknown as { o: { sleep?: unknown } }).o.sleep = undefined
  const started = Date.now()
  await ingester.run(controller.signal, 60_000)
  assert.ok(Date.now() - started < 1000)
})
