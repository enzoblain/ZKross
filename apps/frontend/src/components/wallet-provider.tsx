import { useEffect, useState, type ReactNode } from 'react'

import type { NetworkId } from '../lib/networks'
import { connectInjectedWallet } from '../lib/wallet-adapters'
import { WalletContext, type Wallets } from './wallet-context'

/** Holds the connected wallets for the whole app (read them with `useWallets`). */
function WalletProvider({ children }: { children: ReactNode }) {
  const [wallets, setWallets] = useState<Wallets>({})
  const [connecting, setConnecting] = useState<NetworkId | null>(null)
  const [errors, setErrors] = useState<Partial<Record<NetworkId, string>>>({})

  const forget = (network: NetworkId) =>
    setWallets((current) => {
      const next = { ...current }
      delete next[network]
      return next
    })

  // A MetaMask account or chain switch makes the connection stale: the user reconnects.
  // Re-run once connected: MetaMask may be injected after the first render.
  const ethereumConnected = Boolean(wallets.ethereum)
  useEffect(() => {
    const provider = window.ethereum
    if (!provider?.on) return
    const invalidate = () => forget('ethereum')
    provider.on('accountsChanged', invalidate)
    provider.on('chainChanged', invalidate)
    return () => {
      provider.removeListener?.('accountsChanged', invalidate)
      provider.removeListener?.('chainChanged', invalidate)
    }
  }, [ethereumConnected])

  const connectWallet = async (network: NetworkId) => {
    if (connecting) return
    setErrors((current) => ({ ...current, [network]: undefined }))
    setConnecting(network)

    try {
      const wallet = await connectInjectedWallet(network)
      setWallets((current) => ({ ...current, [network]: wallet }))
    } catch (error) {
      setErrors((current) => ({
        ...current,
        [network]:
          error instanceof Error ? error.message : 'The wallet could not be connected.',
      }))
    } finally {
      setConnecting(null)
    }
  }

  const disconnectWallet = (network: NetworkId) => {
    forget(network)
    setErrors((current) => ({ ...current, [network]: undefined }))
  }

  return (
    <WalletContext.Provider
      value={{ wallets, connecting, errors, connectWallet, disconnectWallet }}
    >
      {children}
    </WalletContext.Provider>
  )
}

export { WalletProvider }
