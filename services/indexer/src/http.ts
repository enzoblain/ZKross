// Network helpers shared by the sources. Every request has a deadline: the
// indexer runs unattended, and a request left hanging on a dead connection
// (after a network change or a laptop sleep) would otherwise stall a chain
// forever with nothing logged, since neither Node's `fetch` nor the Stellar
// SDK's RPC client (axios, timeout 0) gives up on its own.
import { rpc } from '@stellar/stellar-sdk'

/** Deadline of one request, body included (ms). */
export const REQUEST_TIMEOUT_MS = 30_000

/** `fetch` that fails after `ms`, body download included. */
export function fetchWithTimeout(url: string, ms = REQUEST_TIMEOUT_MS): Promise<Response> {
  return fetch(url, { signal: AbortSignal.timeout(ms) })
}

/** A Stellar RPC client whose requests fail after `ms`. */
export function stellarRpc(url: string, ms = REQUEST_TIMEOUT_MS): rpc.Server {
  return new rpc.Server(url, { timeout: ms, allowHttp: url.startsWith('http://') })
}

/**
 * Removes URLs from an error message before it is logged or served: an RPC
 * URL may embed an API key (`SEPOLIA_RPC_URL`), and viem's errors quote it.
 */
export function redactUrls(message: string): string {
  return message.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi, '<url>')
}
