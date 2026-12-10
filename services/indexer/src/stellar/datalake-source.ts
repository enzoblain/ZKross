// Pool events for ledgers older than the RPC window, from SDF's public
// ledger data lake (Galexie layout): one zstd-compressed XDR
// `LedgerCloseMetaBatch` per ledger. Only the pool's events of successful
// transactions are kept.
import { StrKey, xdr } from '@stellar/stellar-sdk'
import { decompress } from 'fzstd'

import type { Cursor } from '../db.ts'
import type { RawEvent } from '../events.ts'
import { fetchWithTimeout } from '../http.ts'
import type { Batch } from './types.ts'

const LEDGERS_PER_PARTITION = 64_000
const MAX_U32 = 0xffff_ffff

/** Path of a ledger's file under the archive folder. */
export function ledgerPath(seq: number): string {
  const hex = (n: number) => (MAX_U32 - n).toString(16).toUpperCase().padStart(8, '0')
  const start = Math.floor(seq / LEDGERS_PER_PARTITION) * LEDGERS_PER_PARTITION
  return `${hex(start)}--${start}-${start + LEDGERS_PER_PARTITION - 1}/${hex(seq)}--${seq}.xdr.zst`
}

/** The id RPC gives an event: `<toid>-<event index>`, both zero-padded. */
export function eventId(ledger: number, txIndex: number, opIndex: number, eventIndex: number): string {
  const toid = (BigInt(ledger) << 32n) | (BigInt(txIndex) << 12n) | BigInt(opIndex)
  return `${toid.toString().padStart(19, '0')}-${eventIndex.toString().padStart(10, '0')}`
}

type Fetch = (url: string) => Promise<{ ok: boolean; status: number; arrayBuffer(): Promise<ArrayBuffer>; json(): Promise<unknown> }>

/** Decodes one ledger file; returns the pool's events (possibly none) and the ledger sequence read. */
export function decodeLedger(compressed: Uint8Array, pool: string): { ledger: number; events: RawEvent[] } {
  const poolId = StrKey.decodeContract(pool)
  const batch = xdr.LedgerCloseMetaBatch.fromXDR(Buffer.from(decompress(compressed)))
  const events: RawEvent[] = []
  let ledger = batch.startSequence
  for (const meta of batch.ledgerCloseMetas) {
    // v0, v1 and v2 differ only in fields the indexer does not read.
    const m = (meta as unknown as Record<string, any>)[meta.type]
    ledger = m.ledgerHeader.header.ledgerSeq
    const time = Number(m.ledgerHeader.header.scpValue.closeTime) * 1000
    ;(m.txProcessing as any[]).forEach((tx, i) => {
      const status = tx.result.result.result.type
      if (status !== 'txSuccess' && status !== 'txFeeBumpInnerSuccess') return
      const txHash = Buffer.from(tx.result.transactionHash.value ?? tx.result.transactionHash).toString('hex')
      const applied = tx.txApplyProcessing
      const perOp: any[][] =
        applied.type === 'v4'
          ? applied.v4.operations.map((op: any) => op.events)
          : applied.type === 'v3'
            ? [applied.v3.sorobanMeta?.events ?? []]
            : []
      perOp.forEach((opEvents, opIndex) =>
        opEvents.forEach((event: any, eventIndex: number) => {
          if (event.type.name !== 'contract') return
          const contract: Uint8Array = event.contractId.value ?? event.contractId
          if (!Buffer.from(contract).equals(poolId)) return
          events.push({
            id: eventId(ledger, i + 1, opIndex, eventIndex),
            ledger,
            txHash,
            txIndex: i + 1,
            time,
            topics: event.body.v0.topics,
            value: event.body.v0.data,
          })
        }),
      )
    })
  }
  return { ledger, events }
}

export class DataLakeSource {
  constructor(
    private readonly options: {
      archiveUrl: string
      pool: string
      passphrase: string
      fetch?: Fetch
      /** Ledgers per batch (one SQLite transaction). */
      batchSize?: number
      /** Files downloaded at once. */
      concurrency?: number
      /** Deadline of one download (ms). */
      timeoutMs?: number
    },
  ) {}

  private get fetch(): Fetch {
    return this.options.fetch ?? ((url) => fetchWithTimeout(url, this.options.timeoutMs))
  }

  /** Refuses an archive of another network (a testnet reset changes the folder). */
  async checkNetwork() {
    const response = await this.fetch(`${this.options.archiveUrl}.config.json`)
    if (!response.ok) throw new Error(`Data lake config unreadable (HTTP ${response.status}): ${this.options.archiveUrl}`)
    const config = (await response.json()) as { networkPassphrase?: string }
    if (config.networkPassphrase !== this.options.passphrase) {
      throw new Error(`The data lake at ${this.options.archiveUrl} is for "${config.networkPassphrase}", not "${this.options.passphrase}"`)
    }
  }

  /**
   * Reads the ledgers from `cursor.next` up to (excluding) `until`, a batch
   * at a time. A missing or unreadable file throws: the ingester retries, it
   * never skips a ledger.
   */
  async read(cursor: Cursor, until: number): Promise<Batch> {
    const size = this.options.batchSize ?? 512
    const concurrency = this.options.concurrency ?? 96
    const end = Math.min(until, cursor.next + size)
    const seqs = Array.from({ length: Math.max(0, end - cursor.next) }, (_, i) => cursor.next + i)
    const decoded = new Array<ReturnType<typeof decodeLedger>>(seqs.length)
    let nextIndex = 0
    let failed = false
    const worker = async () => {
      // After the first failure the other workers stop, so a retry does not overlap them.
      while (nextIndex < seqs.length && !failed) {
        const i = nextIndex++
        try {
          decoded[i] = await this.ledger(seqs[i]!)
        } catch (error) {
          failed = true
          throw error
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, seqs.length) }, worker))
    return { events: decoded.flatMap((d) => d.events), cursor: { next: end, rpcCursor: null }, head: end - 1 }
  }

  private async ledger(seq: number) {
    const response = await this.fetch(`${this.options.archiveUrl}${ledgerPath(seq)}`)
    if (!response.ok) throw new Error(`Data lake has no ledger ${seq} (HTTP ${response.status})`)
    const decoded = decodeLedger(new Uint8Array(await response.arrayBuffer()), this.options.pool)
    if (decoded.ledger !== seq) throw new Error(`Data lake file for ledger ${seq} holds ledger ${decoded.ledger}`)
    return decoded
  }
}
