import { StrKey } from '@stellar/stellar-sdk'
import { isAddress } from 'viem'

export type NetworkId = 'stellar' | 'ethereum'

/** A wallet connected on its expected testnet (wallet-adapters.ts refuses any other). */
export type WalletConnection = {
  network: NetworkId
  address: string
}

/** Display names of each chain, its token and its wallet. */
export const networkMeta: Record<
  NetworkId,
  { name: string; shortName: string; token: string; wallet: string }
> = {
  stellar: {
    name: 'Stellar Testnet',
    shortName: 'Stellar',
    token: 'USDC',
    wallet: 'Freighter',
  },
  ethereum: {
    name: 'Ethereum Sepolia',
    shortName: 'Ethereum',
    token: 'USDC',
    wallet: 'MetaMask',
  },
}

/** The other chain of the bridge. */
export const otherNetwork = (network: NetworkId): NetworkId =>
  network === 'ethereum' ? 'stellar' : 'ethereum'

/** A valid public account address on `network`. */
export function validAddress(network: NetworkId, address: string) {
  const value = address.trim()
  return network === 'stellar' ? StrKey.isValidEd25519PublicKey(value) : isAddress(value)
}
