// One interface over both pools, so the transfer flow is written once.
// External data carries the notes encrypted to their owner (docs/spec.md B10,
// note-delivery.ts); the same bytes go into the hash a proof is bound to and
// into the transaction.
import type { Address } from 'viem'

import { stellarConfig } from './config'
import * as eth from './eth'
import { bytesToHex, hex32, hexToBytes } from './hex'
import { type IndexedHistory, indexedHistory, IndexerUnavailable } from './indexer'
import { relay } from './relayer'
import type { NetworkId } from './networks'
import * as stellar from './stellar'
import {
  ethBridgeInProof,
  ethBridgeOutProof,
  ethTransactProof,
  stellarBridgeInProof,
  stellarBridgeOutProof,
  stellarTransactProof,
} from './zk/proof-args'
import type { Hex, Proved } from './zk/types'

export type BridgeStatus = 'none' | 'pending' | 'finalized' | 'refunded'
/** Both pools' `BridgeStatus` values, by number (docs/spec.md B12); Stellar returns no message for 'none'. */
const STATUS: BridgeStatus[] = ['none', 'pending', 'finalized', 'refunded']

type Sent = { hash: string }

/** Who submits a call: the relayer's account, or the user's own wallet. */
export type Via = 'relayer' | 'wallet'

/** Encrypted outputs of a transaction's two new notes (note-delivery.ts). */
export type Payloads = { output0: Hex; output1: Hex }
/** A bridge out's payloads: its change notes, refund note and bridge message. */
export type BridgeOutPayloads = Payloads & { refund: Hex; message: Hex }

/** A note as published, with its encrypted output. */
export type PublishedNote = { index: number; commitment: Hex; data: Hex }
/** A bridge out as published, with its encrypted payloads. */
export type PublishedBridgeOut = { message: Hex; deadline: bigint; refundCommitment: Hex; refund: Hex; data: Hex }

/** Where a pool's history came from: the indexer plus an RPC tail, or RPC alone. */
export type History = {
  notes: PublishedNote[]
  /** In outbox order. */
  bridgeOuts: PublishedBridgeOut[]
  source: 'indexer' | 'rpc'
  /** Why the indexer was not used (source `rpc`), for the page to show. */
  indexerError?: string
  /** Stellar RPC only: it keeps about 7 days, so older history is missing. */
  limited: boolean
}

type Wanted = 'notes' | 'all'
type RpcRead = (from?: number) => Promise<{ notes: PublishedNote[]; bridgeOuts: PublishedBridgeOut[]; limited: boolean }>

/**
 * The indexer's lists up to what it indexed, then the few ledgers or blocks
 * after it from RPC (deduplicated by the lists' keys); RPC alone, from the
 * deploy, if the indexer cannot be used, fails while read, or leaves a hole
 * (the tail start is older than RPC keeps).
 */
export async function readHistory(fromIndexer: () => Promise<IndexedHistory>, fromRpc: RpcRead): Promise<History> {
  let indexed: IndexedHistory
  let tail: Awaited<ReturnType<RpcRead>>
  try {
    indexed = await fromIndexer()
    tail = await fromRpc(indexed.to + 1)
    if (tail.limited) throw new IndexerUnavailable('the indexer is too far behind for RPC to cover the rest')
  } catch (error) {
    if (!(error instanceof IndexerUnavailable)) throw error
    return { ...(await fromRpc()), source: 'rpc', indexerError: error.message }
  }
  const notes = new Map(indexed.notes.map((n) => [n.index, n]))
  for (const n of tail.notes) notes.set(n.index, n)
  const outs = new Map(indexed.bridgeOuts.map((b) => [BigInt(b.message), b]))
  for (const b of tail.bridgeOuts) outs.set(BigInt(b.message), b)
  return {
    notes: [...notes.values()].sort((a, b) => a.index - b.index),
    bridgeOuts: [...outs.values()],
    source: 'indexer',
    limited: false,
  }
}

