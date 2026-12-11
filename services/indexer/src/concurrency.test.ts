import assert from 'node:assert/strict'
import { test } from 'node:test'

import { mapConcurrent } from './concurrency.ts'

test('keeps the input order and never runs more than the worker count at once', async () => {
  let running = 0
  let peak = 0
  const results = await mapConcurrent([30, 10, 20, 0, 5], 2, async (ms) => {
    running++
    peak = Math.max(peak, running)
    await new Promise((resolve) => setTimeout(resolve, ms))
    running--
    return ms * 2
  })
  assert.deepEqual(results, [60, 20, 40, 0, 10])
  assert.equal(peak, 2)
})

test('an empty list makes no call, and a failure rejects', async () => {
  assert.deepEqual(await mapConcurrent([], 4, async () => assert.fail('called')), [])
  await assert.rejects(
    mapConcurrent([1, 2], 2, async (n) => {
      if (n === 2) throw new Error('details unavailable')
      return n
    }),
    /details unavailable/,
  )
})
