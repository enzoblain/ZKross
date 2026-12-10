// The indexer client (services/indexer, docs/indexer.md): the pools' history
// read from one persistent store instead of public RPC, which forgets Stellar
// events after about 7 days. Shared by every reader of that history (recovery
// today, the Admin view next). Every function throws `IndexerUnavailable` when
// the indexer cannot be trusted right now (no URL, no answer, an error, not
// verified, or too far behind); callers then read RPC alone, as before.
import { indexerUrl } from './config'
import type { NetworkId } from './networks'
import type { PublishedBridgeOut, PublishedNote } from './pools'
import type { Hex } from './zk/types'

const disabled = () => indexerUrl === 'off' || indexerUrl === ''

/** The indexer does not answer within this long (docs/indexer.md, Fallback). */
export const TIMEOUT_MS = 5000
/** Largest lag still served by the indexer (about an hour), in ledgers or blocks. */
export const MAX_LAG: Record<NetworkId, number> = { stellar: 720, ethereum: 300 }
const PAGE = 1000

/** The indexer cannot be used now: read RPC instead. */
export class IndexerUnavailable extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'IndexerUnavailable'
  }
}

export type IndexedTo = { ledger: number; time: number }
type Page<T> = { items: (T & { seq: number })[]; next: number | null; indexedTo: IndexedTo }

export type ChainStatus = {
  indexedTo: IndexedTo | null
  head: number | null
  lag: number | null
  verified: boolean | null
  stalled: boolean
  lastError: string | null
}

type IndexedNote = { index: number; commitment: Hex; encryptedOutput: Hex }
type IndexedBridgeOut = { bridgeMessage: Hex; outboxIndex: number; deadlineBucket: string; refundCommitment: Hex; encryptedRefund: Hex; encryptedBridgeMessage: Hex }

async function get<T>(path: string): Promise<T> {
  if (disabled()) throw new IndexerUnavailable('no indexer configured')
  let response: Response
  try {
    response = await fetch(`${indexerUrl}${path}`, { signal: AbortSignal.timeout(TIMEOUT_MS) })
  } catch (error) {
    throw new IndexerUnavailable(`the indexer did not answer: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!response.ok) throw new IndexerUnavailable(`the indexer answered HTTP ${response.status}`)
  try {
    return (await response.json()) as T
  } catch {
    throw new IndexerUnavailable('the indexer answered something that is not JSON')
  }
}

/** The state of one chain's index, checked fit to read (verified, not stalled, not far behind). */
export async function indexerStatus(network: NetworkId): Promise<ChainStatus & { indexedTo: IndexedTo }> {
  const status = (await get<Partial<Record<NetworkId, ChainStatus>>>('/v1/status'))[network]
  if (!status?.indexedTo) throw new IndexerUnavailable(`the indexer has not indexed ${network} yet`)
  if (status.verified !== true) throw new IndexerUnavailable(`the indexer has not verified ${network} against the pool`)
  if (status.stalled) throw new IndexerUnavailable(`the indexer is stalled on ${network}: ${status.lastError ?? 'no reason given'}`)
  if (status.lag === null || status.lag > MAX_LAG[network]) throw new IndexerUnavailable(`the indexer is ${status.lag ?? 'too many'} ${network === 'stellar' ? 'ledgers' : 'blocks'} behind on ${network}`)
  return status as ChainStatus & { indexedTo: IndexedTo }
}

/** Every item of a paged list, up to the `indexedTo` the first page reported. */
async function list<T>(path: string): Promise<{ items: (T & { seq: number })[]; indexedTo: IndexedTo }> {
  const items: (T & { seq: number })[] = []
  let after = 0
  let indexedTo: IndexedTo | undefined
  for (;;) {
    const page = await get<Page<T>>(`${path}?after=${after}&limit=${PAGE}`)
    indexedTo ??= page.indexedTo
    items.push(...page.items)
    if (page.next === null || page.items.length === 0) return { items, indexedTo }
    after = page.next
  }
}

/** The lists must be gapless: a hole means the indexer is missing something. */
function contiguous(values: number[], step: number, what: string) {
  values.forEach((v, i) => {
    if (v !== i * step) throw new IndexerUnavailable(`the indexer's ${what} has a gap at ${i * step}`)
  })
}

export type IndexedHistory = {
  notes: PublishedNote[]
  bridgeOuts: PublishedBridgeOut[]
  /** The last ledger (Stellar) or block (Sepolia) the lists cover: read RPC after it. */
  to: number
}

/** A pool's notes and bridge outs as the indexer stores them, in the app's shapes. */
export async function indexedHistory(network: NetworkId): Promise<IndexedHistory> {
  await indexerStatus(network)
  const notes = await list<IndexedNote>(`/v1/${network}/notes`)
  const outs = await list<IndexedBridgeOut>(`/v1/${network}/bridge-outs`)
  const byIndex = <T extends { index: number }>(items: T[]) => [...items].sort((a, b) => a.index - b.index)
  const sortedNotes = byIndex(notes.items)
  contiguous(sortedNotes.map((n) => n.index), 1, 'notes')
  const sortedOuts = [...outs.items].sort((a, b) => a.outboxIndex - b.outboxIndex)
  contiguous(sortedOuts.map((b) => b.outboxIndex), 2, 'bridge outs')
  return {
    notes: sortedNotes.map((n) => ({ index: n.index, commitment: n.commitment, data: n.encryptedOutput })),
    bridgeOuts: sortedOuts.map((b) => ({
      message: b.bridgeMessage,
      deadline: BigInt(b.deadlineBucket),
      refundCommitment: b.refundCommitment,
      refund: b.encryptedRefund,
      data: b.encryptedBridgeMessage,
    })),
    // The two lists are read one after the other: the older bound is safe, the
    // tail read from RPC then covers whatever landed in between.
    to: Math.min(notes.indexedTo.ledger, outs.indexedTo.ledger),
  }
}
