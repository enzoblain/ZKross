// A self-bridge (the sender also claims): deposit on the source pool,
// bridge_out, wait for the root poster, bridge_in on the destination pool,
// withdraw to a public address. Formats are docs/spec.md's; the circuit inputs and
// proofs come from zkross-prover in the browser. Every step saves what it
// creates before sending, so `runTransfer` resumes after a reload.
// One note key, derived from the identity wallet chosen once (keys.ts), owns
// the notes on both chains and signs for every transfer, in both directions:
// notes claimed on the destination can later be bridged back from the private
// balance. The destination wallet is never connected: the user only types the
// destination address, and the claim and withdrawal always go through the
// relayer. The source wallet is needed only to deposit what the private
// balance does not cover; the bridge out also goes through the relayer, so
// the user's wallets appear on-chain only for deposits.
import { formatNote, toNoteAmount } from './amounts'
import { chainId, isDeployed, poolAddress, protocol } from './config'
import { type IdentityWallet, type NoteKey, noteKey } from './keys'
import { sealBridge, sealNote, sealOutputs } from './note-delivery'
import { type NetworkId, networkMeta } from './networks'
import { HistoryIncomplete } from './indexer'
import { pools } from './pools'
import { findPublishedNote } from './recovery'
import * as stellar from './stellar'
import * as store from './store'
import type { Note, PendingNote, Transfer } from './store'
import { fieldNeg, prover, randomField } from './zk/prover'
import type { Hex, InNote, OutNote } from './zk/types'

export type FlowStepId = 'keys' | 'deposit' | 'bridgeOut' | 'root' | 'claim' | 'withdraw'

export type ProgressState = 'idle' | 'active' | 'complete' | 'failed'

/** One step of a transfer as the Bridge page shows it. */
export type TransferProgressStep = {
  id: FlowStepId
  label: string
  description: string
  status: ProgressState
}

/** Reports a step's state, with an optional message replacing its description. */
export type FlowUpdate = (step: FlowStepId, status: ProgressState, description?: string) => void

const ORDER: FlowStepId[] = ['keys', 'deposit', 'bridgeOut', 'root', 'claim', 'withdraw']

/** The last step each transfer status has completed. */
const DONE: Record<Transfer['status'], number> = {
  created: -1,
  deposited: 1,
  sent: 2,
  rootPosted: 3,
  claimed: 4,
  withdrawn: 5,
  kept: 5,
  refunded: 2,
}

/** The steps of a transfer from `from` to `to`, marked complete as far as `t` got. */
export function createProgress(from: NetworkId, to: NetworkId, t?: Transfer): TransferProgressStep[] {
  const a = networkMeta[from].shortName
  const b = networkMeta[to].shortName
  const steps: Record<FlowStepId, [string, string]> = {
    keys: ['Unlock your note key', `One signature in your identity wallet derives your private note key, the same on both chains. No transaction.`],
    deposit: ['Deposit into the private pool', `Only what your private balance lacks moves from your ${a} wallet into the pool as a hidden note (skipped if the balance covers it all).`],
    bridgeOut: ['Prove and send bridge out', `A zero-knowledge proof spends your ${a} note and records a bridge message.`],
    root: ['Wait for the root poster', `The ${a} outbox root is copied to ${b}${from === 'ethereum' ? ' once Sepolia has confirmed it (from about a minute to 15, depending on the root poster)' : ' (about a minute)'}.`],
    claim: ['Prove and claim', `A second proof claims the message as a new note in the ${b} pool; the relayer submits it.`],
    withdraw: ['Withdraw to the recipient', `A third proof pays the public ${b} address you entered; the relayer submits it.`],
  }
  if (t?.keepPrivate) steps.withdraw = ['Keep in your private balance', `No withdrawal: the claimed note stays in the ${b} pool, spendable by your note key (for example to bridge back).`]
  const done = t ? DONE[t.status] : -1
  return ORDER.map((id, i) => ({
    id,
    label: steps[id][0],
    description: steps[id][1],
    status: t && t.status !== 'created' && i <= done ? 'complete' : 'idle',
  }))
}

