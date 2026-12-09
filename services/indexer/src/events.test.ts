import assert from 'node:assert/strict'
import { test } from 'node:test'

import { canonicalize, hex32 } from './events.ts'
import { ZERO_GVK, bigU256, bytes, none, newCommitment, rawEvent, structValue, sym, u32, u64 } from './test-helpers.ts'

test('canonicalizes new_commitment with its ciphertext', () => {
  const e = canonicalize(newCommitment(7, 3))
  assert.equal(e.name, 'new_commitment')
  assert.equal(e.known, true)
  assert.deepEqual(e.data, {
    commitment: hex32(7),
    index: 3,
    encrypted_output: '0xaabb',
    gvk_ciphertext: { rx: hex32(1), ry: hex32(2), c1: hex32(3), c2: hex32(4), c3: hex32(5) },
  })
  assert.deepEqual(Object.keys(JSON.parse(e.raw)), ['topics', 'value'])
})

test('an all-zero ciphertext (refund notes) and a None ciphertext are null', () => {
  const refund = canonicalize(
    rawEvent([sym('new_commitment_event'), bigU256(9)], structValue({ index: u32(0), encrypted_output: bytes(''), gvk_ciphertext: ZERO_GVK() })),
  )
  assert.equal(refund.data.gvk_ciphertext, null)
  const nullifier = canonicalize(rawEvent([sym('new_nullifier_event'), bigU256(5)], structValue({ gvk_ciphertext: none() })))
  assert.deepEqual(nullifier.data, { nullifier: hex32(5), gvk_ciphertext: null })
})

test('canonicalizes bridge_out with decimal text for the deadline', () => {
  const big = 2n ** 60n
  const e = canonicalize(
    rawEvent(
      [sym('bridge_out_event'), bigU256(11)],
      structValue({
        outbox_index: u32(4),
        deadline_bucket: u64(big),
        refund_commitment: bigU256(12),
        refund_ciphertext: ZERO_GVK(),
        bridge_ciphertext: ZERO_GVK(),
        encrypted_refund: bytes('01'),
        encrypted_bridge_message: bytes('0203'),
      }),
    ),
  )
  assert.equal(e.name, 'bridge_out')
  assert.equal(e.data.bridge_message, hex32(11))
  assert.equal(e.data.deadline_bucket, big.toString())
  assert.equal(e.data.outbox_index, 4)
  assert.equal(e.data.encrypted_bridge_message, '0x0203')
})

test('an unknown kind is kept with its payload and flagged', () => {
  const e = canonicalize(rawEvent([sym('future_event'), bigU256(1)], structValue({ amount: u64(5) })))
  assert.equal(e.known, false)
  assert.equal(e.name, 'future_event')
  assert.deepEqual(e.data, { topics: ['1'], value: { amount: '5' } })
})
