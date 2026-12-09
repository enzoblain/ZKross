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