type NewTransfer = {
  from: NetworkId
  to: NetworkId
  /** Bridge-message units (10^-6 USDC). */
  amount: bigint
  /** The identity wallet that derives the note key. */
  identity: IdentityWallet
  /** The source wallet, needed only to deposit or to send the bridge out yourself. */
  sender?: string
  /** Public address on `to`; ignored when `keepPrivate`. */
  recipient: string
  keepPrivate?: boolean
}

/** Records a new transfer in this browser; `runTransfer` then carries it out. */
export function createTransfer(input: NewTransfer): Transfer {
  if (input.amount <= 0n) throw new Error('Enter an amount above zero.')
  const t: Transfer = {
    id: crypto.randomUUID(),
    from: input.from,
    to: input.to,
    createdAt: Date.now(),
    amount: input.amount.toString(),
    recipient: input.keepPrivate ? '' : input.recipient,
    keepPrivate: input.keepPrivate || undefined,
    sender: input.sender ?? '',
    identity: { network: input.identity.network, address: input.identity.address },
    deadlineBucket: '0',
    claimSecret: randomField(),
    recipientPk: '0x',
    refundPk: '0x',
    refundBlinding: randomField(),
    status: 'created',
    txs: {},
  }
  store.putTransfer(t)
  return t
}

const sleep = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms))

/** Fresh audit salts for a proof's two inputs or two outputs. */
export const salts = (): [Hex, Hex] => [randomField(), randomField()]

/** A zero-value input that fills an unused slot of a two-input proof. */
export const dummy = (): InNote => ({ leaf_index: null, sk: randomField(), amount: '0', blinding: randomField() })

/** A stored note as a proof input spent by `key`. */
export const inputNote = (key: NoteKey, n: Note): InNote => ({ leaf_index: n.leafIndex, sk: key.sk, amount: n.amount, blinding: n.blinding })

const sameLeaf = (leaf: Hex | undefined, commitment: Hex) => leaf !== undefined && BigInt(leaf) === BigInt(commitment)

/** Finds pending notes in the pool tree (retrying while RPC catches up) and
 * stores them; watched deposit notes that have landed meanwhile join too.
 * False means the last read covered the whole tree and a note is not in it.
 * @throws {HistoryIncomplete} when that read could not: a deposit must not be
 *   repeated on the strength of a partial history. */
export async function settleNotes(network: NetworkId, pending: PendingNote[], tries = 6) {
  const wanted = pending.filter((n) => BigInt(n.amount) > 0n)
  for (let attempt = 0; attempt < tries; attempt++) {
    let leaves: Hex[]
    try {
      leaves = await pools[network].noteLeaves()
    } catch (error) {
      if (!(error instanceof HistoryIncomplete) || attempt === tries - 1) throw error
      await sleep(4000)
      continue
    }
    addLanded(network, leaves)
    const found = wanted.map((n) => leaves.findIndex((l) => sameLeaf(l, n.commitment)))
    if (found.every((i) => i >= 0)) {
      wanted.forEach((n, k) => store.addNote({ ...n, leafIndex: found[k] }))
      return true
    }
    await sleep(4000)
  }
  return false
}

function addLanded(network: NetworkId, leaves: Hex[]) {
  for (const n of store.watchedNotes(network)) {
    const i = leaves.findIndex((l) => sameLeaf(l, n.commitment))
    if (i >= 0) store.addNote({ ...n, leafIndex: i })
  }
}

/** Adds watched deposit notes that landed after their page closed. */
export async function settleWatched(network: NetworkId) {
  if (store.watchedNotes(network).length) addLanded(network, await pools[network].noteLeaves())
}

/** Resumes a deposit whose note was saved before sending: true once that note
 * is on chain. A sent deposit (`hash` known) is waited for, never repeated.
 * When the outcome is unknown (the page closed while the wallet was sending),
 * the first resume refuses to deposit again and `warn` records that the user
 * was told; the next retry deposits again. The note stays watched, so a late
 * landing still joins the private balance. */
export async function resumeDeposit(network: NetworkId, note: PendingNote | undefined, hash: string | undefined, warned: boolean | undefined, warn: () => void) {
  if (!note) return false
  if (await settleNotes(network, [note])) return true
  if (hash) throw new Error('The deposit landed but its note is not indexed yet; retry shortly.')
  if (warned) return false
  warn()
  throw new Error('Your earlier deposit is not on chain yet. If your wallet sent it, it joins your private balance as soon as it lands. Check your wallet activity, then retry: a retry deposits again.')
}

