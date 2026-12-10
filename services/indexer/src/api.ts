// The read-only HTTP API (docs/indexer.md, "HTTP API"): JSON over `GET`,
// lists paged by `seq`, trees and Merkle paths rebuilt from the stored events,
// and each chain's status. CORS is limited to the site's origins and requests
// are rate-limited per IP, as for the relayer. There is no per-user route:
// every client reads the same public lists and trial-decrypts locally.
import http from 'node:http'

import type { Chain } from './db.ts'
import { redactUrls } from './http.ts'
import type { Queries } from './queries.ts'
import type { ChainTrees } from './trees/chain-trees.ts'
import { toHex, type MerkleTree } from './trees/merkle.ts'
import type { RemoteRootCheck, RootCheck } from './verify.ts'

/** What the ingesters know that the database does not. */
export type ChainLive = {
  /** Latest ledger or block the sources reported. */
  head: number
  source: 'data-lake' | 'rpc' | null
  stalled: boolean
  lastError: string | null
  /** When the ingester last finished a step without error (ms), or null. */
  lastRunAt: number | null
  /** Last root check, or null before the first one. */
  check: RootCheck | null
  /** Why the last root check could not run, or null. */
  checkError: string | null
}

export type ApiOptions = {
  queries: Queries
  trees: Record<Chain, ChainTrees>
  live: Record<Chain, () => ChainLive>
  /** Origins allowed by CORS. */
  origins: string[]
  /** Requests per minute per IP. */
  ratePerMinute: number
  /** Read the client IP from the last `X-Forwarded-For` address, the one the proxy or tunnel added. */
  trustProxy: boolean
  /** The remote roots posted on each chain, compared with the paired outbox (threat model F-8). */
  remoteRoots?: Record<Chain, () => RemoteRootCheck>
  /** Clients the rate limit tracks at once (default 10,000); past it the oldest is forgotten. */
  maxClients?: number
  now?: () => number
}

const CHAINS: Chain[] = ['stellar', 'ethereum']
const DEFAULT_LIMIT = 500
const MAX_LIMIT = 1_000
/** `/health` fails when an ingester has not finished a step for this long. */
const HEALTH_MS = 2 * 60_000
/** Rate-limit window (ms). */
const WINDOW_MS = 60_000

/**
 * The rate-limit key of a client address: IPv4 as is, IPv6 by its /64 (one
 * host usually owns a whole /64, so per-address keys would be free to rotate).
 */
