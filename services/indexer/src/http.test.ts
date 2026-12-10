import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, describe, it } from 'node:test'

import { fetchWithTimeout, redactUrls, stellarRpc } from './http.ts'
import { DataLakeSource } from './stellar/datalake-source.ts'

describe('request deadlines', () => {
  // A server that accepts connections and never answers, as a dead connection behaves.
  const server = http.createServer(() => {})
  let base: string
  before(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
  })
  after(() => {
    server.closeAllConnections()
    server.close()
  })

  const fails = async (promise: Promise<unknown>, ms: number) => {
    const start = Date.now()
    await assert.rejects(promise)
    assert.ok(Date.now() - start < ms, `took ${Date.now() - start} ms`)
  }

  it('fetchWithTimeout gives up on a request left unanswered', () => fails(fetchWithTimeout(base, 200), 5_000))

  it('the data lake gives up on a download left unanswered', () => {
    const lake = new DataLakeSource({ archiveUrl: base, pool: 'CPOOL', passphrase: 'Test', timeoutMs: 200 })
    return fails(lake.read({ next: 100, rpcCursor: null }, 102), 5_000)
  })

  it('the Stellar RPC client gives up on a request left unanswered', () => fails(stellarRpc(base, 200).getHealth(), 5_000))
})

describe('redactUrls', () => {
  it('removes URLs, keys included, and keeps the rest of the message', () => {
    assert.equal(
      redactUrls('HTTP request failed.\nURL: https://eth-sepolia.g.alchemy.com/v2/abc123\nDetails: fetch failed'),
      'HTTP request failed.\nURL: <url>\nDetails: fetch failed',
    )
    assert.equal(redactUrls('no url here'), 'no url here')
    assert.equal(redactUrls('see "wss://node.example/ws?key=x" now'), 'see "<url>" now')
  })
})
