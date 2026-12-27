// The indexer client and the indexer-or-RPC choice: pages are followed, a
// chain that is unverified, stalled, behind or unreachable is not read, and
// the RPC tail is merged without duplicates.
import { rpc } from '@stellar/stellar-sdk'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { hex32 } from './hex'
import { IndexerUnavailable, indexedHistory, indexedTransactions, indexerStatus } from './indexer'
import { noteLeavesOf, outboxLeavesOf, pools, readHistory } from './pools'
import type { History, PublishedBridgeOut, PublishedNote } from './pools'
import type { Hex } from './zk/types'

const TO = { ledger: 1000, time: 1 }
const status = (over: object = {}) => ({ indexedTo: TO, head: 1005, lag: 5, verified: true, stalled: false, notes: 3, bridgeOuts: 2, events: 4, lastError: null, ...over })
const note = (index: number) => ({ seq: index + 1, index, commitment: `0x0${index}`, encryptedOutput: `0xe${index}` })
const out = (outboxIndex: number) => ({
  seq: 100 + outboxIndex,
  bridgeMessage: `0xb${outboxIndex}`,
  outboxIndex,
  deadlineBucket: '498055',
  refundCommitment: `0xc${outboxIndex}`,
  encryptedRefund: `0xf${outboxIndex}`,
  encryptedBridgeMessage: `0xd${outboxIndex}`,
})

/** Routes of a fake indexer; a function answers by request URL. */
function serve(routes: Record<string, (url: URL) => unknown>) {
  const fetchMock = vi.fn(async (input: string) => {
    const url = new URL(input)
    const route = routes[url.pathname]
    if (!route) return new Response('{}', { status: 404 })
    return new Response(JSON.stringify(route(url)), { status: 200 })
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

/** A paged list over `items`, two per page. */
const paged = (items: { seq: number }[]) => (url: URL) => {
  const after = Number(url.searchParams.get('after'))
  const rest = items.filter((i) => i.seq > after).slice(0, 2)
  const last = rest.at(-1)
  return { items: rest, next: last && items.some((i) => i.seq > last.seq) ? last.seq : null, indexedTo: TO }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('the indexer client', () => {
  it('reads every page of notes and bridge outs, in the app’s shapes', async () => {
    serve({
      '/v1/status': () => ({ ethereum: status() }),
      '/v1/ethereum/notes': paged([note(0), note(1), note(2)]),
      '/v1/ethereum/bridge-outs': paged([out(0), out(2)]),
    })

    const h = await indexedHistory('ethereum')

    expect(h.notes).toEqual([
      { index: 0, commitment: '0x00', data: '0xe0' },
      { index: 1, commitment: '0x01', data: '0xe1' },
      { index: 2, commitment: '0x02', data: '0xe2' },
    ])
    expect(h.bridgeOuts[1]).toEqual({ message: '0xb2', deadline: 498055n, refundCommitment: '0xc2', refund: '0xf2', data: '0xd2' })
    expect(h.to).toBe(1000)
  })

  it.each([
    ['unverified', { verified: null }, /not verified/],
    ['failed its root check', { verified: false }, /not verified/],
    ['stalled', { stalled: true, lastError: 'rpc down' }, /stalled.*rpc down/],
    ['too far behind', { lag: 721 }, /behind/],
    ['not indexed yet', { indexedTo: null }, /not indexed/],
  ])('refuses a chain that is %s', async (_name, over, message) => {
    serve({ '/v1/status': () => ({ stellar: status({ lag: 0, ...over }) }) })
    await expect(indexerStatus('stellar')).rejects.toThrow(message)
    await expect(indexerStatus('stellar')).rejects.toBeInstanceOf(IndexerUnavailable)
  })

  it('allows 720 Stellar ledgers but only 300 Sepolia blocks of lag', async () => {
    serve({ '/v1/status': () => ({ stellar: status({ lag: 720 }), ethereum: status({ lag: 301 }) }) })
    await expect(indexerStatus('stellar')).resolves.toBeDefined()
    await expect(indexerStatus('ethereum')).rejects.toThrow(/behind/)
  })

  it('treats an error answer, a network failure and a timeout as unavailable', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 503 })))
    await expect(indexerStatus('stellar')).rejects.toThrow(/HTTP 503/)
    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new TypeError('fetch failed'))))
    await expect(indexerStatus('stellar')).rejects.toThrow(/did not answer/)
    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new DOMException('timed out', 'TimeoutError'))))
    await expect(indexerStatus('stellar')).rejects.toBeInstanceOf(IndexerUnavailable)
  })

  it('refuses a list shorter than the status counts: a truncated list is not the history', async () => {
    serve({
      '/v1/status': () => ({ ethereum: status() }),
      '/v1/ethereum/notes': paged([note(0), note(1)]),
      '/v1/ethereum/bridge-outs': paged([out(0), out(2)]),
    })
    await expect(indexedHistory('ethereum')).rejects.toThrow(/notes list has 2 items/)
    serve({
      '/v1/status': () => ({ ethereum: status() }),
      '/v1/ethereum/notes': paged([note(0), note(1), note(2)]),
      '/v1/ethereum/bridge-outs': paged([out(0)]),
    })
    await expect(indexedHistory('ethereum')).rejects.toThrow(/bridge outs list has 1 items/)
  })

  it('accepts lists that grew while they were read, within the counts before and after', async () => {
    let calls = 0
    serve({
      '/v1/status': () => (++calls === 1 ? { ethereum: status() } : { ethereum: status({ indexedTo: { ledger: 1001, time: 2 }, notes: 4 }) }),
      '/v1/ethereum/notes': paged([note(0), note(1), note(2), note(3)]),
      '/v1/ethereum/bridge-outs': paged([out(0), out(2)]),
    })
    const h = await indexedHistory('ethereum')
    expect(h.notes).toHaveLength(4)
    expect(h.to).toBe(1000)
  })

  it('reads only the notes when that is all that is wanted', async () => {
    const fetchMock = serve({
      '/v1/status': () => ({ ethereum: status() }),
      '/v1/ethereum/notes': paged([note(0), note(1), note(2)]),
    })
    const h = await indexedHistory('ethereum', 'notes')
    expect(h.bridgeOuts).toEqual([])
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('bridge-outs'))).toBe(false)
  })

  it('gives up on a list whose next page does not move forward', async () => {
    serve({
      '/v1/status': () => ({ ethereum: status() }),
      '/v1/ethereum/notes': () => ({ items: [note(0)], next: 0, indexedTo: TO }),
      '/v1/ethereum/bridge-outs': paged([]),
    })
    await expect(indexedHistory('ethereum')).rejects.toThrow(/without moving forward/)
  })

  it('refuses a list with a hole in it', async () => {
    serve({
      '/v1/status': () => ({ ethereum: status() }),
      '/v1/ethereum/notes': paged([note(0), note(2)]),
      '/v1/ethereum/bridge-outs': paged([]),
    })
    await expect(indexedHistory('ethereum')).rejects.toThrow(/gap/)
  })
})

