// Stellar pool events as the flows and recovery read them: tree leaves in
// index order, and the encrypted payloads of each note and bridge out.
import { describe, expect, it } from 'vitest'

import { hex32 } from './hex'
import { liquidityAdded, noteLeaves, outboxLeaves, publishedBridgeOuts, publishedNotes, type PoolEvent } from './stellar'

const event = (name: string, topic: bigint, data: Record<string, unknown>): PoolEvent => ({
  name,
  topics: [name, topic],
  data,
  ledger: 1,
  txHash: 'tx',
  time: 0,
})

const events = [
  event('new_commitment_event', 0xc1n, { index: 1, encrypted_output: new Uint8Array([2]) }),
  event('new_commitment_event', 0xc0n, { index: 0, encrypted_output: new Uint8Array([1]) }),
  event('bridge_out_event', 0xb0n, {
    outbox_index: 0,
    deadline_bucket: 7n,
    refund_commitment: 0xf0n,
    encrypted_refund: new Uint8Array([3]),
    encrypted_bridge_message: [4, 5],
  }),
  event('liquidity_added_event', 0n, { amount: 50n }),
  event('liquidity_added_event', 0n, { amount: 25n }),
]

describe('Stellar pool events', () => {
  it('places note leaves at their tree index', () => {
    expect(noteLeaves(events)).toEqual([hex32(0xc0n), hex32(0xc1n)])
  })

  it('places each bridge message and its zero sibling in the outbox (docs/spec.md B6)', () => {
    expect(outboxLeaves(events)).toEqual([hex32(0xb0n), hex32(0)])
  })

  it('reads the encrypted payloads published with notes and bridge outs', () => {
    expect(publishedNotes(events)).toEqual([
      { index: 1, commitment: hex32(0xc1n), data: '0x02' },
      { index: 0, commitment: hex32(0xc0n), data: '0x01' },
    ])
    expect(publishedBridgeOuts(events)).toEqual([
      { message: hex32(0xb0n), deadline: 7n, refundCommitment: hex32(0xf0n), refund: '0x03', data: '0x0405' },
    ])
  })

  it('sums the liquidity the admin added', () => {
    expect(liquidityAdded(events)).toBe(75n)
  })
})
