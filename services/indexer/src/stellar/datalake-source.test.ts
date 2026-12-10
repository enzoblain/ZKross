import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { xdr } from '@stellar/stellar-sdk'

import { canonicalize } from '../events.ts'
import { DataLakeSource, decodeLedger, eventId, ledgerPath } from './datalake-source.ts'

// Ledger 6159004 of the testnet data lake and, recorded the same day, what
// Stellar RPC `getEvents` returned for the USDC contract in that ledger. The
// pool had no event in the RPC window, so a contract with events stands in:
// the decoder does not depend on which contract it filters for.
const CONTRACT = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA'
const lakeFile = new Uint8Array(readFileSync(new URL('../fixtures/ledger-6159004.xdr.zst', import.meta.url)))
const rpcRecorded = JSON.parse(readFileSync(new URL('../fixtures/rpc-sac-6159004.json', import.meta.url), 'utf8')) as {
  events: { id: string; ledger: number; ledgerClosedAt: string; transactionIndex: number; txHash: string; topic: string[]; value: string }[]
}

test('file paths follow the Galexie layout', () => {
  assert.equal(ledgerPath(5_387_782), 'FFADF7FF--5376000-5439999/FFADC9F9--5387782.xdr.zst')
})

test('event ids are the RPC ones', () => {
  assert.equal(eventId(6_159_004, 16, 0, 3), '0026452720755998720-0000000003')
})

test('the data-lake decoder gives the same events as RPC on a recorded ledger', () => {
  const decoded = decodeLedger(lakeFile, CONTRACT)
  assert.equal(decoded.ledger, 6_159_004)
  assert.equal(decoded.events.length, rpcRecorded.events.length)
  decoded.events.forEach((lake, i) => {
    const rpc = rpcRecorded.events[i]!
    assert.equal(lake.id, rpc.id)
    assert.equal(lake.ledger, rpc.ledger)
    assert.equal(lake.txHash, rpc.txHash)
    assert.equal(lake.txIndex, rpc.transactionIndex)
    assert.equal(lake.time, Date.parse(rpc.ledgerClosedAt))
    // Identical stored rows: the canonical event, raw XDR included, is the same.
    const fromRpc = canonicalize({
      id: rpc.id, ledger: rpc.ledger, txHash: rpc.txHash, txIndex: rpc.transactionIndex, time: lake.time,
      topics: rpc.topic.map((t) => xdr.ScVal.fromXDR(t, 'base64')),
      value: xdr.ScVal.fromXDR(rpc.value, 'base64'),
    })
    assert.deepEqual(canonicalize(lake), fromRpc)
  })
})

test('another contract in the same ledger yields no event', () => {
  assert.equal(decodeLedger(lakeFile, 'CBVC37MFGWDBTLAEGTEYPTTQDUO7KDVDD5RHWZVYN6BYOY3RTDLBGKRS').events.length, 0)
})

const response = (body: Uint8Array | object, ok = true, status = 200) => ({
  ok, status,
  arrayBuffer: async () => (body as Uint8Array).buffer.slice((body as Uint8Array).byteOffset, (body as Uint8Array).byteOffset + (body as Uint8Array).byteLength) as ArrayBuffer,
  json: async () => body,
})

test('reads a range of ledgers, up to the limit asked', async () => {
  const requested: string[] = []
  const lake = new DataLakeSource({
    archiveUrl: 'https://lake/', pool: CONTRACT, passphrase: 'P', batchSize: 5,
    fetch: async (url) => { requested.push(url); return response(lakeFile) },
  })
  // Every URL serves the 6159004 file, so a single-ledger range is the valid one.
  const batch = await lake.read({ next: 6_159_004, rpcCursor: null }, 6_159_005)
  assert.equal(batch.cursor.next, 6_159_005)
  assert.equal(batch.events.length, 2)
  assert.deepEqual(requested, [`https://lake/${ledgerPath(6_159_004)}`])
})

test('a missing file throws instead of skipping the ledger', async () => {
  const lake = new DataLakeSource({ archiveUrl: 'https://lake/', pool: CONTRACT, passphrase: 'P', fetch: async () => response({}, false, 404) })
  await assert.rejects(lake.read({ next: 6_159_004, rpcCursor: null }, 6_159_005), /no ledger 6159004 \(HTTP 404\)/)
})

test('refuses an archive of another network', async () => {
  const lake = new DataLakeSource({ archiveUrl: 'https://lake/', pool: CONTRACT, passphrase: 'Test', fetch: async () => response({ networkPassphrase: 'Public' }) })
  await assert.rejects(lake.checkNetwork(), /not "Test"/)
})

test('decodes the real pool events of a ledger, in emission order', () => {
  // Ledger 5390848 of testnet: a bridge out with its two nullifiers and two notes.
  const pool = 'CBVC37MFGWDBTLAEGTEYPTTQDUO7KDVDD5RHWZVYN6BYOY3RTDLBGKRS'
  const file = new Uint8Array(readFileSync(new URL('../fixtures/ledger-5390848.xdr.zst', import.meta.url)))
  const events = decodeLedger(file, pool).events.map(canonicalize)
  assert.deepEqual(events.map((e) => e.name), ['new_nullifier', 'new_nullifier', 'new_commitment', 'new_commitment', 'bridge_out'])
  assert.ok(events.every((e) => e.known))
  assert.deepEqual(events.map((e) => e.id.slice(-10)), ['0000000000', '0000000001', '0000000002', '0000000003', '0000000004'])
  assert.deepEqual(events.slice(2, 4).map((e) => e.data.index), [2, 3])
  assert.equal(events[4]!.data.outbox_index, 0)
  assert.match(String(events[4]!.data.bridge_message), /^0x[0-9a-f]{64}$/)
})
