// Stellar RPC keeps about 7 days: a read that starts before its oldest ledger
// restarts there and says history is limited, instead of failing outright.
import { rpc } from '@stellar/stellar-sdk'
import { afterEach, expect, it, vi } from 'vitest'

import { poolEvents } from './stellar'

afterEach(() => vi.restoreAllMocks())

const outOfRange = { code: -32602, message: 'startLedger must be within the ledger range: 6054703 - 6175662' }

it('restarts at the oldest ledger RPC has and reports the limit', async () => {
  const getEvents = vi
    .spyOn(rpc.Server.prototype, 'getEvents')
    .mockRejectedValueOnce(outOfRange)
    .mockResolvedValue({ events: [], cursor: 'c' } as never)
  vi.spyOn(rpc.Server.prototype, 'getHealth').mockResolvedValue({ oldestLedger: 6054703 } as never)
  const limited = vi.fn()

  expect(await poolEvents(5387782, limited)).toEqual([])

  expect(limited).toHaveBeenCalledOnce()
  expect(getEvents.mock.calls[1][0]).toMatchObject({ startLedger: 6054703 })
})

it('does not report a limit when the start is in range, and rethrows other errors', async () => {
  vi.spyOn(rpc.Server.prototype, 'getEvents').mockResolvedValue({ events: [], cursor: 'c' } as never)
  const limited = vi.fn()
  await poolEvents(6100000, limited)
  expect(limited).not.toHaveBeenCalled()

  vi.spyOn(rpc.Server.prototype, 'getEvents').mockReset().mockRejectedValue(new Error('rpc down'))
  await expect(poolEvents(6100000)).rejects.toThrow('rpc down')
})

it('returns nothing, without retrying, for a start after the latest ledger', async () => {
  const getEvents = vi.spyOn(rpc.Server.prototype, 'getEvents').mockRejectedValue({ code: -32602, message: 'startLedger must be within the ledger range: 6054703 - 6175662' })
  vi.spyOn(rpc.Server.prototype, 'getHealth').mockResolvedValue({ oldestLedger: 6054703 } as never)
  const limited = vi.fn()

  expect(await poolEvents(6175700, limited)).toEqual([])

  expect(getEvents).toHaveBeenCalledOnce()
  expect(limited).not.toHaveBeenCalled()
})
