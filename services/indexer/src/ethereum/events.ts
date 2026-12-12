// Turns a raw Sepolia pool log into the canonical event of docs/indexer.md
// ("Event kinds"), the same rows the Stellar side produces.
import { decodeEventLog } from 'viem'

import { convert, type CanonEvent, type Kind } from '../events.ts'
import { poolEventsAbi } from './abi.ts'

/** A pool log as the node returns it. */
export type RawLog = {
  blockNumber: number
  /** Index of the transaction in its block. */
  txIndex: number
  logIndex: number
  txHash: string
  /** Hash of the log's block, when the node gives it. */
  blockHash?: string
  topics: string[]
  data: string
}

/** Solidity event → canonical name and, for each canonical field, the event argument it comes from. */
const SPECS: Record<string, { name: string; fields: [key: string, arg: string, kind: Kind][] }> = {
  NewCommitment: {
    name: 'new_commitment',
    fields: [['commitment', 'commitment', 'h32'], ['index', 'index', 'int'], ['encrypted_output', 'encryptedOutput', 'bytes'], ['gvk_ciphertext', 'gvkCiphertext', 'gvkOpt']],
  },
  NewNullifier: {
    name: 'new_nullifier',
    fields: [['nullifier', 'nullifier', 'h32'], ['gvk_ciphertext', 'gvkCiphertext', 'gvkOpt']],
  },
  BridgeOut: {
    name: 'bridge_out',
    fields: [
      ['bridge_message', 'bridgeMessage', 'h32'],
      ['outbox_index', 'outboxIndex', 'int'],
      ['deadline_bucket', 'deadlineBucket', 'dec'],
      ['refund_commitment', 'refundCommitment', 'h32'],
      ['refund_ciphertext', 'refundCiphertext', 'gvkOpt'],
      ['bridge_ciphertext', 'bridgeCiphertext', 'gvkOpt'],
      ['encrypted_refund', 'encryptedRefund', 'bytes'],
      ['encrypted_bridge_message', 'encryptedBridgeMessage', 'bytes'],
    ],
  },
  BridgeIn: { name: 'bridge_in', fields: [['claim_nullifier', 'claimNullifier', 'h32'], ['remote_root', 'remoteRoot', 'h32']] },
  RemoteRootPosted: { name: 'remote_root_posted', fields: [['root', 'root', 'h32']] },
  BridgeFinalized: { name: 'bridge_finalized', fields: [['bridge_message', 'bridgeMessage', 'h32']] },
  BridgeRefunded: {
    name: 'bridge_refunded',
    fields: [['bridge_message', 'bridgeMessage', 'h32'], ['refund_commitment', 'refundCommitment', 'h32'], ['index', 'index', 'int']],
  },
  LiquidityAdded: { name: 'liquidity_added', fields: [['from', 'from', 'str'], ['amount', 'amount', 'dec']] },
  DepositPauseChanged: { name: 'deposit_pause_changed', fields: [['paused', 'paused', 'bool']] },
  DepositPauseRepeated: { name: 'deposit_pause_repeated', fields: [['paused', 'paused', 'bool']] },
  AdminTransferProposed: { name: 'admin_transfer_proposed', fields: [['admin', 'admin', 'str'], ['pending_admin', 'pendingAdmin', 'str']] },
  AdminTransferCancelled: { name: 'admin_transfer_cancelled', fields: [['admin', 'admin', 'str'], ['pending_admin', 'pendingAdmin', 'str']] },
  AdminTransferAccepted: { name: 'admin_transfer_accepted', fields: [['old_admin', 'oldAdmin', 'str'], ['new_admin', 'newAdmin', 'str']] },
  RootPosterUpdated: { name: 'root_poster_updated', fields: [['old_root_poster', 'oldRootPoster', 'str'], ['new_root_poster', 'newRootPoster', 'str']] },
  AttesterUpdated: { name: 'attester_updated', fields: [['old_attester', 'oldAttester', 'str'], ['new_attester', 'newAttester', 'str']] },
}

/** Event id of a log: `block-txIndex-logIndex` (docs/indexer.md, "Tables"). */
export const logId = (l: Pick<RawLog, 'blockNumber' | 'txIndex' | 'logIndex'>) => `${l.blockNumber}-${l.txIndex}-${l.logIndex}`

/** Interprets a log; an unknown kind keeps its topics and data under its first topic as name, `known: false`. */
export function canonicalizeLog(log: RawLog): CanonEvent {
  const raw = JSON.stringify({ topics: log.topics, data: log.data })
  const base = { id: logId(log), ledger: log.blockNumber, txHash: log.txHash, raw }
  try {
    const decoded = decodeEventLog({ abi: poolEventsAbi, topics: log.topics as [`0x${string}`], data: log.data as `0x${string}` })
    const spec = SPECS[decoded.eventName]
    if (spec) {
      const args = decoded.args as unknown as Record<string, unknown>
      const data: Record<string, unknown> = {}
      for (const [key, arg, kind] of spec.fields) data[key] = convert(kind, args[arg])
      if (decoded.eventName === 'NewNullifier' && args.hasGvkCiphertext === false) data.gvk_ciphertext = null
      return { ...base, name: spec.name, known: true, data }
    }
  } catch {
    // Not one of the pool's known events: fall through.
  }
  return { ...base, name: log.topics[0] ?? 'anonymous', known: false, data: { topics: log.topics.slice(1), data: log.data } }
}
