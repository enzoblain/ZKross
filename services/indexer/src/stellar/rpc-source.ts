// Pool events from Stellar RPC `getEvents`, for ledgers inside its window
// (about 7 days). One call is one batch, so a restart resumes from the page
// cursor stored with it.
import type { Cursor } from '../db.ts'
import type { Batch, RpcClient } from './types.ts'

const PAGE = 200

export class RpcSource {
  constructor(
    private readonly client: RpcClient,
    private readonly pool: string,
  ) {}

  /** Oldest and latest ledger the RPC can serve right now. */
  async window() {
    const health = await this.client.getHealth()
    return { oldest: health.oldestLedger, latest: health.latestLedger }
  }

  /**
   * Reads one page from `cursor`. The RPC scans a bounded ledger range per
   * call, so a short (even empty) page is not the end: the cursor still
   * advances, and the caller stops only when it no longer does.
   */
  async read(cursor: Cursor): Promise<Batch> {
    const filters = [{ type: 'contract', contractIds: [this.pool] }]
    const response = await this.client.getEvents(
      cursor.rpcCursor
        ? { cursor: cursor.rpcCursor, filters, limit: PAGE }
        : { startLedger: cursor.next, filters, limit: PAGE },
    )
    const events = response.events.map((e) => ({
      id: e.id,
      ledger: e.ledger,
      txHash: e.txHash,
      txIndex: e.transactionIndex,
      time: Date.parse(e.ledgerClosedAt),
      topics: e.topic,
      value: e.value,
    }))
    // A full page can end inside a ledger: stay on that ledger (re-reading it
    // is idempotent) so a later switch to the data lake never skips the rest
    // of it. A short page covers everything up to the ledger its cursor names.
    const last = events.at(-1)
    const scanned = ledgerOfCursor(response.cursor)
    const next =
      events.length >= PAGE && last
        ? last.ledger
        : Math.max(cursor.next, Math.min(scanned + 1, response.latestLedger + 1))
    return { events, cursor: { next, rpcCursor: response.cursor }, head: response.latestLedger }
  }
}

/** The ledger a Stellar RPC paging cursor (`<toid>-<event index>`) points into. */
export function ledgerOfCursor(cursor: string): number {
  return Number(BigInt(cursor.split('-')[0] ?? '0') >> 32n)
}
