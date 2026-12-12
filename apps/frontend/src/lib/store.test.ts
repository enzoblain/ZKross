// The browser records: notes are never duplicated or lost, and a corrupt or
// blocked storage reads as empty instead of breaking the app.
import { beforeEach, describe, expect, it, vi } from 'vitest'

import * as store from './store'
import type { Transfer } from './store'
import type { Hex } from './zk/types'

const storage = new Map<string, string>()

beforeEach(() => {
  storage.clear()
  vi.stubGlobal('window', {
    localStorage: { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => storage.set(k, v) },
  })
})

const note = (commitment: Hex, amount = '10', pk: Hex = '0x01') => ({
  network: 'stellar' as const,
  pk,
  amount,
  blinding: '0xb1' as Hex,
  commitment,
})

describe('notes', () => {
  it('adds a note once, and takes it off the watch list when it lands', () => {
    store.watchNote(note('0xc1'))
    store.watchNote(note('0xc1'))
    expect(store.watchedNotes('stellar')).toHaveLength(1)
    store.addNote({ ...note('0xc1'), leafIndex: 4 })
    store.addNote({ ...note('0xc1'), leafIndex: 4 })
    expect(store.watchedNotes('stellar')).toEqual([])
    expect(store.notes('stellar', '0x01')).toEqual([{ ...note('0xc1'), leafIndex: 4, spent: false }])
  })

  it('counts only the unspent notes of one key and chain', () => {
    store.addNote({ ...note('0xc1', '10'), leafIndex: 0 })
    store.addNote({ ...note('0xc2', '5'), leafIndex: 1 })
    store.addNote({ ...note('0xc3', '7', '0x02'), leafIndex: 2 })
    store.markSpent('stellar', ['0xc2'])
    expect(store.balanceOf('stellar', '0x01')).toBe(10n)
    expect(store.balanceOf('ethereum', '0x01')).toBe(0n)
    expect(store.privateBalance('stellar')).toBe(17n)
  })

  it('tells subscribers about every change, until they unsubscribe', () => {
    const listener = vi.fn()
    const unsubscribe = store.subscribe(listener)
    store.watchNote(note('0xc1'))
    unsubscribe()
    store.watchNote(note('0xc2'))
    expect(listener).toHaveBeenCalledTimes(1)
  })
})

describe('transfers', () => {
  const transfer = (id: string, createdAt: number, patch: Partial<Transfer> = {}): Transfer => ({
    id,
    from: 'ethereum',
    to: 'stellar',
    createdAt,
    amount: '1',
    recipient: '',
    sender: '',
    identity: { network: 'ethereum', address: '0xA11CE' },
    deadlineBucket: '0',
    claimSecret: '0x1',
    recipientPk: '0x',
    refundPk: '0x',
    refundBlinding: '0x2',
    status: 'created',
    txs: {},
    ...patch,
  })

  it('updates a transfer in place and lists the newest first', () => {
    store.putTransfer(transfer('a', 1))
    store.putTransfer(transfer('b', 2))
    store.putTransfer(transfer('a', 1, { status: 'sent' }))
    expect(store.transfers().map((t) => [t.id, t.status])).toEqual([['b', 'created'], ['a', 'sent']])
  })

  it('treats withdrawn, kept, refunded and pre-identity records as finished', () => {
    expect(store.isFinished(transfer('a', 1, { status: 'rootPosted' }))).toBe(false)
    for (const status of ['withdrawn', 'kept', 'refunded'] as const) expect(store.isFinished(transfer('a', 1, { status }))).toBe(true)
    const legacy = { ...transfer('a', 1), identity: undefined } as unknown as Transfer
    expect(store.isLegacy(legacy)).toBe(true)
    expect(store.isFinished(legacy)).toBe(true)
  })
})

it('reads corrupt storage as empty', () => {
  storage.set('zkross:v1', '{not json')
  expect(store.transfers()).toEqual([])
  expect(store.privateBalance('stellar')).toBe(0n)
})
