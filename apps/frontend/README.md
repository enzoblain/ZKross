# ZKross web app

The React application of the ZKross private USDC bridge between Stellar
testnet and Ethereum Sepolia. It builds every zero-knowledge proof in the
browser and talks to the pools directly; the relayer (`services/bridge`) sends
the transactions that should not come from the user's wallet. Testnet only.

How to use it is in [`docs/user-guide.md`](../../docs/user-guide.md); how it
fits with the contracts and services is in
[`docs/architecture.md`](../../docs/architecture.md).

## Run it

From the repository root, once:

```bash
npm install
bash scripts/build/stage-zk.sh   # browser prover and circuit files in public/zk
```

Then `npm start` runs the site on http://127.0.0.1:5173 with the relayer, or
`npm run dev` the site alone. Without `public/zk`, the pages load but no proof
can be built.

Configuration is public and optional: see [`.env.example`](.env.example). Pool,
verifier and USDC addresses come from the repository's `deployments.json` at
build time.

## Checks

Run in `apps/frontend` (CI runs the same):

```bash
npm run lint
npx tsc -b
npm test
npm run build
```

`npm test` runs the flows against fake pools, prover and wallets. Tests that
need the staged WASM prover skip until `public/zk` exists, and the live
testnet check of the admin ledger runs only with the variables its header
names (`src/lib/admin-ledger.integration.test.ts`).

## Layout

| Path | What it holds |
|---|---|
| `src/pages/` | One component per page: bridge, balance, liquidity, activity, privacy, compliance, admin, landing |
| `src/components/` | App shell, wallet context and dialog, identity hook, network marks, UI primitives |
| `src/lib/bridge-flow.ts` | The self-bridge: deposit, bridge out, remote root, claim, withdrawal, with resume after a reload |
| `src/lib/balance-flow.ts` | Deposits into and withdrawals from the private balance on their own |
| `src/lib/recovery.ts` | Rebuilds the private balance from notes published encrypted on-chain |
| `src/lib/pools.ts` | One interface over both pools; `eth.ts` (viem, MetaMask) and `stellar.ts` (Stellar SDK, Freighter) implement it |
| `src/lib/indexer.ts`, `relayer.ts` | Clients of `services/indexer` and `services/bridge` |
| `src/lib/admin-ledger.ts` | The Admin page's ledger and its Global View Key decryption |
| `src/lib/store.ts` | This browser's records: notes, transfers, deposits and withdrawals |
| `src/lib/keys.ts`, `note-delivery.ts` | Note keys derived from a wallet signature, and the encrypted note payloads |
| `src/lib/zk/` | The prover client, its Web Worker, and contract arguments from proofs |
| `src/lib/abi/` | The Sepolia pool ABI, exported by `scripts/build/export-abi.sh` (also used by `services/bridge`) |

## Privacy boundary

Deposits and withdrawals stay public: addresses, amounts, times. The proofs
hide note amounts and owners inside each pool and the public link between a
bridge out and its claim. The configured Global View Key can decrypt every
note; the frontend bundles no private key, and the Admin page holds a pasted
view key in memory only. The privacy page in the app and the main
[README](../../README.md#privacy-model) give the full model.

Brand assets in `public/brand` come from the official Ethereum and Stellar
properties. ZKross is not affiliated with, sponsored by, or endorsed by the
Ethereum Foundation or the Stellar Development Foundation.
