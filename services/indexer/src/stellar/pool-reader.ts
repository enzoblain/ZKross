// The Stellar pool's roots for the root check, read by simulating its view
// functions (`is_known_root`, `get_outbox_root`, `outbox_next_index`) on RPC,
// as the app does. Simulation reads the latest ledger: Soroban cannot read an
// older one, so the check tolerates a pool ahead of the indexer (known roots
// cover the last 90 insertions; a longer outbox is checked again later).
import { Account, BASE_FEE, Contract, nativeToScVal, rpc, scValToNative, TransactionBuilder, type xdr } from '@stellar/stellar-sdk'

import type { PoolReader } from '../verify.ts'

/** Stellar's all-zero account, a valid source for simulations. */
const NULL_ACCOUNT = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF'

export function stellarPoolReader(o: { server: rpc.Server; pool: string; passphrase: string }): PoolReader {
  const contract = new Contract(o.pool)
  async function view(method: string, ...args: xdr.ScVal[]): Promise<unknown> {
    const tx = new TransactionBuilder(new Account(NULL_ACCOUNT, '0'), { fee: BASE_FEE, networkPassphrase: o.passphrase })
      .addOperation(contract.call(method, ...args))
      .setTimeout(30)
      .build()
    const simulation = await o.server.simulateTransaction(tx)
    if (!rpc.Api.isSimulationSuccess(simulation) || !simulation.result) {
      throw new Error(`could not read ${method} from the Stellar pool: ${'error' in simulation ? simulation.error : 'no result'}`)
    }
    return scValToNative(simulation.result.retval)
  }
  return {
    isKnownRoot: async (root) => (await view('is_known_root', nativeToScVal(root, { type: 'u256' }))) === true,
    outbox: async () => {
      const [root, next] = await Promise.all([view('get_outbox_root'), view('outbox_next_index')])
      return { root: BigInt(root as bigint), nextIndex: Number(next) }
    },
  }
}