describe('indexed transactions', () => {
  const event = (seq: number) => ({ seq, id: `e${seq}`, ledger: 900, txHash: 'aa', time: 5, name: 'new_commitment', data: {} })
  const tx = (seq: number, events: number, over: object = {}) => ({
    seq, hash: `h${seq}`, ledger: 900, time: 5, sender: 'G', usdc: [], events: Array.from({ length: events }, (_, i) => event(seq + i)), ...over,
  })

  it('reads every page and counts the events against the status', async () => {
    serve({ '/v1/status': () => ({ stellar: status() }), '/v1/stellar/transactions': paged([tx(1, 2), tx(3, 1), tx(4, 1)]) })
    const read = await indexedTransactions('stellar')
    expect(read.transactions.map((t) => t.hash)).toEqual(['h1', 'h3', 'h4'])
    expect(read.to).toBe(1000)
  })

  it('refuses a list that holds fewer events than the status counts', async () => {
    serve({ '/v1/status': () => ({ stellar: status() }), '/v1/stellar/transactions': paged([tx(1, 2), tx(3, 1)]) })
    await expect(indexedTransactions('stellar')).rejects.toThrow(/hold 3 events, its status 4/)
  })

  it('refuses a transaction whose sender or time is not stored yet', async () => {
    serve({ '/v1/status': () => ({ stellar: status() }), '/v1/stellar/transactions': paged([tx(1, 2), tx(3, 1), tx(4, 1, { time: null })]) })
    await expect(indexedTransactions('stellar')).rejects.toThrow(/has not stored the details of transaction h4/)
  })

  it('is unavailable when the chain is not verified', async () => {
    serve({ '/v1/status': () => ({ stellar: status({ verified: null }) }) })
    await expect(indexedTransactions('stellar')).rejects.toThrow(IndexerUnavailable)
  })
})

