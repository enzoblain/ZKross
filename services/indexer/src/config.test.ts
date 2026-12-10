import assert from 'node:assert/strict'
import { test } from 'node:test'

import { DEFAULT_ARCHIVE_URL, DEFAULT_SEPOLIA_RPC, loadConfig } from './config.ts'

test('empty variables (a copied .env.example) fall back to the defaults', () => {
  const config = loadConfig({ ZKROSS_INDEXER_DB: '', ZKROSS_STELLAR_ARCHIVE_URL: '  ' })
  assert.equal(config.stellar.archiveUrl, DEFAULT_ARCHIVE_URL)
  assert.match(config.dbPath, /services\/indexer\/data\/indexer\.sqlite$/)
})

test('set variables win', () => {
  const config = loadConfig({ ZKROSS_INDEXER_DB: '/tmp/x.sqlite', ZKROSS_STELLAR_ARCHIVE_URL: 'https://a/b' })
  assert.equal(config.dbPath, '/tmp/x.sqlite')
  assert.equal(config.stellar.archiveUrl, 'https://a/b/')
})

test('Sepolia: Tenderly by default, SEPOLIA_RPC_URL when set, the pool from deployments.json', () => {
  const base = loadConfig({ SEPOLIA_RPC_URL: ' ' })
  assert.equal(base.ethereum.rpcUrl, DEFAULT_SEPOLIA_RPC)
  assert.equal(base.ethereum.chainId, 11155111)
  assert.match(base.ethereum.pool, /^0x[0-9a-fA-F]{40}$/)
  assert.ok(base.ethereum.deployBlock > 0)
  assert.equal(loadConfig({ SEPOLIA_RPC_URL: 'https://rpc.example' }).ethereum.rpcUrl, 'https://rpc.example')
})

test('API: local defaults, then the ZKROSS_INDEXER_* variables', () => {
  const base = loadConfig({}).api
  assert.deepEqual(base, {
    host: '127.0.0.1',
    port: 8790,
    origins: ['http://127.0.0.1:5173', 'http://localhost:5173'],
    ratePerMinute: 120,
    trustProxy: false,
  })
  const set = loadConfig({
    ZKROSS_INDEXER_HOST: '0.0.0.0',
    ZKROSS_INDEXER_PORT: '9000',
    ZKROSS_INDEXER_ORIGINS: 'https://a.example, https://b.example',
    ZKROSS_INDEXER_RATE: '30',
    ZKROSS_INDEXER_TRUST_PROXY: '1',
  }).api
  assert.deepEqual(set, { host: '0.0.0.0', port: 9000, origins: ['https://a.example', 'https://b.example'], ratePerMinute: 30, trustProxy: true })
  assert.throws(() => loadConfig({ ZKROSS_INDEXER_PORT: 'x' }), /PORT/)
  assert.throws(() => loadConfig({ ZKROSS_INDEXER_RATE: '0' }), /RATE/)
})
