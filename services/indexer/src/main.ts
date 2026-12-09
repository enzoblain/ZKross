// Entry point: `npm run indexer` (from the repository root). Runs the Stellar
// ingester against the configured database; the Sepolia ingester and the HTTP
// API join in tasks 1.3 and 1.4. Use `-- --rebuild` to recompute the derived
// tables from the stored events.
import { rpc } from '@stellar/stellar-sdk'

import { loadConfig } from './config.ts'
import { Store } from './db.ts'
import { DataLakeSource } from './stellar/datalake-source.ts'
import { txDetails } from './stellar/horizon.ts'
import { StellarIngester } from './stellar/ingest.ts'
import { RpcSource } from './stellar/rpc-source.ts'

const log = (message: string) => console.log(`[indexer] ${new Date().toISOString()} ${message}`)

const config = loadConfig()
const store = new Store(config.dbPath)
store.checkIdentity({
  'stellar.passphrase': config.stellar.passphrase,
  'stellar.pool': config.stellar.pool,
  'stellar.deployLedger': String(config.stellar.deployLedger),
})

if (process.argv.includes('--rebuild')) {
  store.rebuildDerived()
  log('derived tables rebuilt from events')
  store.close()
  process.exit(0)
}

const s = config.stellar
const ingester = new StellarIngester({
  store,
  rpc: new RpcSource(new rpc.Server(s.rpcUrl), s.pool),
  lake: new DataLakeSource({ archiveUrl: s.archiveUrl, pool: s.pool, passphrase: s.passphrase }),
  deployLedger: s.deployLedger,
  rpcMargin: config.rpcMargin,
  details: (hash) => txDetails(s.horizonUrl, s.usdc, hash),
  log,
})

const controller = new AbortController()
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => controller.abort())

log(`database ${config.dbPath}`)
await ingester.run(controller.signal, config.pollMs)
store.close()
log('stopped')
