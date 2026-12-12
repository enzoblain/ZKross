import { useState } from 'react'

import { chooseIdentity, identity, type Identity } from '../lib/keys'
import type { NetworkId } from '../lib/networks'
import { useWallets } from './wallet-context'

/**
 * The identity chosen in this browser (keys.ts), and `choose` to make a
 * connected wallet the identity: it asks that wallet to sign once. A failure
 * is kept in `identityError` for the page to show.
 */
export function useIdentity() {
  const { wallets } = useWallets()
  const [id, setId] = useState<Identity | null>(() => identity())
  const [identityError, setIdentityError] = useState('')

  const choose = async (network: NetworkId): Promise<Identity | null> => {
    const wallet = wallets[network]
    if (!wallet) return null
    setIdentityError('')
    try {
      const chosen = await chooseIdentity({ network, address: wallet.address })
      setId(chosen)
      return chosen
    } catch (error) {
      setIdentityError(error instanceof Error ? error.message : String(error))
      return null
    }
  }

  return { id, choose, identityError, setIdentityError }
}
