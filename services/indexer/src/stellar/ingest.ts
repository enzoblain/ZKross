// The Stellar ingester (docs/indexer.md, "Ingestion" and "Stellar"): reads the
// pool's events in ledger order, from the data lake for ledgers older than the
// RPC window and from RPC after, and writes each batch with its cursor in one
// transaction. It never skips: when no source can serve the next ledger it
// retries with backoff.
import { mapConcurrent } from '../concurrency.ts'
import type { Store, TxRow } from '../db.ts'
import { canonicalize } from '../events.ts'
import { runLoop, type LoopStatus } from '../run-loop.ts'
import type { DataLakeSource } from './datalake-source.ts'
import type { RpcSource } from './rpc-source.ts'

export type StellarIngesterStatus = LoopStatus & {
  /** The source of the latest batch, or null before the first one. */
  source: 'data-lake' | 'rpc' | null
  /** Latest ledger the sources reported. */
  head: number
}

export type StellarIngesterOptions = {
  store: Store
  rpc: RpcSource
  lake: DataLakeSource
  deployLedger: number
  /** Ledgers kept as a safety margin inside the RPC window before the lake takes over. */
  rpcMargin: number
  /** Sender and USDC movements of a transaction (Horizon). */
  details: (hash: string) => Promise<Pick<TxRow, 'sender' | 'usdc'>>
  log?: (message: string) => void
  sleep?: (ms: number) => Promise<void>
}

const CHAIN = 'stellar'

export class StellarIngester {
  readonly status: StellarIngesterStatus = { source: null, next: 0, head: 0, stalled: false, lastError: null, lastRunAt: null }
  private lakeChecked = false
  private readonly unknownLogged = new Set<string>()

  constructor(private readonly o: StellarIngesterOptions) {}

  /**
   * Reads and stores one batch.
   * @returns true if the cursor moved (more may be waiting), false when caught up
   * @throws when a source cannot serve the next ledger; nothing is written then
   */
  async step(): Promise<boolean> {
    const { store, rpc, lake } = this.o
    const cursor = store.cursor(CHAIN, this.o.deployLedger)
    this.status.next = cursor.next
    const window = await rpc.window()
    // Nothing newer than the head yet: caught up, and RPC would reject a start past it.
    if (cursor.next > window.latest) {
      this.status.head = window.latest
      return false
    }
    const lakeUntil = Math.min(window.oldest + this.o.rpcMargin, window.latest + 1)

    let batch
    if (cursor.next < lakeUntil) {
      if (!this.lakeChecked) {
        await lake.checkNetwork()
        this.lakeChecked = true
      }
      this.status.source = 'data-lake'
      batch = await lake.read({ next: cursor.next, rpcCursor: null }, lakeUntil)
    } else {
      this.status.source = 'rpc'
      batch = await rpc.read(cursor)
    }

    const events = batch.events.map(canonicalize)
    for (const e of events) {
      if (!e.known && !this.unknownLogged.has(e.name)) {
        this.unknownLogged.add(e.name)
        this.o.log?.(`stellar: unknown event kind "${e.name}" stored with its raw payload (first seen in ledger ${e.ledger})`)
      }
    }
    const txs = await this.transactionRows(batch.events)
    store.applyBatch(CHAIN, events, txs, batch.cursor)

    this.status.next = batch.cursor.next
    this.status.head = Math.max(batch.head, window.latest)
    const moved = batch.cursor.next !== cursor.next || batch.cursor.rpcCursor !== cursor.rpcCursor
    if (events.length > 0) this.o.log?.(`stellar: ${events.length} events up to ledger ${batch.cursor.next} (${this.status.source})`)
    return moved
  }

  /** Details of each new transaction, fetched once and stored with the batch. */
  private async transactionRows(events: { txHash: string; ledger: number; txIndex: number; time: number }[]): Promise<TxRow[]> {
    const known = this.o.store.knownTxHashes(CHAIN, events.map((e) => e.txHash))
    const fresh = new Map<string, (typeof events)[number]>()
    for (const e of events) if (!known.has(e.txHash) && !fresh.has(e.txHash)) fresh.set(e.txHash, e)
    return mapConcurrent([...fresh.values()], 8, async (e) => ({
      hash: e.txHash,
      ledger: e.ledger,
      position: e.txIndex,
      time: e.time,
      ...(await this.o.details(e.txHash)),
    }))
  }

  /** Runs until `signal` aborts: catch up, run `afterCatchUp` (the root check), then poll; retry failures with backoff (1 s doubling to 60 s). */
  run(signal: AbortSignal, pollMs: number, afterCatchUp?: () => Promise<void>) {
    return runLoop({ step: () => this.step(), status: this.status, label: 'stellar', unit: 'ledger', signal, pollMs, afterCatchUp, log: this.o.log, sleep: this.o.sleep })
  }
}
