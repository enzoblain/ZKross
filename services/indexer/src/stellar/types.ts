// The shapes the two Stellar sources (RPC, data lake) share with the ingester.
import type { Cursor } from '../db.ts'
import type { RawEvent } from '../events.ts'

/** What one read of a source returns: events plus where to resume. */
export type Batch = {
  events: RawEvent[]
  cursor: Cursor
  /** Latest ledger the source knew about when it answered. */
  head: number
}

/** The part of the RPC server the indexer uses, injectable for tests. */
export type RpcClient = {
  getHealth(): Promise<{ oldestLedger: number; latestLedger: number }>
  getEvents(request: unknown): Promise<{
    events: {
      id: string
      ledger: number
      ledgerClosedAt: string
      transactionIndex: number
      txHash: string
      topic: import('@stellar/stellar-sdk').xdr.ScVal[]
      value: import('@stellar/stellar-sdk').xdr.ScVal
    }[]
    cursor: string
    latestLedger: number
  }>
}
