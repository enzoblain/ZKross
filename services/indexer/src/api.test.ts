import assert from 'node:assert/strict'
import type http from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, describe, it } from 'node:test'

import { clientKey, startApi, type ChainLive } from './api.ts'
import { Queries } from './queries.ts'
import { bridgeOutEvent, noteEvent, SEPOLIA, sepoliaStore } from './test-helpers.ts'
import { ChainTrees } from './trees/chain-trees.ts'
import { rootFromPath } from './trees/merkle.ts'

const NOW = 1_800_000_000_000

describe('HTTP API', () => {
  const store = sepoliaStore()
  // Stellar: two notes, one liquidity event and a transaction with its details.
  store.applyBatch(
    'stellar',
    [
      noteEvent(0, 11n, 500),
      noteEvent(1, 12n, 500),
      bridgeOutEvent(0, 13n, 501),
      { id: 'l-1', ledger: 502, txHash: '0xliq', name: 'liquidity_added', known: true, data: { from: 'GA', amount: '30000000' }, raw: '{}' },
      { id: 'l-2', ledger: 503, txHash: '0xliq2', name: 'liquidity_added', known: true, data: { from: 'GA', amount: '12' }, raw: '{}' },
    ],
    [{ hash: '0xliq', ledger: 502, position: 1, time: 42, sender: 'GA', usdc: [{ from: 'GA', to: 'CPOOL', amount: '30000000' }] }],
    { next: 504, rpcCursor: null },
  )
  const live: Record<'stellar' | 'ethereum', ChainLive> = {
    stellar: { head: 510, source: 'rpc', stalled: false, lastError: null, lastRunAt: NOW - 1000, check: null, checkError: null },
    ethereum: { head: SEPOLIA.block + 3, source: 'rpc', stalled: false, lastError: null, lastRunAt: NOW - 1000, check: null, checkError: null },
  }
  let server: http.Server
  let base: string

  before(async () => {
    server = await startApi({
      host: '127.0.0.1',
      port: 0,
      origins: ['http://localhost:5173'],
      ratePerMinute: 1000,
      trustProxy: false,
      queries: new Queries(store),
      trees: { stellar: new ChainTrees(store, 'stellar'), ethereum: new ChainTrees(store, 'ethereum') },
      live: { stellar: () => live.stellar, ethereum: () => live.ethereum },
      remoteRoots: {
        stellar: () => ({ posted: 1, unmatched: ['0x01'], pairedOutboxCount: 2 }),
        ethereum: () => ({ posted: 0, unmatched: [], pairedOutboxCount: 2 }),
      },
      now: () => NOW,
    })
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })
  after(() => server.close())

  const get = async (path: string, headers: Record<string, string> = {}) => {
    const response = await fetch(base + path, { headers })
    return { status: response.status, headers: response.headers, body: (await response.json()) as any }
  }

  it('serves Merkle paths that rebuild the Sepolia pool on-chain roots, for every leaf of both trees', async () => {
    const notes = await get('/v1/ethereum/trees/notes')
    assert.equal(notes.body.root, SEPOLIA.root)
    assert.equal(notes.body.count, SEPOLIA.nextIndex)
    assert.deepEqual(notes.body.leaves, SEPOLIA.notes)
    assert.deepEqual(notes.body.indexedTo, { ledger: SEPOLIA.block, time: notes.body.indexedTo.time })
    for (const [tree, root, size] of [
      ['notes', SEPOLIA.root, SEPOLIA.nextIndex],
      ['outbox', SEPOLIA.outboxRoot, SEPOLIA.outboxNextIndex],
    ] as const) {
      for (let index = 0; index < size; index++) {
        const { status, body } = await get(`/v1/ethereum/trees/${tree}/paths/${index}`)
        assert.equal(status, 200)
        assert.equal(body.root, root)
        assert.equal(body.siblings.length, 20)
        assert.equal(rootFromPath(BigInt(body.leaf), index, body.siblings.map(BigInt)), BigInt(root))
      }
    }
  })

  it('serves the tree and paths of a prefix (the root another chain knows)', async () => {
    const prefix = await get('/v1/ethereum/trees/outbox?count=4')
    assert.equal(prefix.body.count, 4)
    assert.deepEqual(prefix.body.leaves, [SEPOLIA.outbox[0], `0x${'0'.repeat(64)}`, SEPOLIA.outbox[1], `0x${'0'.repeat(64)}`])
    const path = await get('/v1/ethereum/trees/outbox/paths/2?count=4')
    assert.equal(path.body.root, prefix.body.root)
    assert.equal(rootFromPath(BigInt(path.body.leaf), 2, path.body.siblings.map(BigInt)), BigInt(prefix.body.root))
    assert.equal((await get('/v1/ethereum/trees/outbox/paths/4?count=4')).status, 404)
    assert.equal((await get(`/v1/ethereum/trees/notes?count=${SEPOLIA.nextIndex + 1}`)).status, 404)
    assert.equal((await get('/v1/ethereum/trees/notes/paths/x')).status, 400)
  })

  it('pages notes by seq', async () => {
    const first = await get('/v1/ethereum/notes?limit=100')
    assert.equal(first.body.items.length, 100)
    assert.equal(first.body.items[0].index, 0)
    assert.equal(first.body.items[0].commitment, SEPOLIA.notes[0])
    assert.equal(first.body.items[0].encryptedOutput, '0xaa')
    assert.equal(first.body.items[0].gvkCiphertext, null)
    assert.equal(first.body.next, first.body.items[99].seq)
    const rest = await get(`/v1/ethereum/notes?after=${first.body.next}&limit=100`)
    assert.equal(rest.body.items.length, SEPOLIA.nextIndex - 100)
    assert.equal(rest.body.next, null)
    assert.equal((await get('/v1/ethereum/notes?limit=1001')).status, 400)
    assert.equal((await get('/v1/ethereum/notes?limit=0')).status, 400)
    assert.equal((await get('/v1/ethereum/notes?after=-1')).status, 400)
  })

  it('serves bridge outs, events, transactions and liquidity', async () => {
    const outs = await get('/v1/stellar/bridge-outs')
    assert.equal(outs.body.items.length, 1)
    assert.equal(outs.body.items[0].outboxIndex, 0)
    assert.equal(outs.body.items[0].encryptedBridgeMessage, '0xcc')
    assert.equal(outs.body.items[0].ledger, 501)
    assert.equal(outs.body.items[0].settlement, null)
    assert.deepEqual(outs.body.indexedTo, { ledger: 503, time: outs.body.indexedTo.time })

    const events = await get('/v1/stellar/events')
    assert.deepEqual(events.body.items.map((e: { name: string }) => e.name), ['new_commitment', 'new_commitment', 'bridge_out', 'liquidity_added', 'liquidity_added'])
    assert.equal(events.body.items[3].time, 42)

    const txs = await get('/v1/stellar/transactions')
    const liq = txs.body.items.find((t: { hash: string }) => t.hash === '0xliq')
    assert.equal(liq.sender, 'GA')
    assert.deepEqual(liq.usdc, [{ from: 'GA', to: 'CPOOL', amount: '30000000' }])
    assert.equal(liq.events.length, 1)
    const paged = await get('/v1/stellar/transactions?limit=1')
    assert.equal(paged.body.items.length, 1)
    assert.notEqual(paged.body.next, null)

    assert.equal((await get('/v1/stellar/liquidity')).body.total, '30000012')
  })

  it('reports each chain in /v1/status', async () => {
    const { body } = await get('/v1/status')
    assert.equal(body.stellar.indexedTo.ledger, 503)
    assert.equal(body.stellar.lag, 7)
    assert.equal(body.stellar.notes, 2)
    assert.equal(body.stellar.bridgeOuts, 1)
    assert.equal(body.stellar.verified, null)
    assert.equal(body.ethereum.notes, SEPOLIA.nextIndex)
    assert.equal(body.ethereum.lag, 3)
    assert.equal(body.ethereum.reorgs, 0)
    assert.deepEqual(body.stellar.remoteRoots, { posted: 1, unmatched: ['0x01'], pairedOutboxCount: 2 })
    store.setVerified('ethereum', true, 77)
    const after = (await get('/v1/status')).body
    assert.equal(after.ethereum.verified, true)
    assert.equal(after.ethereum.verifiedAt, 77)
  })

  it('answers /health while both ingesters run, 503 otherwise', async () => {
    assert.deepEqual((await get('/health')).body, { ok: true })
    live.stellar.lastRunAt = NOW - 3 * 60_000
    const stale = await get('/health')
    assert.equal(stale.status, 503)
    assert.match(stale.body.error, /stellar/)
    live.stellar.lastRunAt = NOW
  })

  it('limits CORS to the configured origins and refuses other methods and routes', async () => {
    const ok = await get('/v1/status', { origin: 'http://localhost:5173' })
    assert.equal(ok.headers.get('access-control-allow-origin'), 'http://localhost:5173')
    assert.equal((await get('/v1/status', { origin: 'https://evil.example' })).status, 403)
    assert.equal((await fetch(`${base}/v1/status`, { method: 'POST' })).status, 405)
    assert.equal((await get('/v1/solana/notes')).status, 404)
    assert.equal((await get('/nope')).status, 404)
  })
})