/**
 * Refuses a history cut to RPC's window: tree leaves are positional, so one
 * missing leaf makes every root and Merkle path built from them wrong.
 * @throws with why the indexer was not used, for the user to retry later.
 */
function complete(history: History): History {
  if (!history.limited) return history
  throw new Error(`The pool's full history is unavailable, so no proof can be built now (${history.indexerError ?? 'RPC keeps about 7 days'}). Retry shortly.`)
}

/** Every note-tree leaf in index order. @throws when the history has a hole. */
export function noteLeavesOf(history: History): Hex[] {
  const notes = [...complete(history).notes].sort((a, b) => a.index - b.index)
  return notes.map((n, i) => {
    if (n.index !== i) throw new Error(`The pool's note history has a gap at ${i}. Retry shortly.`)
    return n.commitment
  })
}

/** Every outbox leaf, pairs (C, 0) (docs/spec.md B6), in index order. @throws when the history is incomplete. */
export const outboxLeavesOf = (history: History): Hex[] =>
  complete(history).bridgeOuts.flatMap((b) => [b.message, hex32(0)])

/** One chain's pool, as the flows use it. */
export type Pool = {
  network: NetworkId
  /** The admin's Global View Key `D`, read from the pool (never from the user). */
  adminViewKey(): Promise<[Hex, Hex]>
  admin(): Promise<string>
  /** Note-tree leaves in index order. */
  noteLeaves(): Promise<Hex[]>
  /** Outbox leaves (pairs (C, 0), docs/spec.md B6) in index order. */
  outboxLeaves(): Promise<Hex[]>
  isKnownRemoteRoot(root: Hex): Promise<boolean>
  isClaimed(claimNullifier: Hex): Promise<boolean>
  isSpent(nullifier: Hex): Promise<boolean>
  bridgeStatus(bridgeMessage: Hex): Promise<BridgeStatus>
  /** `recipient` gets a withdrawal; deposits pass the depositor. */
  transactExtHash(recipient: string, extAmount: bigint, enc: Payloads): Promise<Hex>
  bridgeOutExtHash(enc: BridgeOutPayloads): Promise<Hex>
  bridgeInExtHash(enc: Payloads): Promise<Hex>
  /**
   * Deposits (extAmount > 0) always come from the wallet and, on Ethereum,
   * first approve the pool (`onApprove` gets that hash); `via` applies to the rest.
   */
  transact(account: string, proof: Proved, recipient: string, extAmount: bigint, enc: Payloads, onApprove?: (hash: string) => void, via?: Via): Promise<Sent>
  bridgeOut(account: string, proof: Proved, enc: BridgeOutPayloads, via?: Via): Promise<Sent>
  bridgeIn(account: string, proof: Proved, enc: Payloads, via?: Via): Promise<Sent>
  /** Every note with its encrypted output, for recovery. */
  publishedNotes(): Promise<PublishedNote[]>
  /** Both lists from the indexer when it is fit to read, else from RPC alone. */
  publishedHistory(): Promise<History>
  /** Public USDC of an account, or null without a Stellar trustline. */
  usdcBalance(account: string): Promise<bigint | null>
  poolUsdcBalance(): Promise<bigint>
  liquidityAdded(): Promise<bigint>
  addLiquidity(account: string, amount: bigint, onApprove?: (hash: string) => void): Promise<Sent>
}

const ethExt = (enc: Payloads) => ({ encryptedOutput0: enc.output0, encryptedOutput1: enc.output1 })
const ethBridgeOutExt = (enc: BridgeOutPayloads) => ({ ...ethExt(enc), encryptedRefund: enc.refund, encryptedBridgeMessage: enc.message })
const stellarExt = (enc: Payloads) => ({ encrypted_output0: hexToBytes(enc.output0), encrypted_output1: hexToBytes(enc.output1) })
const stellarBridgeOutExt = (enc: BridgeOutPayloads) => ({
  ...stellarExt(enc),
  encrypted_refund: hexToBytes(enc.refund),
  encrypted_bridge_message: hexToBytes(enc.message),
})

