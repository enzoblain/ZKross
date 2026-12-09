// A transaction's source account and its USDC movements, from Horizon, which
// keeps the full testnet history (the Admin view needs them). Same reading as
// `txDetails` in apps/frontend/src/lib/stellar.ts, with amounts as decimal text.
import type { TxRow } from '../db.ts'
import { fetchWithTimeout } from '../http.ts'

type Operation = {
  source_account: string
  asset_balance_changes?: { asset_code?: string; asset_issuer?: string; from: string; to: string; amount: string }[]
}

/** Horizon's 7-decimal amount string as stroops, in decimal text. */
export const stroops = (amount: string) => {
  const [whole = '0', fraction = ''] = amount.split('.')
  return (BigInt(whole + fraction.padEnd(7, '0').slice(0, 7))).toString()
}

/** Fetches sender and USDC movements of one transaction; throws if Horizon does not have it. */
export async function txDetails(
  horizonUrl: string,
  usdc: { code: string; issuer: string },
  hash: string,
  fetchFn: (url: string) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }> = (u) => fetchWithTimeout(u),
): Promise<Pick<TxRow, 'sender' | 'usdc'>> {
  const response = await fetchFn(`${horizonUrl}/transactions/${hash}/operations?limit=200`)
  if (!response.ok) throw new Error(`Horizon has no transaction ${hash} (HTTP ${response.status})`)
  const records = ((await response.json()) as { _embedded?: { records?: Operation[] } })._embedded?.records ?? []
  const moves = records.flatMap((op) =>
    (op.asset_balance_changes ?? [])
      .filter((c) => c.asset_code === usdc.code && c.asset_issuer === usdc.issuer)
      .map((c) => ({ from: c.from, to: c.to, amount: stroops(c.amount) })),
  )
  return { sender: records[0]?.source_account ?? '', usdc: moves }
}
