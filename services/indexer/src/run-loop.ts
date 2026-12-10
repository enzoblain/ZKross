// The loop both ingesters share (docs/indexer.md, "Ingestion" rule 4 and
// "Polling"): run batches back to back until caught up, then poll; when a batch
// fails, report the stall and retry with backoff (1 s doubling to 60 s), so a
// source outage never skips anything.
import { redactUrls } from './http.ts'

const MAX_BACKOFF_MS = 60_000

export type LoopStatus = {
  next: number
  stalled: boolean
  lastError: string | null
  /** When a step last finished without error (ms since 1970), or null (`/health`). */
  lastRunAt: number | null
}

export type LoopOptions = {
  /** Reads and stores one batch; true when the cursor moved (more may be waiting). */
  step: () => Promise<boolean>
  status: LoopStatus
  /** Chain name and the unit of its cursor, for the log. */
  label: string
  unit: 'ledger' | 'block'
  signal: AbortSignal
  pollMs: number
  /** Runs after each catch-up (a step that found nothing new), before the poll pause; it must not throw. */
  afterCatchUp?: () => Promise<void>
  log?: (message: string) => void
  sleep?: (ms: number) => Promise<void>
}

/** Runs until `signal` aborts. */
export async function runLoop(o: LoopOptions) {
  // The default sleep ends as soon as the signal aborts, so Ctrl+C is not held up by a backoff.
  const sleep =
    o.sleep ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        if (o.signal.aborted) return resolve()
        const timer = setTimeout(done, ms)
        function done() {
          clearTimeout(timer)
          o.signal.removeEventListener('abort', done)
          resolve()
        }
        o.signal.addEventListener('abort', done)
      }))
  let failures = 0
  while (!o.signal.aborted) {
    try {
      const moved = await o.step()
      failures = 0
      o.status.stalled = false
      o.status.lastError = null
      o.status.lastRunAt = Date.now()
      if (!moved) {
        await o.afterCatchUp?.()
        await sleep(o.pollMs)
      }
    } catch (error) {
      failures++
      o.status.stalled = true
      o.status.lastError = redactUrls(error instanceof Error ? error.message : String(error))
      const delay = Math.min(MAX_BACKOFF_MS, 1_000 * 2 ** (failures - 1))
      o.log?.(`${o.label}: stalled at ${o.unit} ${o.status.next}: ${o.status.lastError}; retrying in ${delay / 1000} s`)
      await sleep(delay)
    }
  }
}