const ethTransactExt = (recipient: string, extAmount: bigint, enc: Payloads) => ({
  recipient: recipient as Address,
  extAmount,
  ...ethExt(enc),
})

const ethereumHistory = (wanted: Wanted = 'all') =>
  readHistory(
    () => indexedHistory('ethereum', wanted),
    async (from) => {
      const fromBlock = from === undefined ? undefined : BigInt(from)
      const [notes, bridgeOuts] = await Promise.all([eth.publishedNotes(fromBlock), wanted === 'all' ? eth.publishedBridgeOuts(fromBlock) : []])
      return { notes, bridgeOuts, limited: false }
    },
  )

const ethereumPool: Pool = {
  network: 'ethereum',
  async adminViewKey() {
    const d = await eth.readPool<{ x: bigint; y: bigint }>('getAdminViewKey')
    return [hex32(d.x), hex32(d.y)]
  },
  admin: () => eth.readPool<string>('getAdmin'),
  noteLeaves: async () => noteLeavesOf(await ethereumHistory('notes')),
  outboxLeaves: async () => outboxLeavesOf(await ethereumHistory()),
  isKnownRemoteRoot: (root) => eth.readPool<boolean>('isKnownRemoteRoot', [BigInt(root)]),
  isClaimed: (n) => eth.readPool<boolean>('isClaimed', [BigInt(n)]),
  isSpent: (n) => eth.readPool<boolean>('isSpent', [BigInt(n)]),
  async bridgeStatus(c) {
    const m = await eth.readPool<{ status: number }>('getPendingMessage', [BigInt(c)])
    return STATUS[Number(m.status)] ?? 'none'
  },
  transactExtHash: (recipient, extAmount, enc) => eth.readPool<Hex>('hashExtData', [ethTransactExt(recipient, extAmount, enc)]),
  bridgeOutExtHash: (enc) => eth.readPool<Hex>('hashBridgeOutExtData', [ethBridgeOutExt(enc)]),
  bridgeInExtHash: (enc) => eth.readPool<Hex>('hashBridgeInExtData', [ethExt(enc)]),
  async transact(account, proof, recipient, extAmount, enc, onApprove, via = 'wallet') {
    const args = [ethTransactProof(proof), ethTransactExt(recipient, extAmount, enc)] as const
    if (extAmount <= 0n && via === 'relayer') return relay('ethereum', 'transact', { proof: args[0], extData: args[1] })
    if (extAmount > 0n) {
      const approved = await eth.ensureAllowance(account as Address, extAmount)
      if (approved) onApprove?.(approved)
    }
    return eth.sendPool(account as Address, 'transact', args)
  },
  bridgeOut: (account, proof, enc, via = 'wallet') =>
    via === 'relayer'
      ? relay('ethereum', 'bridgeOut', { proof: ethBridgeOutProof(proof), extData: ethBridgeOutExt(enc) })
      : eth.sendPool(account as Address, 'bridgeOut', [ethBridgeOutProof(proof), ethBridgeOutExt(enc)]),
  bridgeIn: (account, proof, enc, via = 'wallet') =>
    via === 'relayer'
      ? relay('ethereum', 'bridgeIn', { proof: ethBridgeInProof(proof), extData: ethExt(enc) })
      : eth.sendPool(account as Address, 'bridgeIn', [ethBridgeInProof(proof), ethExt(enc)]),
  publishedNotes: async () => (await ethereumHistory('notes')).notes,
  publishedHistory: () => ethereumHistory(),
  usdcBalance: (account) => eth.usdcBalance(account as Address),
  poolUsdcBalance: eth.poolUsdcBalance,
  liquidityAdded: eth.liquidityAdded,
  async addLiquidity(account, amount, onApprove) {
    const approved = await eth.ensureAllowance(account as Address, amount)
    if (approved) onApprove?.(approved)
    return eth.sendPool(account as Address, 'addLiquidity', [amount])
  },
}

