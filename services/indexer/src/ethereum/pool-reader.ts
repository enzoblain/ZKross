// The Sepolia pool's roots for the root check (`isKnownRoot`, `getOutboxRoot`,
// `outboxNextIndex` of ShieldedPool.sol), read at the last ingested block so
// the pool's state and the stored events describe the same moment.
import { createPublicClient, http, parseAbi } from 'viem'
import { sepolia } from 'viem/chains'

import { REQUEST_TIMEOUT_MS } from '../http.ts'
import type { PoolReader } from '../verify.ts'

const rootsAbi = parseAbi([
  'function isKnownRoot(uint256 root) view returns (bool)',
  'function getOutboxRoot() view returns (uint256)',
  'function outboxNextIndex() view returns (uint64)',
])

export function ethereumPoolReader(o: { rpcUrl: string; pool: string }): PoolReader {
  const client = createPublicClient({ chain: sepolia, transport: http(o.rpcUrl, { retryCount: 3, timeout: REQUEST_TIMEOUT_MS }) })
  const address = o.pool as `0x${string}`
  const read = <F extends 'isKnownRoot' | 'getOutboxRoot' | 'outboxNextIndex'>(functionName: F, at: number, args?: readonly [bigint]) =>
    client.readContract({ address, abi: rootsAbi, functionName, args, blockNumber: BigInt(at) } as never) as Promise<unknown>
  return {
    isKnownRoot: async (root, at) => (await read('isKnownRoot', at, [root])) === true,
    outbox: async (at) => {
      const [root, next] = await Promise.all([read('getOutboxRoot', at), read('outboxNextIndex', at)])
      return { root: root as bigint, nextIndex: Number(next as bigint), ledger: at }
    },
  }
}
