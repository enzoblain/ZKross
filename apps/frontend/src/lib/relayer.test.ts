import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { RelayerUnavailable, relay, toWire } from './relayer'

describe('relayer wire format', () => {
  it('sends big integers as decimal strings, bytes as hex and deadlines as numbers', () => {
    expect(
      toWire({
        proof: { a: new Uint8Array([0, 1, 255]), root: 21888242871839275222246405745257275088548364400416034343698204186575808495616n },
        deadline_bucket: 491234n,
        ext_data: { ext_amount: -5000000n, recipient: 'GABC', encrypted_output0: new Uint8Array([1]) },
        words: [1n, 2n],
      }),
    ).toEqual({
      proof: { a: '0001ff', root: '21888242871839275222246405745257275088548364400416034343698204186575808495616' },
      deadline_bucket: 491234,
      ext_data: { ext_amount: '-5000000', recipient: 'GABC', encrypted_output0: '01' },
      words: ['1', '2'],
    })
  })
})

describe('relaying a call', () => {
  const answers: Response[] = []
  const fetchMock = vi.fn(async () => answers.shift() ?? Response.json({ status: 'pending' }))
  const json = (body: unknown, status = 200) => Response.json(body, { status })

  beforeEach(() => {
    answers.length = 0
    fetchMock.mockClear()
    vi.stubGlobal('fetch', fetchMock)
    // Status polls wait for nothing in tests.
    vi.stubGlobal('window', { setTimeout: (f: () => void) => setTimeout(f, 0) })
  })
  afterEach(() => vi.unstubAllGlobals())

  it('posts the call, then polls its status until it lands', async () => {
    answers.push(json({ hash: '0xabc' }), json({ status: 'pending' }), json({ status: 'success' }))
    await expect(relay('stellar', 'transact', { amount: 5n })).resolves.toEqual({ hash: '0xabc' })
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toMatch(/\/relay$/)
    expect(JSON.parse(init.body as string)).toMatchObject({ chain: 'stellar', fn: 'transact', args: { amount: '5' } })
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('names Sepolia "sepolia" on the wire', async () => {
    answers.push(json({ hash: '0xabc' }), json({ status: 'success' }))
    await relay('ethereum', 'bridgeIn', {})
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(JSON.parse(init.body as string).chain).toBe('sepolia')
  })

  it('reports an unreachable, failing or busy relayer as unavailable', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('network down'))
    await expect(relay('stellar', 'transact', {})).rejects.toBeInstanceOf(RelayerUnavailable)
    answers.push(json({ error: 'boom' }, 500))
    await expect(relay('stellar', 'transact', {})).rejects.toThrow(new RelayerUnavailable('boom'))
    answers.push(json({ error: 'slow down' }, 429))
    await expect(relay('stellar', 'transact', {})).rejects.toBeInstanceOf(RelayerUnavailable)
  })

  it('reports a refused call or a failed transaction as an error, not as unavailable', async () => {
    answers.push(json({ error: 'bad proof' }, 400))
    const refused = relay('stellar', 'transact', {})
    await expect(refused).rejects.toThrow('The relayer refused the transaction: bad proof')
    await expect(refused).rejects.not.toBeInstanceOf(RelayerUnavailable)
    answers.push(json({ hash: '0xdef' }), json({ status: 'failed' }))
    await expect(relay('stellar', 'transact', {})).rejects.toThrow('The relayed transaction failed: 0xdef')
  })
})