describe('indexer first, RPC after', () => {
  const published = (index: number): PublishedNote => ({ index, commitment: `0x0${index}` as Hex, data: `0xe${index}` as Hex })
  const bridged = (n: number): PublishedBridgeOut => ({ message: `0xb${n}` as Hex, deadline: 1n, refundCommitment: '0xc' as Hex, refund: '0xf' as Hex, data: '0xd' as Hex })
  const indexed = { notes: [published(0), published(1)], bridgeOuts: [bridged(0)], to: 1000 }

  it('reads the tail after the indexed ledger from RPC and merges it without duplicates', async () => {
    const rpc = vi.fn(async () => ({ notes: [published(1), published(2)], bridgeOuts: [bridged(0), bridged(2)], limited: false }))

    const h = await readHistory(async () => indexed, rpc)

    expect(rpc).toHaveBeenCalledWith(1001)
    expect(h.source).toBe('indexer')
    expect(h.notes.map((n) => n.index)).toEqual([0, 1, 2])
    expect(h.bridgeOuts.map((b) => b.message)).toEqual(['0xb0', '0xb2'])
    expect(h.limited).toBe(false)
  })

  it('reads everything from RPC when the tail start is older than RPC keeps', async () => {
    const rpc = vi.fn(async (from?: number) => ({ notes: [published(0), published(1), published(2)], bridgeOuts: [], limited: from !== undefined }))

    const h = await readHistory(async () => indexed, rpc)

    expect(rpc.mock.calls).toEqual([[1001], []])
    expect(h.source).toBe('rpc')
    expect(h.indexerError).toMatch(/too far behind/)
    expect(h.notes).toHaveLength(3)
  })

  it('falls back to RPC alone, from the deploy, when the indexer is unavailable, and says why', async () => {
    const rpc = vi.fn(async () => ({ notes: [published(0)], bridgeOuts: [], limited: true }))

    const h = await readHistory(async () => Promise.reject(new IndexerUnavailable('the indexer did not answer')), rpc)

    expect(rpc).toHaveBeenCalledWith()
    expect(h).toMatchObject({ source: 'rpc', limited: true, indexerError: 'the indexer did not answer' })
    expect(h.notes).toHaveLength(1)
  })

  it('does not hide a bug: an unexpected error is thrown, not swallowed as a fallback', async () => {
    await expect(readHistory(async () => Promise.reject(new TypeError('boom')), vi.fn())).rejects.toThrow('boom')
  })

  it('does not fall back to RPC when the tail read fails after the indexer answered', async () => {
    await expect(readHistory(async () => indexed, async () => Promise.reject(new Error('rpc down')))).rejects.toThrow('rpc down')
  })
})

describe('tree leaves for the proofs', () => {
  const published = (index: number): PublishedNote => ({ index, commitment: `0x0${index}` as Hex, data: '0xe' as Hex })
  const bridged = (n: number): PublishedBridgeOut => ({ message: `0xb${n}` as Hex, deadline: 1n, refundCommitment: '0xc' as Hex, refund: '0xf' as Hex, data: '0xd' as Hex })
  const history = (over: Partial<History>): History => ({ notes: [], bridgeOuts: [], source: 'indexer', limited: false, ...over })

  it('orders notes by index and pairs each bridge message with a zero leaf', () => {
    expect(noteLeavesOf(history({ notes: [published(1), published(0)] }))).toEqual(['0x00', '0x01'])
    expect(outboxLeavesOf(history({ bridgeOuts: [bridged(0), bridged(2)] }))).toEqual(['0xb0', hex32(0), '0xb2', hex32(0)])
  })

  it('refuses a history cut to the RPC window, even an empty one, and says why', () => {
    const cut = history({ notes: [published(8)], source: 'rpc', limited: true, indexerError: 'the indexer did not answer' })
    expect(() => noteLeavesOf(cut)).toThrow(/full history is unavailable.*the indexer did not answer/)
    expect(() => noteLeavesOf(history({ limited: true }))).toThrow(/full history is unavailable/)
    expect(() => outboxLeavesOf(cut)).toThrow(/full history is unavailable/)
  })

  it('refuses notes with a gap', () => {
    expect(() => noteLeavesOf(history({ notes: [published(0), published(2)] }))).toThrow(/note 1 is missing/)
  })

  it('reads the Stellar leaves older than the RPC window from the indexer', async () => {
    vi.spyOn(rpc.Server.prototype, 'getEvents').mockResolvedValue({ events: [], cursor: 'c' } as never)
    serve({
      '/v1/status': () => ({ stellar: status() }),
      '/v1/stellar/notes': paged([note(0), note(1), note(2)]),
      '/v1/stellar/bridge-outs': paged([out(0), out(2)]),
    })
    expect(await pools.stellar.noteLeaves()).toEqual(['0x00', '0x01', '0x02'])
    expect(await pools.stellar.outboxLeaves()).toEqual(['0xb0', hex32(0), '0xb2', hex32(0)])
  })
})