describe('HTTP API limits', () => {
  it('answers 503 for a chain not indexed yet and 429 past the rate limit', async () => {
    const store = sepoliaStore()
    const idle: ChainLive = { head: 0, source: null, stalled: false, lastError: null, lastRunAt: null, check: null, checkError: null }
    const server = await startApi({
      host: '127.0.0.1',
      port: 0,
      origins: [],
      ratePerMinute: 2,
      trustProxy: true,
      queries: new Queries(store),
      trees: { stellar: new ChainTrees(store, 'stellar'), ethereum: new ChainTrees(store, 'ethereum') },
      live: { stellar: () => idle, ethereum: () => idle },
    })
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    try {
      // The proxy appends the client's address; what the client wrote before it is ignored.
      let spoof = 0
      const as = (ip: string, path = '/v1/stellar/notes') => fetch(base + path, { headers: { 'x-forwarded-for': `10.9.9.${spoof++}, ${ip}` } })
      assert.equal((await as('1.1.1.1')).status, 503)
      assert.equal((await as('1.1.1.1', '/v1/status')).status, 200)
      assert.equal((await as('1.1.1.1')).status, 429)
      assert.equal((await as('2.2.2.2', '/v1/ethereum/notes')).status, 200)
      // One IPv6 /64 is one client.
      assert.equal((await as('2001:db8:1:2::1')).status, 503)
      assert.equal((await as('2001:db8:1:2::ffff')).status, 503)
      assert.equal((await as('2001:db8:1:2:aaaa::2')).status, 429)
    } finally {
      server.close()
    }
  })

  it('tracks a bounded number of clients, forgetting the oldest', async () => {
    const store = sepoliaStore()
    const idle: ChainLive = { head: 0, source: null, stalled: false, lastError: null, lastRunAt: null, check: null, checkError: null }
    const server = await startApi({
      host: '127.0.0.1',
      port: 0,
      origins: [],
      ratePerMinute: 1,
      trustProxy: true,
      maxClients: 2,
      queries: new Queries(store),
      trees: { stellar: new ChainTrees(store, 'stellar'), ethereum: new ChainTrees(store, 'ethereum') },
      live: { stellar: () => idle, ethereum: () => idle },
    })
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    try {
      const as = async (ip: string) => (await fetch(`${base}/health`, { headers: { 'x-forwarded-for': ip } })).status
      assert.equal(await as('1.1.1.1'), 503)
      assert.equal(await as('1.1.1.1'), 429)
      assert.equal(await as('2.2.2.2'), 503)
      assert.equal(await as('3.3.3.3'), 503)
      // 1.1.1.1 was the oldest and was forgotten when 3.3.3.3 arrived; 3.3.3.3 is still tracked.
      assert.equal(await as('1.1.1.1'), 503)
      assert.equal(await as('3.3.3.3'), 429)
    } finally {
      server.close()
    }
  })

  it('serves errors without the URLs they quote', async () => {
    const store = sepoliaStore()
    const failing: ChainLive = {
      head: 0, source: 'rpc', stalled: true, lastRunAt: null, check: null,
      lastError: 'HTTP request failed. URL: https://eth-sepolia.example/v2/secret-key Details: timeout',
      checkError: 'fetch https://rpc.example/?key=abc failed',
    }
    const server = await startApi({
      host: '127.0.0.1', port: 0, origins: [], ratePerMinute: 100, trustProxy: false,
      queries: new Queries(store),
      trees: { stellar: new ChainTrees(store, 'stellar'), ethereum: new ChainTrees(store, 'ethereum') },
      live: { stellar: () => failing, ethereum: () => failing },
    })
    try {
      const body = (await (await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/status`)).json()) as any
      assert.equal(body.ethereum.lastError, 'HTTP request failed. URL: <url> Details: timeout')
      assert.equal(body.ethereum.checkError, 'fetch <url> failed')
    } finally {
      server.close()
    }
  })
})

describe('clientKey', () => {
  it('keys IPv4 by address and IPv6 by /64', () => {
    assert.equal(clientKey('203.0.113.7'), '203.0.113.7')
    assert.equal(clientKey('::ffff:203.0.113.7'), '203.0.113.7')
    assert.equal(clientKey('2001:db8:0:1::5'), '2001:db8:0:1::/64')
    assert.equal(clientKey('2001:0db8:0000:0001:ffff:1:2:3'), '2001:db8:0:1::/64')
    assert.equal(clientKey('fe80::1%en0'), 'fe80:0:0:0::/64')
    assert.equal(clientKey('::1'), '0:0:0:0::/64')
  })
})
