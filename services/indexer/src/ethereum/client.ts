// The Sepolia reads the ingester needs, behind an interface so tests can
// replay recorded logs. The real client talks JSON-RPC through viem.
import { createPublicClient, erc20Abi, http, parseEventLogs } from 'viem'
import { sepolia } from 'viem/chains'

import type { TxRow } from '../db.ts'
import { REQUEST_TIMEOUT_MS } from '../http.ts'
import type { RawLog } from './events.ts'

export interface EthClient {
  /** Latest block number. */
  head(): Promise<number>
  /** Latest finalized block number: nothing at or below it can reorg. */
  finalized(): Promise<number>
  /** Hash of a block, or null if the chain has no such block (it was reorged out). */
  blockHash(number: number): Promise<string | null>
  /** The pool's logs in blocks `from` to `to`, inclusive, in chain order. */
  logs(from: number, to: number): Promise<RawLog[]>
  /** Block time, ms since 1970. */
  blockTime(number: number): Promise<number>
  /** Sender and USDC movements of a transaction. */
  txDetails(hash: string): Promise<Pick<TxRow, 'sender' | 'usdc'>>
}

/** Errors a node behind the head one request reached gives; they pass after a short wait. */
const behindHead = (error: unknown) =>
  /beyond current head|after last accepted block|header not found|unknown block/i.test(error instanceof Error ? error.message : String(error))

const rateLimited = (error: unknown) => {
  const e = error as { status?: number; code?: number; details?: string; shortMessage?: string }
  return e?.status === 429 || e?.code === -32005 || /rate limit|too many requests/i.test(`${e?.shortMessage ?? ''} ${e?.details ?? ''}`)
}

/** Retries a request refused for rate limit, waiting 1 s, 2 s, 4 s... (the public gateways throttle bursts). */
async function patiently<T>(fn: () => Promise<T>, pause = 1000): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn()
    } catch (error) {
      if (!rateLimited(error) || attempt === 6) throw error
      await new Promise((resolve) => setTimeout(resolve, pause * 2 ** attempt))
    }
  }
}

/** The live Sepolia client, over viem's JSON-RPC transport. */
export function viemClient(o: { rpcUrl: string; pool: string; usdc: string; pause?: number }): EthClient {
  const rpc = createPublicClient({ chain: sepolia, transport: http(o.rpcUrl, { retryCount: 1, timeout: REQUEST_TIMEOUT_MS }) })
  // Every method of the client goes through `patiently`, so no call site can forget the rate-limit retry.
  const client = new Proxy(rpc, {
    get(target, key) {
      const member = target[key as keyof typeof target]
      if (typeof member !== 'function') return member
      return (...args: unknown[]) => patiently(() => (member as (...x: unknown[]) => Promise<unknown>).apply(target, args))
    },
  }) as typeof rpc
  const pool = o.pool as `0x${string}`
  return {
    head: async () => Number(await client.getBlockNumber()),
    finalized: async () => Number((await client.getBlock({ blockTag: 'finalized' })).number),
    blockHash: async (number) => {
      try {
        return (await client.getBlock({ blockNumber: BigInt(number) })).hash
      } catch (error) {
        if (behindHead(error) || /not found/i.test(String(error))) return null
        throw error
      }
    },
    logs: async (from, to) => {
      for (let attempt = 0; ; attempt++) {
        try {
          const logs = await client.getLogs({ address: pool, fromBlock: BigInt(from), toBlock: BigInt(to) })
          return logs.map((l) => ({
            blockNumber: Number(l.blockNumber),
            txIndex: Number(l.transactionIndex),
            logIndex: Number(l.logIndex),
            txHash: l.transactionHash,
            blockHash: l.blockHash,
            topics: [...l.topics],
            data: l.data,
          }))
        } catch (error) {
          if (!behindHead(error) || attempt === 4) throw error
          await new Promise((resolve) => setTimeout(resolve, (o.pause ?? 2000) * (attempt + 1)))
        }
      }
    },
    blockTime: async (number) => Number((await client.getBlock({ blockNumber: BigInt(number) })).timestamp) * 1000,
    txDetails: async (hash) => {
      const [tx, receipt] = await Promise.all([
        client.getTransaction({ hash: hash as `0x${string}` }),
        client.getTransactionReceipt({ hash: hash as `0x${string}` }),
      ])
      const usdc = parseEventLogs({
        abi: erc20Abi,
        logs: receipt.logs.filter((l) => l.address.toLowerCase() === o.usdc.toLowerCase()),
        eventName: 'Transfer',
      }).map((l) => ({ from: l.args.from, to: l.args.to, amount: l.args.value.toString() }))
      return { sender: tx.from, usdc }
    },
  }
}