/** Orders notes by amount, smallest first. */
const byAmount = (x: Note, y: Note) => {
  const a = BigInt(x.amount)
  const b = BigInt(y.amount)
  return a < b ? -1 : a > b ? 1 : 0
}

/** What a deposit records as it goes, so a reload can resume it. */
export type DepositRecorder = {
  /** The new note, saved (and watched) before anything is sent. */
  note: (note: PendingNote) => void
  /** The ERC-20 approval sent first on Ethereum. */
  approve: (hash: string) => void
  /** The deposit transaction. */
  sent: (hash: string) => void
}

/**
 * Deposits `amount` public USDC from the wallet `account` into the pool on
 * `network`, as one new note of `key`, and waits until the note is in the
 * pool tree. `progress` gets messages for the user.
 * @throws when the wallet lacks the USDC, a step fails, or the note is not
 *   indexed in time (a retry then resumes through `resumeDeposit`).
 */
export async function depositNote(network: NetworkId, key: NoteKey, account: string, amount: bigint, record: DepositRecorder, progress: (message: string) => void) {
  const pool = pools[network]
  const balance = await pool.usdcBalance(account)
  if (balance === null || balance < amount) {
    throw new Error(`Your ${networkMeta[network].shortName} wallet needs ${formatNote(network, amount)} public USDC to deposit.`)
  }
  const blinding = randomField()
  const note: PendingNote = { network, pk: key.pk, amount: amount.toString(), blinding, commitment: await prover.commitment(amount, key.pk, blinding) }
  store.watchNote(note)
  record.note(note)
  progress('Building the deposit proof in your browser…')
  const outputs = [
    { pk: key.pk, amount: amount.toString(), blinding },
    { pk: key.pk, amount: '0', blinding: randomField() },
  ] as [OutNote, OutNote]
  const enc = await sealOutputs(key.encPk, outputs)
  const built = await prover.buildTransact({
    levels: protocol.levels,
    leaves: await pool.noteLeaves(),
    d: await pool.adminViewKey(),
    ext_data_hash: await pool.transactExtHash(account, amount, enc),
    public_amount: amount.toString(),
    inputs: [dummy(), dummy()],
    outputs,
    in_salts: salts(),
    out_salts: salts(),
  })
  const proof = await prover.prove(built)
  progress(`Confirm the deposit in ${networkMeta[network].wallet}…`)
  const sent = await pool.transact(account, proof, account, amount, enc, record.approve)
  record.sent(sent.hash)
  if (!(await settleNotes(network, [note]))) throw new Error('The deposit landed but its note is not indexed yet; retry shortly.')
}

/**
 * Checks that a Stellar withdrawal recipient can receive USDC.
 * @throws with what the user must do when the account is missing or has no USDC trustline.
 */
export async function assertStellarRecipient(account: string) {
  if ((await pools.stellar.usdcBalance(account)) !== null) return
  if ((await stellar.accountState(account)) === 'missing') {
    throw new Error('The Stellar recipient account does not exist yet: fund it (Friendbot on testnet) and add a USDC trustline, then retry.')
  }
  throw new Error('The Stellar recipient has no USDC trustline: add one from that account, then retry.')
}

/** Up to two unspent notes worth at least `amount` (fewest and smallest first). */
export function selectNotes(available: Note[], amount: bigint): Note[] | null {
  const sorted = available.slice().sort(byAmount)
  const single = sorted.find((n) => BigInt(n.amount) >= amount)
  if (single) return [single]
  const top = sorted.slice(-2)
  return top.length === 2 && BigInt(top[0].amount) + BigInt(top[1].amount) >= amount ? top : null
}

// Merging notes. A proof spends at most two notes, so a balance spread over
// more notes cannot be spent in one operation. Before a withdrawal or a
// bridge out that needs more than two notes, mergeNotes folds the smallest
// of them, two at a time, into one note through private transactions
// (no public amount, sent by the relayer) until two notes cover the amount.
// Each merge is recorded and its new note watched before sending, so a
// reload never loses it.

/** The notes to fold into one (smallest first) so that two notes then cover
 * `amount`: [] when two already do, null when the balance is short. */
