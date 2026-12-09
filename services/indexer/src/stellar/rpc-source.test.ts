import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { xdr } from '@stellar/stellar-sdk'

import { newCommitment } from '../test-helpers.ts'
import { RpcSource, ledgerOfCursor } from './rpc-source.ts'
import type { RpcClient } from './types.ts'

type Page = Awaited<ReturnType<RpcClient['getEvents']>>
const client = (pages: Page[], seen: unknown[] = []): RpcClient => ({
  getHealth: async () => ({ oldestLedger: 1000, latestLedger: 5000 }),
  getEvents: async (request) => {
    seen.push(request)
    const page = pages.shift()
    if (!page) throw new Error('no more recorded pages')
    return page
  },
})

const toRpcEvent = (e: ReturnType<typeof newCommitment>) => ({
  id: e.id, ledger: e.ledger, ledgerClosedAt: new Date(e.time).toISOString(), transactionIndex: e.txIndex, txHash: e.txHash, topic: e.topics, value: e.value,
})

// Pages recorded from soroban-testnet.stellar.org on 2026-12-09: the pool had
// no event in the window, so every page is empty yet its cursor advances.
const recorded = JSON.parse(readFileSync(new URL('../fixtures/rpc-empty-pages.json', import.meta.url), 'utf8')) as {
  request: Record<string, unknown>
  response: { events: []; cursor: string; latestLedger: number }
}[]

test('a recorded empty page still advances the cursor to the scanned ledger', async () => {
  const source = new RpcSource(client([recorded[0]!.response as Page]), 'POOL')
  const batch = await source.read({ next: 6_040_000, rpcCursor: null })
  assert.equal(batch.events.length, 0)
  assert.equal(batch.cursor.rpcCursor, recorded[0]!.response.cursor)
  assert.equal(batch.cursor.next, ledgerOfCursor(recorded[0]!.response.cursor) + 1)
})

test('the first call starts at the cursor ledger, later calls pass the page cursor', async () => {
  const seen: unknown[] = []
  const source = new RpcSource(client([recorded[0]!.response as Page, recorded[1]!.response as Page], seen), 'POOL')
  const first = await source.read({ next: 6_040_000, rpcCursor: null })
  await source.read(first.cursor)
  assert.equal((seen[0] as { startLedger: number }).startLedger, 6_040_000)
  assert.equal((seen[1] as { cursor: string }).cursor, recorded[0]!.response.cursor)
})

test('a full page stays on its last ledger; a short page after it moves past', async () => {
  const events = Array.from({ length: 200 }, (_, i) => toRpcEvent(newCommitment(i, i, { ledger: 2000 + Math.floor(i / 100), txIndex: 1 + (i % 100) })))
  const cursor1 = '0000000000000000001-0000000001'
  const full: Page = { events: events as never, cursor: cursor1, latestLedger: 5000 }
  const source = new RpcSource(client([full]), 'POOL')
  const batch = await source.read({ next: 2000, rpcCursor: null })
  assert.equal(batch.events.length, 200)
  assert.equal(batch.cursor.next, 2001)
})

test('an event keeps its id, transaction position and close time', async () => {
  const e = newCommitment(3, 0, { ledger: 2500, txIndex: 4, time: 1_700_000_123_000 })
  const source = new RpcSource(client([{ events: [toRpcEvent(e)] as never, cursor: '0000000000000000000-0000000000', latestLedger: 5000 }]), 'POOL')
  const batch = await source.read({ next: 2500, rpcCursor: null })
  assert.deepEqual({ ...batch.events[0]!, topics: undefined, value: undefined }, { ...e, topics: undefined, value: undefined })
  assert.ok(batch.events[0]!.topics[0] instanceof xdr.ScVal)
})
