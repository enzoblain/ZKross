import assert from 'node:assert/strict'
import { test } from 'node:test'

import { DEFAULT_ARCHIVE_URL, loadConfig } from './config.ts'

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
