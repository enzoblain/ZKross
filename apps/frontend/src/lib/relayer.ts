// The relayer client (services/bridge/src/relayer.ts): withdrawals, private
// transfers, bridge outs and claims are sent from the relayer's accounts
// instead of the user's wallet. Deposits never go through it.
import { poolAddress, relayerUrl } from './config'
import { bytesToHex } from './hex'
import type { NetworkId } from './networks'

/** The relayer could not be reached or failed: the user may send it themselves. */
export class RelayerUnavailable extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'RelayerUnavailable'
  }
}

/** The relayer's JSON form: big integers as decimal strings, bytes as hex (no
 * 0x, the stellar CLI's form); u64 deadlines stay numbers. */
export function toWire(value: unknown, key = ''): unknown {
  if (typeof value === 'bigint') return key === 'deadline_bucket' ? Number(value) : value.toString()
  if (value instanceof Uint8Array) return bytesToHex(value).slice(2)
  if (Array.isArray(value)) return value.map((v) => toWire(v))
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, toWire(v, k)]))
  }
  return value
}

/** The relayer's `/health` answer. */
export type RelayerHealth = { ok: boolean; fee: string; accounts: { stellar: string | null; sepolia: string | null } }

let health: Promise<RelayerHealth | null> | null = null

/** The relayer's status and public accounts, or null if it does not answer. */
export function relayerHealth(refresh = false): Promise<RelayerHealth | null> {
  if (!health || refresh) {
    health = fetch(`${relayerUrl}/health`)
      .then((r) => (r.ok ? (r.json() as Promise<RelayerHealth>) : null))
      .catch(() => null)
  }
  return health
}

const sleep = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms))

/** How often, and how many times, a relayed transaction's status is polled (3 minutes in all). */
const POLL_MS = 2000
const POLLS = 90

/**
 * Sends one pool call through the relayer and waits until it lands.
 * @throws RelayerUnavailable when the relayer cannot be reached, is overloaded
 *   or failed (5xx, 429), or the transaction is not confirmed in time.
 * @throws Error when the relayer refuses the call or the transaction fails.
 */
export async function relay(network: NetworkId, fn: string, args: Record<string, unknown>): Promise<{ hash: string }> {
  const chain = network === 'stellar' ? 'stellar' : 'sepolia'
  let response: Response
  try {
    response = await fetch(`${relayerUrl}/relay`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chain, pool: poolAddress(network), fn, args: toWire(args) }),
    })
  } catch {
    throw new RelayerUnavailable('The relayer did not respond.')
  }
  const body = (await response.json().catch(() => ({}))) as { hash?: string; error?: string }
  if (response.status >= 500 || response.status === 429) {
    throw new RelayerUnavailable(body.error ?? `The relayer answered ${response.status}.`)
  }
  if (!response.ok || !body.hash) throw new Error(`The relayer refused the transaction: ${body.error ?? response.status}`)
  for (let i = 0; i < POLLS; i++) {
    const s = (await fetch(`${relayerUrl}/status/${body.hash}`).then((r) => r.json()).catch(() => null)) as { status?: string } | null
    if (s?.status === 'success') return { hash: body.hash }
    if (s?.status === 'failed') throw new Error(`The relayed transaction failed: ${body.hash}`)
    await sleep(POLL_MS)
  }
  throw new RelayerUnavailable(`The relayed transaction ${body.hash} is not confirmed yet.`)
}