export function clientKey(ip: string): string {
  const address = ip.replace(/%.*$/, '')
  if (!address.includes(':')) return address
  const mapped = address.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i)
  if (mapped) return mapped[1]!
  const [head = '', tail] = address.toLowerCase().split('::')
  const left = head ? head.split(':') : []
  const right = tail ? tail.split(':') : []
  const groups = tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right]
  return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '')).join(':')}::/64`
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

/** A non-negative integer query parameter, or `fallback` when absent. */
function intParam(url: URL, name: string, fallback: number | undefined, max = Number.MAX_SAFE_INTEGER): number | undefined {
  const raw = url.searchParams.get(name)
  if (raw === null || raw === '') return fallback
  if (!/^\d+$/.test(raw) || Number(raw) > max) throw new HttpError(400, `${name} must be an integer from 0 to ${max}`)
  return Number(raw)
}

/** Builds the request handler; `startApi` serves it. */
export function createApi(o: ApiOptions): http.RequestListener {
  const now = o.now ?? Date.now
  const hits = new Map<string, { count: number; since: number }>()
  // Expired windows are dropped on a timer, never by scanning the map during a request.
  setInterval(() => {
    const t = now()
    for (const [k, h] of hits) if (t - h.since > WINDOW_MS) hits.delete(k)
  }, WINDOW_MS).unref()

  function limited(ip: string): boolean {
    const key = clientKey(ip)
    const t = now()
    const h = hits.get(key)
    if (h && t - h.since <= WINDOW_MS) {
      h.count++
      return h.count > o.ratePerMinute
    }
    // A new window moves the client to the end, so the first entry is always the oldest.
    hits.delete(key)
    if (hits.size >= (o.maxClients ?? 10_000)) hits.delete(hits.keys().next().value!)
    hits.set(key, { count: 1, since: t })
    return false
  }

  function indexedTo(chain: Chain) {
    const cursor = o.queries.cursor(chain)
    if (!cursor) throw new HttpError(503, `${chain} is not indexed yet`)
    return { ledger: cursor.next - 1, time: cursor.updatedAt }
  }

  function chainStatus(chain: Chain) {
    const cursor = o.queries.cursor(chain)
    const live = o.live[chain]()
    const counts = o.queries.counts(chain)
    const at = cursor ? cursor.next - 1 : null
    return {
      indexedTo: cursor ? { ledger: at, time: cursor.updatedAt } : null,
      head: live.head,
      lag: at === null ? null : Math.max(0, live.head - at),
      verified: cursor?.verified ?? null,
      verifiedAt: cursor?.verifiedAt ?? null,
      check: live.check,
      checkError: live.checkError && redactUrls(live.checkError),
      reorgs: o.queries.reorgs(chain),
      notes: counts.notes,
      bridgeOuts: counts.bridgeOuts,
      events: counts.events,
      source: live.source,
      stalled: live.stalled,
      lastError: live.lastError && redactUrls(live.lastError),
      remoteRoots: o.remoteRoots?.[chain]() ?? null,
    }
  }

  function tree(chain: Chain, which: 'notes' | 'outbox'): MerkleTree {
    const trees = o.trees[chain].sync()
    return which === 'notes' ? trees.notes : trees.outbox
  }

  function prefix(url: URL, t: MerkleTree): number {
    const count = intParam(url, 'count', t.size)!
    if (count > t.size) throw new HttpError(404, `only ${t.size} leaves are indexed`)
    return count
  }

  function route(url: URL): unknown {
    const path = url.pathname
    if (path === '/health') {
      const stale = CHAINS.filter((c) => {
        const ran = o.live[c]().lastRunAt
        return ran === null || now() - ran > HEALTH_MS
      })
      if (stale.length > 0) throw new HttpError(503, `no ingestion step finished in the last 2 minutes: ${stale.join(', ')}`)
      return { ok: true }
    }
    if (path === '/v1/status') return Object.fromEntries(CHAINS.map((c) => [c, chainStatus(c)]))

    const m = path.match(/^\/v1\/(stellar|ethereum)\/(.+)$/)
    if (!m) throw new HttpError(404, 'not found')
    const chain = m[1] as Chain
    const rest = m[2]!
    const at = indexedTo(chain)
    const list = <T>(fn: (chain: Chain, after: number, limit: number) => { items: T[]; next: number | null }) => {
      const limit = intParam(url, 'limit', DEFAULT_LIMIT, MAX_LIMIT)!
      if (limit === 0) throw new HttpError(400, `limit must be an integer from 1 to ${MAX_LIMIT}`)
      return { ...fn.call(o.queries, chain, intParam(url, 'after', 0)!, limit), indexedTo: at }
    }
    switch (rest) {
      case 'events':
        return list(o.queries.events)
      case 'transactions':
        return list(o.queries.transactions)
      case 'notes':
        return list(o.queries.notes)
      case 'bridge-outs':
        return list(o.queries.bridgeOuts)
      case 'liquidity':
        return { ...o.queries.liquidity(chain), indexedTo: at }
    }
    const t = rest.match(/^trees\/(notes|outbox)(?:\/paths\/([^/]+))?$/)
    if (!t) throw new HttpError(404, 'not found')
    const merkle = tree(chain, t[1] as 'notes' | 'outbox')
    const count = prefix(url, merkle)
    if (t[2] === undefined) return { count, root: toHex(merkle.root(count)), leaves: merkle.leaves(count).map(toHex), indexedTo: at }
    if (!/^\d+$/.test(t[2])) throw new HttpError(400, 'the leaf index must be an integer')
    const index = Number(t[2])
    if (index >= count) throw new HttpError(404, `no leaf ${index} among the first ${count}`)
    return {
      index,
      leaf: toHex(merkle.leaf(index)),
      root: toHex(merkle.root(count)),
      count,
      siblings: merkle.path(index, count).map(toHex),
      indexedTo: at,
    }
  }

  return (req, res) => {
    const origin = req.headers.origin
    const send = (status: number, body: unknown) => {
      const headers: Record<string, string> = { 'content-type': 'application/json', 'cache-control': 'no-store', vary: 'Origin' }
      if (origin && o.origins.includes(origin)) headers['access-control-allow-origin'] = origin
      res.writeHead(status, headers)
      res.end(JSON.stringify(body))
    }
    // Browsers send Origin; only the site's origins may read. Scripts send none.
    if (origin && !o.origins.includes(origin)) return send(403, { error: 'origin not allowed' })
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'access-control-allow-origin': origin ?? '',
        'access-control-allow-methods': 'GET',
        'access-control-max-age': '600',
        vary: 'Origin',
      })
      return res.end()
    }
    if (req.method !== 'GET') return send(405, { error: 'only GET is served' })
    // The proxy appends the address it saw: the last entry. Earlier ones come from the client and are not trusted.
    const forwarded = o.trustProxy ? (String(req.headers['x-forwarded-for'] ?? '').split(',').at(-1) ?? '').trim() : ''
    if (limited(forwarded || req.socket.remoteAddress || '?')) return send(429, { error: 'too many requests' })
    try {
      send(200, route(new URL(req.url ?? '/', 'http://indexer')))
    } catch (error) {
      if (error instanceof HttpError) return send(error.status, { error: error.message })
      console.error(`[indexer] API error on ${req.url}: ${error instanceof Error ? error.message : String(error)}`)
      send(500, { error: 'internal error' })
    }
  }
}

/** Serves the API on `host:port`; resolves once it listens. */
export function startApi(o: ApiOptions & { host: string; port: number }): Promise<http.Server> {
  const server = http.createServer(createApi(o))
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(o.port, o.host, () => resolve(server))
  })
}