function mergePlan(available: Note[], amount: bigint): Note[] | null {
  if (selectNotes(available, amount)) return []
  const largest = available.slice().sort((x, y) => byAmount(y, x))
  const used: Note[] = []
  let sum = 0n
  for (const n of largest) {
    used.push(n)
    sum += BigInt(n.amount)
    if (sum >= amount) return used.slice(1).reverse()
  }
  return null
}

/** How many merges spending `amount` takes first (0: none), or null when the balance is short. */
export function mergeSteps(available: Note[], amount: bigint): number | null {
  const plan = mergePlan(available, amount)
  return plan === null ? null : Math.max(plan.length - 1, 0)
}

/** Records merges that landed unseen: their inputs are spent, their note joins. */
async function settleMerges(network: NetworkId) {
  for (const m of store.pendingMerges(network)) {
    if (!(await pools[network].isSpent(m.nullifier))) continue
    store.markSpent(network, m.inputs)
    store.removeMerge(network, m.nullifier)
  }
  await settleWatched(network)
}

/** Merges notes of `key` on `network` until two of them cover `amount`. */
export async function mergeNotes(network: NetworkId, key: NoteKey, amount: bigint, update: (message: string) => void) {
  await settleMerges(network)
  const total = mergeSteps(store.notes(network, key.pk), amount)
  if (total === null) {
    throw new Error(`Your private ${networkMeta[network].shortName} balance does not cover ${formatNote(network, amount)} USDC.`)
  }
  for (let step = 1; ; step++) {
    const plan = mergePlan(store.notes(network, key.pk), amount)
    if (!plan?.length) return
    update(`Merging your notes (${Math.min(step, total)} of ${total}), through the relayer…`)
    await merge(network, key, plan[0], plan[1])
  }
}

async function merge(network: NetworkId, key: NoteKey, a: Note, b: Note) {
  const pool = pools[network]
  const value = BigInt(a.amount) + BigInt(b.amount)
  const blinding = randomField()
  const output: PendingNote = { network, pk: key.pk, amount: value.toString(), blinding, commitment: await prover.commitment(value, key.pk, blinding) }
  // No public amount: nothing is paid, so the pool itself is the recipient.
  const recipient = poolAddress(network)!
  const outputs = [
    { pk: key.pk, amount: output.amount, blinding },
    { pk: key.pk, amount: '0', blinding: randomField() },
  ] as [OutNote, OutNote]
  const enc = await sealOutputs(key.encPk, outputs)
  const built = await prover.buildTransact({
    levels: protocol.levels,
    leaves: await pool.noteLeaves(),
    d: await pool.adminViewKey(),
    ext_data_hash: await pool.transactExtHash(recipient, 0n, enc),
    public_amount: '0',
    inputs: [inputNote(key, a), inputNote(key, b)],
    outputs,
    in_salts: salts(),
    out_salts: salts(),
  })
  const inputs = [a.commitment, b.commitment]
  store.watchNote(output)
  store.putMerge({ network, inputs, nullifier: built.nullifiers[0], output })
  const proof = await prover.prove(built)
  await pool.transact('', proof, recipient, 0n, enc, undefined, 'relayer')
  store.markSpent(network, inputs)
  store.removeMerge(network, built.nullifiers[0])
  if (!(await settleNotes(network, [output]))) throw new Error('The merge landed, but its note is not indexed yet. Retry shortly.')
}

const nowHour = () => BigInt(Math.floor(Date.now() / 3_600_000))

/** The user's note key, from the identity wallet; it owns the notes on both chains. */
async function identityFor(t: Transfer): Promise<NoteKey> {
  if (store.isLegacy(t)) throw new Error('This transfer was made by an older version of ZKross and cannot be resumed.')
  const key = await noteKey(t.identity.network, t.identity.address)
  if (t.recipientPk !== '0x' && t.recipientPk !== key.pk) {
    throw new Error('Connect the same identity wallet that started this transfer.')
  }
  return key
}

function save(t: Transfer, patch: Partial<Transfer>) {
  Object.assign(t, patch)
  store.putTransfer(t)
}

/**
 * Whether `t` can be resumed with the connected `wallets`: it is not finished,
 * both pools are deployed, its identity wallet is connected and, when it
 * deposits from a wallet, that wallet too.
 */
