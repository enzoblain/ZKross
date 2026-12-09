// Entry point: `npm run indexer` (from the repository root). Runs the Stellar
// and Sepolia ingesters against the configured database; the HTTP API joins
// in task 1.4. Use `-- --rebuild` to recompute the derived
// tables from the stored events.
import { rpc } from '@stellar/stellar-sdk'

import { loadConfig } from './config.ts'
import { Store } from './db.ts'
import { viemClient } from './ethereum/client.ts'
import { EthereumIngester } from './ethereum/ingest.ts'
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
const ingester = new StellarIngester({
  store,
  rpc: new RpcSource(new rpc.Server(s.rpcUrl), s.pool),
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

const controller = new AbortController()
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => controller.abort())

log(`database ${config.dbPath}`)
await Promise.all([ingester.run(controller.signal, config.pollMs), sepolia.run(controller.signal, config.ethereumPollMs)])
store.close()
log('stopped')