const stellarTransactExt = (recipient: string, extAmount: bigint, enc: Payloads) => ({
  recipient,
  ext_amount: extAmount,
  ...stellarExt(enc),
})

const stellarHash = async (method: string, ext: object) =>
  bytesToHex(await stellar.viewPool<Uint8Array>(method, { ext_data: ext }))

const stellarHistory = (wanted: Wanted = 'all') =>
  readHistory(
    () => indexedHistory('stellar', wanted),
    async (from) => {
      let limited = false
      const events = await stellar.poolEvents(from, () => (limited = true))
      return { notes: stellar.publishedNotes(events), bridgeOuts: wanted === 'all' ? stellar.publishedBridgeOuts(events) : [], limited }
    },
  )

const stellarPool: Pool = {
  network: 'stellar',
  async adminViewKey() {
    const d = await stellar.viewPool<{ x: bigint; y: bigint }>('get_admin_view_key')
    return [hex32(d.x), hex32(d.y)]
  },
  admin: () => stellar.viewPool<string>('get_admin'),
  noteLeaves: async () => noteLeavesOf(await stellarHistory('notes')),
  outboxLeaves: async () => outboxLeavesOf(await stellarHistory()),
  isKnownRemoteRoot: (root) => stellar.viewPool<boolean>('is_known_remote_root', { root: BigInt(root) }),
  isClaimed: (n) => stellar.viewPool<boolean>('is_claimed', { claim_nullifier: BigInt(n) }),
  isSpent: (n) => stellar.viewPool<boolean>('is_spent', { n: BigInt(n) }),
  async bridgeStatus(c) {
    const m = await stellar.viewPool<{ status: number } | undefined>('get_pending_message', { bridge_message: BigInt(c) })
    return m ? (STATUS[Number(m.status)] ?? 'none') : 'none'
  },
  // SPP's deposits name the pool as recipient; withdrawals name the payee.
  transactExtHash: (recipient, extAmount, enc) =>
    stellarHash('hash_ext_data', stellarTransactExt(extAmount > 0n ? stellarConfig.pool : recipient, extAmount, enc)),
  bridgeOutExtHash: (enc) => stellarHash('hash_bridge_out_ext_data', stellarBridgeOutExt(enc)),
  bridgeInExtHash: (enc) => stellarHash('hash_bridge_in_ext_data', stellarExt(enc)),
  transact: (account, proof, recipient, extAmount, enc, _onApprove, via = 'wallet') => {
    const args = {
      proof: stellarTransactProof(proof),
      ext_data: stellarTransactExt(extAmount > 0n ? stellarConfig.pool : recipient, extAmount, enc),
    }
    return extAmount <= 0n && via === 'relayer'
      ? relay('stellar', 'transact', args)
      : stellar.sendPool(account, 'transact', { ...args, sender: account })
  },
  bridgeOut: (account, proof, enc, via = 'wallet') => {
    const args = { proof: stellarBridgeOutProof(proof), ext_data: stellarBridgeOutExt(enc) }
    return via === 'relayer' ? relay('stellar', 'bridge_out', args) : stellar.sendPool(account, 'bridge_out', { ...args, sender: account })
  },
  bridgeIn: (account, proof, enc, via = 'wallet') => {
    const args = { proof: stellarBridgeInProof(proof), ext_data: stellarExt(enc) }
    return via === 'relayer' ? relay('stellar', 'bridge_in', args) : stellar.sendPool(account, 'bridge_in', { ...args, sender: account })
  },
  publishedNotes: async () => (await stellarHistory('notes')).notes,
  publishedHistory: () => stellarHistory(),
  usdcBalance: stellar.usdcBalance,
  poolUsdcBalance: stellar.poolUsdcBalance,
  liquidityAdded: async () => stellar.liquidityAdded(await stellar.poolEvents()),
  addLiquidity: (account, amount) => stellar.sendPool(account, 'add_liquidity', { amount }),
}

/** The pool of each chain. */
export const pools: Record<NetworkId, Pool> = { ethereum: ethereumPool, stellar: stellarPool }