export function canResume(t: Transfer, wallets: Partial<Record<NetworkId, { address: string }>>) {
  return (
    !store.isFinished(t) &&
    isDeployed(t.from) &&
    isDeployed(t.to) &&
    wallets[t.identity.network]?.address === t.identity.address &&
    (!t.sender || wallets[t.from]?.address === t.sender)
  )
}

/** Runs (or resumes) a transfer to the end. */
export async function runTransfer(t: Transfer, update: FlowUpdate) {
  const step = async (id: FlowStepId, f: () => Promise<void>) => {
    if (DONE[t.status] >= ORDER.indexOf(id)) return update(id, 'complete')
    update(id, 'active')
    try {
      await f()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      save(t, { error: message })
      update(id, 'failed', message)
      throw error
    }
    update(id, 'complete')
  }

  if (t.status === 'refunded') throw new Error('This transfer was refunded to your source note.')
  const src = pools[t.from]
  const dst = pools[t.to]
  const amount = BigInt(t.amount)
  const relaying = 'Sending through the relayer…'
  const amountFrom = toNoteAmount(t.from, amount)
  const amountTo = toNoteAmount(t.to, amount)
  let derivedKey: NoteKey | undefined
  await step('keys', async () => {
    derivedKey = await identityFor(t)
    if (t.recipientPk === '0x') {
      save(t, { recipientPk: derivedKey.pk, refundPk: derivedKey.pk, error: undefined })
    }
  })
  // A resumed transfer still needs the in-memory spending key even though
  // the key step is already shown as complete.
  const key = derivedKey ?? (await identityFor(t))

  await step('deposit', async () => {
    if (await resumeDeposit(t.from, t.depositNote, t.txs.deposit, t.depositUnseen, () => save(t, { depositUnseen: true }))) {
      return save(t, { status: 'deposited', error: undefined })
    }
    // The private balance pays first; the wallet deposits only what it lacks.
    // Its notes and the deposit's are merged at the bridge out if needed.
    const topUp = amountFrom - store.balanceOf(t.from, key.pk)
    if (topUp <= 0n) return save(t, { status: 'deposited', error: undefined })
    if (!t.sender) {
      throw new Error(`Your private balance lacks ${formatNote(t.from, topUp)} USDC: connect your ${networkMeta[t.from].wallet} wallet to deposit it.`)
    }
    await depositNote(
      t.from,
      key,
      t.sender,
      topUp,
      {
        note: (note) => save(t, { depositNote: note, depositUnseen: undefined }),
        approve: (hash) => save(t, { txs: { ...t.txs, approve: hash } }),
        sent: (hash) => save(t, { txs: { ...t.txs, deposit: hash } }),
      },
      (message) => update('deposit', 'active', message),
    )
    save(t, { status: 'deposited', error: undefined })
  })

  await step('bridgeOut', async () => {
    if (t.bridgeMessage && (await src.bridgeStatus(t.bridgeMessage)) !== 'none') {
      store.markSpent(t.from, t.inputs ?? [])
      if (!(await settleNotes(t.from, t.changeNotes ?? []))) {
        throw new Error('Bridge out landed, but its change note is not indexed yet. Retry shortly.')
      }
      return save(t, { status: 'sent', error: undefined })
    }
    await mergeNotes(t.from, key, amountFrom, (message) => update('bridgeOut', 'active', message))
    const chosen = selectNotes(store.notes(t.from, key.pk), amountFrom)
    if (!chosen) throw new Error('Your private balance no longer covers this amount.')
    const total = chosen.reduce((sum, n) => sum + BigInt(n.amount), 0n)
    const change: PendingNote[] = []
    for (const value of [total - amountFrom, 0n]) {
      const blinding = randomField()
      change.push({ network: t.from, pk: key.pk, amount: value.toString(), blinding, commitment: '0x' })
    }
    const deadline = nowHour() + protocol.deadlineHours
    update('bridgeOut', 'active', 'Building the bridge-out proof in your browser…')
    // The change notes, the refund note and the bridge message, encrypted to the
    // identity, so a lost browser can still claim or be refunded (recovery.ts).
    const enc = {
      ...(await sealOutputs(key.encPk, change)),
      refund: await sealNote(key.encPk, amountFrom, t.refundBlinding),
      message: await sealBridge(key.encPk, amount, t.claimSecret, deadline),
    }
    const built = await prover.buildBridgeOut({
      levels: protocol.levels,
      leaves: await src.noteLeaves(),
      d: await src.adminViewKey(),
      ext_data_hash: await src.bridgeOutExtHash(enc),
      inputs: [inputNote(key, chosen[0]), chosen[1] ? inputNote(key, chosen[1]) : dummy()],
      outputs: [
        { pk: key.pk, amount: change[0].amount, blinding: change[0].blinding },
        { pk: key.pk, amount: '0', blinding: change[1].blinding },
      ],
      in_salts: salts(),
      out_salts: salts(),
      amount: amount.toString(),
      scale: protocol.scale[t.from].toString(),
      asset_id: protocol.assetId.toString(),
      src_chain: chainId(t.from).toString(),
      dst_chain: chainId(t.to).toString(),
      deadline_bucket: deadline.toString(),
      recipient_pk: key.pk,
      claim_secret: t.claimSecret,
      refund_pk: key.pk,
      refund_blinding: t.refundBlinding,
      refund_salt: randomField(),
      bridge_salt: randomField(),
    })
    built.change_commitments.forEach((c, i) => (change[i].commitment = c))
    save(t, {
      deadlineBucket: deadline.toString(),
      bridgeMessage: built.bridge_message,
      claimNullifier: built.claim_nullifier,
      inputs: chosen.map((n) => n.commitment),
      changeNotes: change,
    })
    const proof = await prover.prove(built)
    update('bridgeOut', 'active', relaying)
    const sent = await src.bridgeOut('', proof, enc, 'relayer')
    save(t, { txs: { ...t.txs, bridgeOut: sent.hash } })
    store.markSpent(t.from, t.inputs ?? [])
    if (!(await settleNotes(t.from, change))) {
      throw new Error('Bridge out landed, but its change note is not indexed yet. Retry shortly.')
    }
    save(t, { status: 'sent', error: undefined })
  })

  await step('root', async () => {
    for (;;) {
      const status = await src.bridgeStatus(t.bridgeMessage!)
      if (status === 'refunded') {
        await settleNotes(t.from, [
          { network: t.from, pk: t.refundPk, amount: amountFrom.toString(), blinding: t.refundBlinding, commitment: await prover.commitment(amountFrom, t.refundPk, t.refundBlinding) },
        ])
        save(t, { status: 'refunded' })
        throw new Error('The deadline passed before the claim; the refund attester returned the funds to your source note.')
      }
      const count = await knownPrefix(t)
      if (count) return save(t, { status: 'rootPosted', remoteLeafCount: count, error: undefined })
      if (BigInt(Math.floor(Date.now() / 1000)) >= BigInt(t.deadlineBucket) * 3600n) {
        throw new Error('The claim deadline passed; the refund attester will return the funds after a one-hour grace period.')
      }
      update('root', 'active', `Waiting for the ${networkMeta[t.from].shortName} outbox root on ${networkMeta[t.to].shortName}. The root poster service must be running.`)
      await sleep(15_000)
    }
  })

  await step('claim', async () => {
    if (await dst.isClaimed(t.claimNullifier!)) {
      if (t.claimNotes?.length && (await settleNotes(t.to, t.claimNotes))) return save(t, { status: 'claimed', error: undefined })
      // Claimed elsewhere (another tab or browser), or by an earlier attempt
      // whose notes a retry overwrote before that attempt landed: the landed
      // note is published encrypted to this identity, so take it from the chain.
      const found = await findPublishedNote(t.to, key, amountTo)
      if (!found) {
        if (t.claimNotes?.length) throw new Error('The claim landed, but its destination note is not indexed yet. Retry shortly.')
        throw new Error('This transfer was already claimed elsewhere, and its note is not on-chain for this identity yet. Retry shortly, or finish it in the browser that claimed it.')
      }
      save(t, { claimNotes: [found] })
      if (!(await settleNotes(t.to, [found]))) {
        throw new Error('The claim landed, but its destination note is not indexed yet. Retry shortly.')
      }
      return save(t, { status: 'claimed', error: undefined })
    }
    const leaves = (await src.outboxLeaves()).slice(0, t.remoteLeafCount)
    const index = leaves.findIndex((l) => sameLeaf(l, t.bridgeMessage!))
    if (index < 0) throw new Error('The bridge message is not present under the posted remote root.')
    const claim: PendingNote[] = [amountTo, 0n].map((value) => ({
      network: t.to,
      pk: key.pk,
      amount: value.toString(),
      blinding: randomField(),
      commitment: '0x',
    }))
    update('claim', 'active', 'Building the claim proof in your browser…')
    const enc = await sealOutputs(key.encPk, claim)
    const built = await prover.buildBridgeIn({
      levels: protocol.levels,
      outbox_leaves: leaves,
      index,
      d: await dst.adminViewKey(),
      ext_data_hash: await dst.bridgeInExtHash(enc),
      amount: amount.toString(),
      scale: protocol.scale[t.to].toString(),
      asset_id: protocol.assetId.toString(),
      src_chain: chainId(t.from).toString(),
      dst_chain: chainId(t.to).toString(),
      deadline_bucket: t.deadlineBucket,
      recipient_sk: key.sk,
      claim_secret: t.claimSecret,
      outputs: [
        { amount: claim[0].amount, blinding: claim[0].blinding },
        { amount: '0', blinding: claim[1].blinding },
      ],
      out_salts: salts(),
    })
    built.commitments.forEach((c, i) => (claim[i].commitment = c))
    save(t, { claimNotes: claim })
    const proof = await prover.prove(built)
    update('claim', 'active', relaying)
    const sent = await dst.bridgeIn('', proof, enc, 'relayer')
    save(t, { txs: { ...t.txs, bridgeIn: sent.hash } })
    if (!(await settleNotes(t.to, claim))) {
      throw new Error('The claim landed, but its destination note is not indexed yet. Retry shortly.')
    }
    save(t, { status: 'claimed', error: undefined })
  })

  await step('withdraw', async () => {
    if (t.keepPrivate) return save(t, { status: 'kept', error: undefined })
    if (t.withdrawNullifier && (await dst.isSpent(t.withdrawNullifier))) {
      store.markSpent(t.to, [t.claimNotes![0].commitment])
      return save(t, { status: 'withdrawn', error: undefined })
    }
    if (t.to === 'stellar') await assertStellarRecipient(t.recipient)
    const note = store.notes(t.to, key.pk).find((n) => n.commitment === t.claimNotes![0].commitment)
    if (!note) throw new Error('The claimed note is not in this browser.')
    update('withdraw', 'active', 'Building the withdrawal proof in your browser…')
    const outputs = [
      { pk: key.pk, amount: '0', blinding: randomField() },
      { pk: key.pk, amount: '0', blinding: randomField() },
    ] as [OutNote, OutNote]
    const enc = await sealOutputs(key.encPk, outputs)
    const built = await prover.buildTransact({
      levels: protocol.levels,
      leaves: await dst.noteLeaves(),
      d: await dst.adminViewKey(),
      ext_data_hash: await dst.transactExtHash(t.recipient, -amountTo, enc),
      public_amount: fieldNeg(amountTo),
      inputs: [inputNote(key, note), dummy()],
      outputs,
      in_salts: salts(),
      out_salts: salts(),
    })
    save(t, { withdrawNullifier: built.nullifiers[0] })
    const proof = await prover.prove(built)
    update('withdraw', 'active', relaying)
    const sent = await dst.transact('', proof, t.recipient, -amountTo, enc, undefined, 'relayer')
    store.markSpent(t.to, [note.commitment])
    save(t, { status: 'withdrawn', txs: { ...t.txs, withdraw: sent.hash }, error: undefined })
  })
}

/** The longest outbox prefix, containing `C`, whose root the destination knows. */
async function knownPrefix(t: Transfer): Promise<number | null> {
  let leaves: Hex[]
  try {
    leaves = await pools[t.from].outboxLeaves()
  } catch (error) {
    // The caller polls: a short indexer outage only delays the answer.
    if (error instanceof HistoryIncomplete) return null
    throw error
  }
  const index = leaves.findIndex((l) => sameLeaf(l, t.bridgeMessage!))
  if (index < 0) return null
  // Newest first; a few prefixes per poll is enough for testnet traffic.
  for (let count = leaves.length, tries = 0; count >= index + 2 && tries < 8; count -= 2, tries++) {
    if (await pools[t.to].isKnownRemoteRoot(await prover.treeRoot(leaves.slice(0, count)))) return count
  }
  return null
}
