// Connects the injected wallets: MetaMask on Sepolia and Freighter on Stellar
// testnet. A wallet on any other network is refused, never used.
import * as freighter from '@stellar/freighter-api'

import { sepoliaConfig, stellarConfig } from './config'
import { networkMeta, type NetworkId, type WalletConnection } from './networks'

type EthereumProvider = {
  on?: (event: 'accountsChanged' | 'chainChanged', listener: () => void) => void
  removeListener?: (event: 'accountsChanged' | 'chainChanged', listener: () => void) => void
  request<T = unknown>(request: { method: string; params?: unknown[] }): Promise<T>
}

declare global {
  interface Window {
    ethereum?: EthereumProvider
  }
}

/** Why a wallet could not be connected, with a message for the user. */
export class WalletConnectionError extends Error {
  code: 'INSTALL_REQUIRED' | 'USER_REJECTED' | 'REQUEST_PENDING' | 'WRONG_NETWORK' | 'UNKNOWN'

  constructor(code: WalletConnectionError['code'], message: string) {
    super(message)
    this.name = 'WalletConnectionError'
    this.code = code
  }
}

// EIP-1193 and MetaMask error codes.
const USER_REJECTED = 4001
const REQUEST_PENDING = -32002
const UNKNOWN_CHAIN = 4902

/** Rejects when the wallet extension does not answer: a missing Freighter never settles. */
async function withTimeout<T>(promise: Promise<T>, milliseconds = 3500): Promise<T> {
  let timer: number | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = window.setTimeout(() => reject(new WalletConnectionError('UNKNOWN', 'The wallet did not respond in time.')), milliseconds)
  })
  try {
    return await Promise.race([promise, timeout])
  } finally {
    window.clearTimeout(timer)
  }
}

const providerErrorCode = (error: unknown) =>
  typeof error === 'object' && error && 'code' in error ? Number((error as { code: unknown }).code) : undefined

/** Switches MetaMask to Sepolia, adding the network first if MetaMask does not know it. */
async function ensureSepolia(provider: EthereumProvider) {
  const currentChain = await provider.request<string>({ method: 'eth_chainId' })
  if (currentChain.toLowerCase() === sepoliaConfig.chainIdHex) return
  try {
    await provider.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: sepoliaConfig.chainIdHex }] })
  } catch (error) {
    if (providerErrorCode(error) !== UNKNOWN_CHAIN) {
      throw new WalletConnectionError('WRONG_NETWORK', `Switch MetaMask to ${networkMeta.ethereum.name} to continue.`)
    }
    await provider.request({
      method: 'wallet_addEthereumChain',
      params: [
        {
          chainId: sepoliaConfig.chainIdHex,
          chainName: networkMeta.ethereum.name,
          nativeCurrency: { name: 'Sepolia ETH', symbol: 'ETH', decimals: 18 },
          rpcUrls: [sepoliaConfig.rpcUrl],
          blockExplorerUrls: ['https://sepolia.etherscan.io'],
        },
      ],
    })
  }
}

async function connectEthereum(): Promise<WalletConnection> {
  const provider = window.ethereum
  if (!provider) {
    throw new WalletConnectionError(
      'INSTALL_REQUIRED',
      'MetaMask is unavailable in this browser. Install it or open ZKross in a browser where the extension is enabled.',
    )
  }
  try {
    const [address] = await provider.request<string[]>({ method: 'eth_requestAccounts' })
    if (!address) throw new WalletConnectionError('UNKNOWN', 'MetaMask did not return an account.')
    await ensureSepolia(provider)
    return { network: 'ethereum', address }
  } catch (error) {
    if (error instanceof WalletConnectionError) throw error
    const code = providerErrorCode(error)
    if (code === USER_REJECTED) throw new WalletConnectionError('USER_REJECTED', 'MetaMask connection was cancelled.')
    if (code === REQUEST_PENDING) {
      throw new WalletConnectionError('REQUEST_PENDING', 'A MetaMask request is already open. Complete it in the extension.')
    }
    throw new WalletConnectionError('UNKNOWN', 'MetaMask could not be connected.')
  }
}

async function connectStellar(): Promise<WalletConnection> {
  const connection = await withTimeout(freighter.isConnected())
  if (connection.error || !connection.isConnected) {
    throw new WalletConnectionError('INSTALL_REQUIRED', 'Freighter is not installed or cannot be reached from this browser.')
  }
  // Longer: the user may be reading Freighter's access prompt.
  const access = await withTimeout(freighter.requestAccess(), 12000)
  if (access.error || !access.address) {
    throw new WalletConnectionError('USER_REJECTED', access.error?.message ?? 'Freighter connection was cancelled.')
  }
  const network = await withTimeout(freighter.getNetworkDetails())
  if (network.network !== 'TESTNET' && network.networkPassphrase !== stellarConfig.passphrase) {
    throw new WalletConnectionError('WRONG_NETWORK', `Switch Freighter to ${networkMeta.stellar.name}, then connect again.`)
  }
  return { network: 'stellar', address: access.address }
}

/**
 * Asks the wallet of `network` for its account, on the expected testnet.
 * @throws WalletConnectionError with a message for the user.
 */
export function connectInjectedWallet(network: NetworkId): Promise<WalletConnection> {
  return network === 'ethereum' ? connectEthereum() : connectStellar()
}
