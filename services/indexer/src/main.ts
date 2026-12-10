// Entry point: `npm run indexer` (from the repository root). Runs the Stellar
// and Sepolia ingesters against the configured database, checks the rebuilt
// trees against both pools after each catch-up, and serves the read-only HTTP
// API. Use `-- --rebuild` to recompute the derived tables from the stored
// events.
import { startApi, type ChainLive } from './api.ts'
import { loadConfig } from './config.ts'
import { Store } from './db.ts'
import { viemClient } from './ethereum/client.ts'
import { EthereumIngester } from './ethereum/ingest.ts'
import { ethereumPoolReader } from './ethereum/pool-reader.ts'
import { stellarRpc } from './http.ts'
import { Queries } from './queries.ts'
import { DataLakeSource } from './stellar/datalake-source.ts'
import { txDetails } from './stellar/horizon.ts'
import { StellarIngester } from './stellar/ingest.ts'
import { stellarPoolReader } from './stellar/pool-reader.ts'
import { RpcSource } from './stellar/rpc-source.ts'
import { ChainTrees } from './trees/chain-trees.ts'
import { checkRemoteRoots, RootChecker, type RemoteRootCheck } from './verify.ts'

const log = (message: string) => console.log(`[indexer] ${new Date().toISOString()} ${message}`)

const config = loadConfig()
const store = new Store(config.dbPath)
store.checkIdentity({
  'stellar.passphrase': config.stellar.passphrase,
  'stellar.pool': config.stellar.pool,
  'stellar.deployLedger': String(config.stellar.deployLedger),
  'ethereum.chainId': String(config.ethereum.chainId),
  'ethereum.pool': config.ethereum.pool.toLowerCase(),
  'ethereum.deployBlock': String(config.ethereum.deployBlock),
})

if (process.argv.includes('--rebuild')) {
  store.rebuildDerived()
  log('derived tables rebuilt from events')
  store.close()
  process.exit(0)
}

const s = config.stellar
const stellarServer = stellarRpc(s.rpcUrl)
const ingester = new StellarIngester({
  store,
  rpc: new RpcSource(stellarServer, s.pool),
  lake: new DataLakeSource({ archiveUrl: s.archiveUrl, pool: s.pool, passphrase: s.passphrase }),
  deployLedger: s.deployLedger,
  rpcMargin: config.rpcMargin,
  details: (hash) => txDetails(s.horizonUrl, s.usdc, hash),
  log,
})

const e = config.ethereum
const sepolia = new EthereumIngester({
  store,
  client: viemClient({ rpcUrl: e.rpcUrl, pool: e.pool, usdc: e.usdc }),
  deployBlock: e.deployBlock,
  chunk: e.logChunk,
  log,
})

const trees = { stellar: new ChainTrees(store, 'stellar'), ethereum: new ChainTrees(store, 'ethereum') }
const t0 = Date.now()
trees.stellar.sync()
trees.ethereum.sync()
log(`trees rebuilt in ${Date.now() - t0} ms (stellar ${trees.stellar.notes.size} notes, ethereum ${trees.ethereum.notes.size} notes)`)

const lastIngested = (chain: 'stellar' | 'ethereum', start: number) => () => store.cursor(chain, start).next - 1
const checkers = {
  stellar: new RootChecker({
    store,
    chain: 'stellar',
    trees: trees.stellar,
    reader: stellarPoolReader({ server: stellarServer, pool: s.pool, passphrase: s.passphrase }),
    at: lastIngested('stellar', s.deployLedger),
    log,
  }),
  ethereum: new RootChecker({
    store,
    chain: 'ethereum',
    trees: trees.ethereum,
    reader: ethereumPoolReader({ rpcUrl: e.rpcUrl, pool: e.pool }),
    at: lastIngested('ethereum', e.deployBlock),
    log,
  }),
}

type IngestStatus = { head: number; stalled: boolean; lastError: string | null; lastRunAt: number | null }
// Sepolia has one source, RPC; Stellar reports which one it is reading (null before its first batch).
const live = (status: IngestStatus & { source?: ChainLive['source'] }, checker: RootChecker) => (): ChainLive => ({
  head: status.head,
  source: 'source' in status ? (status.source ?? null) : 'rpc',
  stalled: status.stalled,
  lastError: status.lastError,
  lastRunAt: status.lastRunAt,
  check: checker.last,
  checkError: checker.error,
})
/** The remote-root check of one chain, recomputed only when its posted roots or the paired outbox changed. */
function remoteRoots(chain: 'stellar' | 'ethereum') {
  const paired = chain === 'stellar' ? trees.ethereum : trees.stellar
  // Count and last seq of the posted roots, so a reorg that replaces one is noticed.
  const posted = store.db.prepare('SELECT COUNT(*) AS n, MAX(seq) AS seq FROM remote_roots WHERE chain = ?')
  let last: { key: string; check: RemoteRootCheck } | null = null
  return () => {
    const p = posted.get(chain) as { n: number; seq: number | null }
    const outbox = paired.sync().outbox
    const key = `${p.n}:${p.seq}:${outbox.size}:${outbox.root()}`
    if (last?.key !== key) {
      last = { key, check: checkRemoteRoots(store, chain, paired) }
      if (last.check.unmatched.length > 0) log(`${chain}: remote roots not (yet) in the paired outbox: ${last.check.unmatched.join(', ')}`)
    }
    return last.check
  }
}

const server = await startApi({
  ...config.api,
  queries: new Queries(store),
  trees,
  remoteRoots: { stellar: remoteRoots('stellar'), ethereum: remoteRoots('ethereum') },
  live: { stellar: live(ingester.status, checkers.stellar), ethereum: live(sepolia.status, checkers.ethereum) },
})
log(`API on http://${config.api.host}:${config.api.port}`)

const controller = new AbortController()
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => controller.abort())

log(`database ${config.dbPath}`)
await Promise.all([
  ingester.run(controller.signal, config.pollMs, () => checkers.stellar.run()),
  sepolia.run(controller.signal, config.ethereumPollMs, () => checkers.ethereum.run()),
])
server.close()
store.close()
log('stopped')
