// Configuration: environment variables only (no secret is needed) and the
// repository's deployments.json, as services/bridge does.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
export const SERVICE_DIR = path.resolve(HERE, '..')
export const REPO = path.resolve(SERVICE_DIR, '../..')

/** The default data-lake folder: SDF's Galexie export of the current testnet. */
export const DEFAULT_ARCHIVE_URL =
  'https://aws-public-blockchain.s3.us-east-2.amazonaws.com/v1.1/stellar/ledgers/testnet/2025-12-18/'

export type StellarSettings = {
  passphrase: string
  rpcUrl: string
  horizonUrl: string
  pool: string
  deployLedger: number
  archiveUrl: string
  usdc: { code: string; issuer: string }
}

/** The default Sepolia RPC: Tenderly keeps logs from the deploy block (publicnode prunes them). */
export const DEFAULT_SEPOLIA_RPC = 'https://sepolia.gateway.tenderly.co'

export type EthereumSettings = {
  rpcUrl: string
  chainId: number
  pool: string
  deployBlock: number
  usdc: string
  /** Blocks per `eth_getLogs` request. */
  logChunk: number
}

/** The HTTP API's settings (docs/indexer.md, "Where it runs"). */
export type ApiSettings = {
  host: string
  port: number
  /** Origins allowed by CORS. */
  origins: string[]
  /** Requests per minute per IP. */
  ratePerMinute: number
  /** Behind a proxy or tunnel: rate-limit by the last `X-Forwarded-For` address, the one the proxy appended. */
  trustProxy: boolean
}

export type Config = {
  dbPath: string
  api: ApiSettings
  stellar: StellarSettings
  ethereum: EthereumSettings
  /** Ledgers kept as a safety margin inside the RPC window before the data lake takes over. */
  rpcMargin: number
  /** Poll interval once caught up, in ms (a ledger closes about every 5 s). */
  pollMs: number
  /** Poll interval for Sepolia once caught up, in ms (one block every 12 s). */
  ethereumPollMs: number
}

/** Reads the settings; `env` is injectable for tests. An empty variable counts as unset (a copied `.env.example`). */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const deployments = JSON.parse(fs.readFileSync(path.join(REPO, 'deployments.json'), 'utf8'))
  const net = deployments.stellarTestnet
  const sepolia = deployments.sepolia
  const archive = env.ZKROSS_STELLAR_ARCHIVE_URL?.trim() || DEFAULT_ARCHIVE_URL
  const port = Number(env.ZKROSS_INDEXER_PORT?.trim() || 8790)
  const rate = Number(env.ZKROSS_INDEXER_RATE?.trim() || 120)
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('ZKROSS_INDEXER_PORT must be a port number')
  if (!Number.isInteger(rate) || rate < 1) throw new Error('ZKROSS_INDEXER_RATE must be a positive integer')
  return {
    dbPath: path.resolve(env.ZKROSS_INDEXER_DB?.trim() || path.join(SERVICE_DIR, 'data/indexer.sqlite')),
    api: {
      host: env.ZKROSS_INDEXER_HOST?.trim() || '127.0.0.1',
      port,
      origins: (env.ZKROSS_INDEXER_ORIGINS?.trim() || 'http://127.0.0.1:5173,http://localhost:5173')
        .split(',')
        .map((o) => o.trim())
        .filter(Boolean),
      ratePerMinute: rate,
      trustProxy: env.ZKROSS_INDEXER_TRUST_PROXY?.trim() === '1',
    },
    stellar: {
      passphrase: net.networkPassphrase,
      rpcUrl: net.rpcUrl,
      horizonUrl: 'https://horizon-testnet.stellar.org',
      pool: net.zkross.pool,
      deployLedger: net.zkross.deployLedger,
      archiveUrl: archive.endsWith('/') ? archive : `${archive}/`,
      usdc: { code: 'USDC', issuer: net.usdc.issuer },
    },
    ethereum: {
      rpcUrl: env.SEPOLIA_RPC_URL?.trim() || DEFAULT_SEPOLIA_RPC,
      chainId: sepolia.chainId,
      pool: sepolia.zkross.pool,
      deployBlock: sepolia.zkross.deployBlock,
      usdc: sepolia.usdc.address,
      // Tenderly answers at most 1,400 blocks per request without an access key.
      logChunk: 1_000,
    },
    rpcMargin: 1_000,
    pollMs: 5_000,
    ethereumPollMs: 12_000,
  }
}
