// The Sepolia ingester (docs/indexer.md, "Ingestion" and "Sepolia"): reads the
// pool's logs in block order from the deploy block to the head, writes each
// batch with its cursor in one transaction, and undoes reorgs above the
// `finalized` block. It never skips: when the node cannot serve the next
// blocks it retries with backoff.
import type { Anchor, Store, TxRow } from '../db.ts'
import { runLoop, type LoopStatus } from '../run-loop.ts'
import type { EthClient } from './client.ts'
import { canonicalizeLog } from './events.ts'

export type EthIngesterStatus = LoopStatus & {
  /** Latest block the node reported. */
  head: number
  finalized: number
}

export type EthIngesterOptions = {
  store: Store
  client: EthClient
  deployBlock: number
  /** Blocks per `eth_getLogs` request. */
  chunk: number
  log?: (message: string) => void
  sleep?: (ms: number) => Promise<void>
}

const CHAIN = 'ethereum'

export class EthereumIngester {
  readonly status: EthIngesterStatus = { next: 0, head: 0, finalized: 0, stalled: false, lastError: null, lastRunAt: null }
  private readonly unknownLogged = new Set<string>()

  constructor(private readonly o: EthIngesterOptions) {}

  /**
   * Checks for a reorg, then reads and stores one batch.
   * @returns true if the cursor moved (more may be waiting), false when caught up
   * @throws when the node cannot serve the next blocks; nothing is written then
   */
  async step(): Promise<boolean> {
    const { store, client } = this.o
    const finalized = await client.finalized()
    this.status.finalized = finalized
    const rolledBack = await this.undoReorg(finalized)

    const cursor = store.cursor(CHAIN, this.o.deployBlock)
    this.status.next = cursor.next
    const head = await client.head()
    this.status.head = head
    if (cursor.next > head) return rolledBack

    const from = cursor.next
    const to = Math.min(head, from + this.o.chunk - 1)
    // Above `finalized` the batch's last block is recorded, so a later reorg is noticed; its hash is read
    // before and after the logs so that both belong to one chain.
    const anchored = to > finalized
    const before = anchored ? await client.blockHash(to) : null
    if (anchored && before === null) throw new Error(`block ${to} not found yet`)
    const logs = await client.logs(from, to)
    if (anchored && (await client.blockHash(to)) !== before) throw new Error(`block ${to} changed while it was read (reorg)`)

    // Each request may reach another node behind a gateway: the logs of the anchored block must carry its hash.
    if (anchored && logs.some((l) => l.blockNumber === to && l.blockHash !== undefined && l.blockHash !== before)) {
      throw new Error(`logs of block ${to} come from another chain than its hash (reorg)`)
    }
    const events = logs.map(canonicalizeLog)
    for (const e of events) {
      if (!e.known && !this.unknownLogged.has(e.name)) {
        this.unknownLogged.add(e.name)
        this.o.log?.(`ethereum: unknown event kind "${e.name}" stored with its raw payload (first seen in block ${e.ledger})`)
      }
    }
    const txs = await this.transactionRows(logs)
    const anchor: Anchor | undefined = anchored ? { number: to, hash: before! } : undefined
    const added = store.applyBatch(CHAIN, events, txs, { next: to + 1, rpcCursor: null }, anchor)
    this.status.next = to + 1
    if (added > 0) this.o.log?.(`ethereum: ${added} events up to block ${to}`)
    return to < head
  }

  /**
   * Compares the recorded block hashes with the chain's, highest first. At the
   * first hash that still matches, everything below it is unchanged; the
   * blocks above it are rolled back. With no match, the rollback goes back to
   * just after `finalized`, which cannot reorg.
   * @returns true if something was rolled back
   */
  private async undoReorg(finalized: number): Promise<boolean> {
    const { store, client } = this.o
    store.pruneAnchors(CHAIN, finalized)
    const anchors = store.anchors(CHAIN)
    let match = -1
    for (const [i, a] of anchors.entries()) {
      const hash = await client.blockHash(a.number)
      // A node that cannot serve the block yet (a lagging gateway) is not a reorg: retry the poll.
      if (hash === null) throw new Error(`block ${a.number} not available from the node yet`)
      if (hash === a.hash) {
        match = i
        break
      }
    }
    if (anchors.length === 0 || match === 0) return false
    const from = Math.max(match === -1 ? finalized + 1 : anchors[match]!.number + 1, this.o.deployBlock)
    if (from >= store.cursor(CHAIN, this.o.deployBlock).next) return false
    const deleted = store.rollback(CHAIN, from)
    this.o.log?.(`ethereum: reorg, rolled back to block ${from} (${deleted} events removed)`)
    return true
  }

  /** Details of each new transaction, fetched once and stored with the batch. */
  private async transactionRows(logs: { txHash: string; blockNumber: number; txIndex: number }[]) {
    const known = this.storedHashes(logs.map((l) => l.txHash))
    const fresh = new Map<string, (typeof logs)[number]>()
    for (const l of logs) if (!known.has(l.txHash) && !fresh.has(l.txHash)) fresh.set(l.txHash, l)
    const times = new Map<number, Promise<number>>()
    const rows: TxRow[] = []
    const queue = [...fresh.values()]
    const worker = async () => {
      for (let l = queue.shift(); l; l = queue.shift()) {
        if (!times.has(l.blockNumber)) times.set(l.blockNumber, this.o.client.blockTime(l.blockNumber))
        const time = await times.get(l.blockNumber)!
        const details = await this.o.client.txDetails(l.txHash)
        rows.push({ hash: l.txHash, ledger: l.blockNumber, position: l.txIndex, time, ...details })
      }
    }
    await Promise.all(Array.from({ length: Math.min(3, queue.length) }, worker))
    return rows
  }

  private storedHashes(hashes: string[]): Set<string> {
    const found = new Set<string>()
    const unique = [...new Set(hashes)]
    for (let i = 0; i < unique.length; i += 500) {
      const chunk = unique.slice(i, i + 500)
      const rows = this.o.store.db
        .prepare(`SELECT hash FROM transactions WHERE chain = ? AND hash IN (${chunk.map(() => '?').join(',')})`)
        .all(CHAIN, ...chunk) as { hash: string }[]
      for (const r of rows) found.add(r.hash)
    }
    return found
  }

  /** Runs until `signal` aborts: catch up, run `afterCatchUp` (the root check), then poll; retry failures with backoff (1 s doubling to 60 s). */
  run(signal: AbortSignal, pollMs: number, afterCatchUp?: () => Promise<void>) {
    return runLoop({ step: () => this.step(), status: this.status, label: 'ethereum', unit: 'block', signal, pollMs, afterCatchUp, log: this.o.log, sleep: this.o.sleep })
  }
}
