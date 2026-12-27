# ZKross user guide

How to use the ZKross public beta: set up your wallets, get testnet USDC, move it between Stellar testnet and Ethereum Sepolia, and get your balance back if you lose your browser data.

> **Testnet only, unaudited.** Everything here uses Circle's testnet USDC, which has no value. Never use a wallet that holds real funds.

The screenshots were taken from the real app, run locally, with no wallet connected: no key, seed or address appears in them. The steps that need a wallet extension (MetaMask, Freighter) are described from the app's own screens and wording; a wallet pop-up is outside the page, so it is not pictured.

## Contents

1. [What you need](#1-what-you-need)
2. [Set up your wallets](#2-set-up-your-wallets)
3. [Get testnet USDC (faucet)](#3-get-testnet-usdc-faucet)
4. [Add the USDC trustline on Stellar](#4-add-the-usdc-trustline-on-stellar)
5. [Your private balance](#5-your-private-balance)
6. [Bridge USDC](#6-bridge-usdc)
7. [Follow, resume and back up transfers](#7-follow-resume-and-back-up-transfers)
8. [Recover your balance](#8-recover-your-balance)
9. [Troubleshooting](#9-troubleshooting)

## 1. What you need

- A desktop browser with extensions: Chrome, Brave, Firefox or Edge (wallet extensions often do not work in embedded browsers).
- **MetaMask** for Ethereum Sepolia and/or **Freighter** for Stellar testnet. You need a wallet on the chain you start from; the other side can be any address you type.
- Testnet gas: a little Sepolia ETH if you deposit from Ethereum, and a funded Stellar testnet account if you use Stellar.

You never type a seed phrase or private key into ZKross. It only asks the wallet for your public account, a signature, and approval of testnet transactions.

![The Bridge page, before any wallet is connected](images/user-guide/bridge.png)

## 2. Set up your wallets

1. Install [MetaMask](https://metamask.io/download/) and/or [Freighter](https://www.freighter.app/) and create a **test** account in each.
2. In MetaMask, switch to the **Sepolia** network. In Freighter, switch to **Testnet** (Settings, Network).
3. On Stellar, fund the account with Friendbot (Freighter offers it on testnet) so it exists on the ledger.
4. In ZKross, open **Bridge** and click the wallet row (for example **Connect MetaMask**), then **Connect MetaMask** in the dialog. The wallet asks you to share your public account.

![The wallet dialog: ZKross asks for the public account only](images/user-guide/connect-wallet.png)

**Your identity wallet.** The first wallet that signs your note key becomes your *identity*: one signature, no transaction. The same note key is used on both chains, and it is what lets you recover your balance later (see [section 8](#8-recover-your-balance)). Keep using that same wallet account as your identity; the app tells you if you connect a different one.

## 3. Get testnet USDC (faucet)

Use [Circle's faucet](https://faucet.circle.com):

1. Pick the network (**Ethereum Sepolia** or **Stellar Testnet**) and the asset **USDC**.
2. Paste your wallet's public address and request tokens.
3. You get 20 USDC per request, and each address can ask once every 2 hours per chain.

You can request on both chains. The balance shows in your wallet after a short delay, and in ZKross as the *Public* amount on the Balance page.

## 4. Add the USDC trustline on Stellar

A Stellar account only holds USDC after it opts in with a *trustline*. You need one on any Stellar address that will **receive** USDC, including your own if you bridge into Stellar.

1. In Freighter, open **Manage assets** (or the **+** next to your tokens) and add the asset `USDC` issued by `GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5` (Circle's testnet issuer, also in `deployments.json`).
2. Confirm the small transaction in Freighter.
3. The faucet then credits the account, and ZKross can pay it.

If a Stellar recipient has no trustline, or does not exist yet, the withdrawal stops with a message asking you to fund it (Friendbot on testnet) and add the trustline, then retry. Nothing is lost; resume it from **Activity** once the account is ready.

## 5. Your private balance

The **Balance** page shows two cards, one per chain, each with a public wallet amount and a **Private** amount (your notes in the pool).

![The Balance page: one card per chain, deposit or withdraw, and the recovery area below](images/user-guide/balance.png)

- **Deposit** moves public USDC from your wallet into the pool as a hidden note. The deposit itself is public; what you do with the note afterwards is not linked to it.
- **Withdraw** sends any amount from your private balance to any address, through the relayer, at any time. A Stellar address must exist and hold a USDC trustline first.
- **MAX** fills the largest amount available.

Deposit, bridge and withdraw are separate steps: spreading them over time and amounts makes a deposit harder to match with a withdrawal.

## 6. Bridge USDC

Open **Bridge**. It moves USDC between wallets you control, in either direction.

![The Bridge form: direction, amount and where the USDC goes](images/user-guide/bridge-form.png)

1. **Direction.** Use the swap button between *From your wallet* and *To your address* to choose Ethereum → Stellar or Stellar → Ethereum.
2. **Amount.** Type an amount, or use **MAX**. The page shows what the destination will receive and the destination pool's live balance, so you can see if it can pay you.
3. **Destination.**
   - **Send to an address**: type a fresh public address on the other chain. The relayer claims and pays it, so your wallets do not appear on-chain for that leg. On Stellar, that address needs a [trustline](#4-add-the-usdc-trustline-on-stellar).
   - **Keep in my private balance**: the USDC lands as a note on the other chain, and you withdraw it later from **Balance**.
4. **Start.** Click the action button. If your private balance does not cover the amount, your wallet asks you to confirm a deposit. Your identity wallet signs the note key once (no transaction).
5. **Watch the trace.** The **Transfer trace** on the right goes through: unlock your note key, deposit if needed, prove and send the bridge out, wait for the root poster (about a minute to 15 minutes depending on the root poster), prove and claim, then withdraw to the recipient. Each proof is made in your browser and takes roughly 10 to 30 seconds. Keep the tab open until the trace finishes.

The relayer pays the fees of the bridge-out, claim and withdrawal. If the page says the relayer is not answering, the beta service is down: wait and retry, or see [section 9](#9-troubleshooting).

## 7. Follow, resume and back up transfers

**Activity** lists your transfers, stored in this browser, with explorer links for each public transaction.

![The Activity page: local transfer records and the notes backup](images/user-guide/activity.png)

- A transfer that stopped (closed tab, network error, slow root) shows a **Resume** button. Connect your identity wallet and click it; the flow continues from the last finished step.
- **Export notes backup** downloads a file with your notes. It contains sensitive records but no wallet spending key; store it somewhere private. It is the fallback if the chain history cannot be read (see below).

## 8. Recover your balance

Your notes are kept in this browser and also published on-chain, encrypted to your identity's key. On a new device, in another browser, or after clearing site data, you can rebuild them.

1. Open **Balance**.
2. Connect your identity wallet (the same MetaMask or Freighter account as before). Until you do, the page says *Connect your identity wallet to recover your balance from the chain.*
3. Under the two cards, click the small **Recover from chain with MetaMask** (or **with Freighter**) button. If your identity is already known in this browser, the button reads **Recover from chain**.
4. Sign the request in your wallet. It is a signature only, no transaction and no fee. It derives the same note key as before.
5. Wait while the app reads the chain history. A green line then reports what it found, for example the number of unspent notes, the amount on each chain, and any bridge transfer *waiting for its claim*. Resume those from **Activity**.

Limits to know:

- The history comes from the ZKross indexer when it is reachable, and from the public RPC otherwise. The public Stellar RPC only keeps about 7 days, so without the indexer, older Stellar notes can only come from an **Export notes backup** file. The page warns you when only the last 7 days could be read.
- Recovery needs the same wallet account that signed the note key. A different account derives a different key and finds nothing.
- Recovery restores notes and pending transfers. It cannot undo a public deposit or withdrawal.

## 9. Troubleshooting

| What you see | What to do |
| --- | --- |
| The wallet dialog opens but no wallet pops up | Use Chrome, Brave, Firefox or Edge with the extension installed and unlocked; embedded browsers often have no extensions. |
| Wrong network in the wallet | Switch MetaMask to Sepolia, and Freighter to Testnet, then try again. |
| *Connect your identity wallet* on a button | You are on a different account than your identity. Switch the account in the wallet, then continue. |
| *The Stellar recipient account does not exist yet* or *has no USDC trustline* | Fund the account with Friendbot and [add the trustline](#4-add-the-usdc-trustline-on-stellar), then resume the transfer from **Activity**. |
| *The relayer ... is not answering* | The beta relayer is down or unreachable. Your funds stay in the pool; retry later, then resume from **Activity**. |
| *The pool's full history is unavailable right now* | The ZKross indexer is down or busy, and the public Stellar RPC only keeps about 7 days. Your funds are safe; retry later, or resume from **Activity**. |
| A transfer is stuck at *Wait for the root poster* | This takes about a minute to 15 minutes. Leave the tab open or come back and click **Resume** in **Activity**. |
| Balance shows 0.00 after switching device | Run [Recover from chain](#8-recover-your-balance) with your identity wallet. |
| Faucet says you asked too soon | Wait 2 hours for that address and chain. |

For what is hidden and what stays public, read the **Privacy** page in the app and the *Privacy model* section of the [README](../README.md).
