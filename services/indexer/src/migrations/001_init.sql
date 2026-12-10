-- Schema version 1 (docs/indexer.md, "Tables"). Only the Stellar ingestion
-- writes today; the other tables are filled by later tasks (1.3, 1.4).
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;

CREATE TABLE cursors (
  chain TEXT PRIMARY KEY,
  next INTEGER NOT NULL,
  rpc_cursor TEXT,
  verified_at INTEGER,
  verified INTEGER,
  updated_at INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE block_hashes (
  chain TEXT NOT NULL,
  number INTEGER NOT NULL,
  hash TEXT NOT NULL,
  PRIMARY KEY (chain, number)
) WITHOUT ROWID;

CREATE TABLE transactions (
  chain TEXT NOT NULL,
  hash TEXT NOT NULL,
  ledger INTEGER NOT NULL,
  position INTEGER NOT NULL,
  time INTEGER NOT NULL,
  sender TEXT NOT NULL,
  usdc TEXT NOT NULL,
  PRIMARY KEY (chain, hash)
) WITHOUT ROWID;

CREATE TABLE events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  chain TEXT NOT NULL,
  id TEXT NOT NULL,
  ledger INTEGER NOT NULL,
  tx_hash TEXT NOT NULL,
  name TEXT NOT NULL,
  data TEXT NOT NULL,
  raw TEXT NOT NULL,
  UNIQUE (chain, id)
);
CREATE INDEX events_chain_ledger ON events (chain, ledger);

CREATE TABLE notes (
  chain TEXT NOT NULL,
  leaf_index INTEGER NOT NULL,
  commitment TEXT NOT NULL,
  encrypted_output TEXT NOT NULL,
  gvk_ciphertext TEXT,
  seq INTEGER NOT NULL,
  PRIMARY KEY (chain, leaf_index)
) WITHOUT ROWID;

CREATE TABLE nullifiers (
  chain TEXT NOT NULL,
  nullifier TEXT NOT NULL,
  gvk_ciphertext TEXT,
  seq INTEGER NOT NULL,
  PRIMARY KEY (chain, nullifier)
) WITHOUT ROWID;

CREATE TABLE bridge_outs (
  chain TEXT NOT NULL,
  bridge_message TEXT NOT NULL,
  outbox_index INTEGER NOT NULL,
  deadline_bucket TEXT NOT NULL,
  refund_commitment TEXT NOT NULL,
  refund_ciphertext TEXT,
  bridge_ciphertext TEXT,
  encrypted_refund TEXT NOT NULL,
  encrypted_bridge_message TEXT NOT NULL,
  seq INTEGER NOT NULL,
  PRIMARY KEY (chain, bridge_message),
  UNIQUE (chain, outbox_index)
) WITHOUT ROWID;

CREATE TABLE bridge_ins (
  chain TEXT NOT NULL,
  claim_nullifier TEXT NOT NULL,
  remote_root TEXT NOT NULL,
  seq INTEGER NOT NULL,
  PRIMARY KEY (chain, claim_nullifier)
) WITHOUT ROWID;

CREATE TABLE settlements (
  chain TEXT NOT NULL,
  bridge_message TEXT NOT NULL,
  status TEXT NOT NULL,
  refund_commitment TEXT,
  refund_index INTEGER,
  seq INTEGER NOT NULL,
  PRIMARY KEY (chain, bridge_message)
) WITHOUT ROWID;

CREATE TABLE remote_roots (
  chain TEXT NOT NULL,
  root TEXT NOT NULL,
  seq INTEGER NOT NULL,
  PRIMARY KEY (chain, root)
) WITHOUT ROWID;

CREATE TABLE liquidity (
  chain TEXT NOT NULL,
  seq INTEGER PRIMARY KEY,
  "from" TEXT NOT NULL,
  amount TEXT NOT NULL
);
