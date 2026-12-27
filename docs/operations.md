# Operations: services, health routes and uptime checks

What each service does and how it is configured, and how the operator knows
the public beta's services are alive (roadmap task 3.2). Deployment itself is
in [`deployment.md`](deployment.md).

## Services

All settings are environment variables, listed in `.env.example`.

- **Relayer** (`POST /relay`, `GET /status/:hash`, `GET /health`). Relays only
  withdrawals, private transfers, bridge outs and claims to the two ZKross
  pools, never deposits. Simulates first, caps gas and fees, rate-limits per
  IP and answers only the site's origins. Fee: 0 on testnet. Settings:
  `ZKROSS_RELAYER_PORT`, `ZKROSS_RELAYER_HOST`, `ZKROSS_RELAYER_ORIGINS`,
  `ZKROSS_RELAYER_MAX_GAS`, `ZKROSS_RELAYER_MAX_FEE`, `ZKROSS_RELAYER_RATE`,
  `ZKROSS_RELAYER_TRUST_PROXY` (behind a proxy, rate-limit by the last
  `X-Forwarded-For` address, the one the proxy added).
- **Pool reads.** The services read the Stellar pool by simulating as the
  CLI identity `zkross-reader` (`ZKROSS_STELLAR_READER_IDENTITY`), an account
  with no pool role created by `create-accounts.sh`, never as the pool admin.
  On a server whose `.env` has no `STELLAR_READER_SECRET`, `server-setup.sh`
  uses the root poster's key for it (harmless for simulations, but then the
  reader does have a role). Empty variables in `.env` count as unset.
- **Root poster.** Copies each outbox root to the other chain, reading Sepolia
  at the block `ZKROSS_ETH_ROOT_BLOCK` names: `finalized` (default, about 15
  minutes, can't be reorged away), `safe` (about 7 to 12 minutes) or a number
  of blocks below the head such as `3` (about a minute, testnet only: a reorg
  past it would let a claim spend liquidity for a vanished bridge out). No
  claim can happen while it is stopped. Before posting, it checks the root
  against the outbox the indexer (`ZKROSS_INDEXER_URL`, default
  `http://127.0.0.1:8790`) rebuilt from the pool's events, and posts nothing
  while the indexer disagrees or reports a root-check mismatch.
- **Sepolia RPC.** The default, the Tenderly gateway, keeps the full log
  history the indexer needs, but its free tier can refuse to send
  transactions (`rate limit exceeded`, seen on 2026-12-27): then no root is
  posted and relayed Sepolia calls fail. The relayer and the root poster read
  no logs, so on the beta server they use publicnode instead, set for that
  service alone in `/etc/systemd/system/zkross-bridge.service.d/sepolia-rpc.conf`:

  ```ini
  [Service]
  Environment=SEPOLIA_RPC_URL=https://ethereum-sepolia-rpc.publicnode.com
  ```

  After adding or removing it: `sudo systemctl daemon-reload && sudo systemctl
  restart zkross-bridge`. Do not put it in the shared `.env`: the indexer
  reads that variable too, and publicnode prunes old logs. The refund attester
  is still on Tenderly, so its Sepolia settlements can meet the same limit.
- **Refund attester** (`npm run refund-attester` in `services/bridge`).
  Settles messages that were not claimed, one hour after their deadline. It
  lists unsettled bridge outs from the indexer, confirms each is pending on
  its pool, reads Sepolia claims at the finalized block, and pays Sepolia
  settlements from its own key (`SEPOLIA_ATTESTER_KEY`). A message that fails
  is logged and retried next round.
- **Settlement audit.** `npm run audit-settlements` in `services/bridge`, run
  by the holder of the Global View Key (`ZKROSS_GVK_PRIV`): flags every
  refunded message whose claim nullifier was spent on the other chain, and
  exits 1 if there is one.
- **Rotating an operator key on Sepolia.** From the next Ethereum deployment
  (the pool live now has both keys immutable), the pool admin can replace
  the root poster with `updateRootPoster(address)` and the attester with
  `updateAttester(address)`; both refuse the zero address and emit an event
  the indexer stores (`root_poster_updated`, `attester_updated`).
  - *Root poster*: call `updateRootPoster` with the new key's address, put
    the key in `SEPOLIA_POSTER_KEY` and restart the service. Roots already
    posted stay known. The Stellar side posts with its own identity and is
    not affected.
  - *Attester*: do **not** rotate it on Sepolia alone. The refund attester
    signs for both chains with the one `ZKROSS_ATTESTER_KEY`, and the
    Stellar pool's attester is fixed by `init_bridge`: putting a new key in
    `ZKROSS_ATTESTER_KEY` would make every Stellar `refund` and `finalize`
    fail, so Stellar bridge outs past their deadline could not be refunded.
    Until the service has a separate Sepolia signing key, a leaked attester
    key is replaced on both chains together, with a Stellar redeploy whose
    `init_bridge` names the new attester, then `updateAttester` on Sepolia
    and the new key in `ZKROSS_ATTESTER_KEY` and `ZKROSS_ATTESTER_ADDRESS`.
    Attestations by the old key stop settling Sepolia messages as soon as
    `updateAttester` runs.
- **Indexer** (`npm run indexer`): see [`indexer.md`](indexer.md).

## Health routes

Every service answers `GET /health` with JSON; **HTTP 200 and `"ok": true`
mean healthy, HTTP 503 means not**. None of them returns an error message that
could quote an RPC URL.

| Service | Route | Healthy when | Reachable from outside |
| --- | --- | --- | --- |
| Relayer | `https://<VM host>/health` | It answers. Always 200 with `"ok": true` while it runs, because the site reads its accounts there; the loops' state is under `loops`, and only `/health/loops` folds it into `ok` | Yes, through Caddy |
| Root poster | `https://<VM host>/health/loops` (`loops.root-poster`); standalone: `ZKROSS_POSTER_HEALTH_PORT` | A round **succeeded** within three `ZKROSS_POST_INTERVAL`s (default 60 s), so a loop whose every round fails (RPC down, account out of funds) turns 503. A round with one failed direction counts as failed; `lastRoundFailed` and `lastSuccessAgoSeconds` show it | Through the relayer |
| Refund attester | `http://127.0.0.1:8791/health` on the VM (`ZKROSS_ATTESTER_HEALTH_PORT`, set by `server-setup.sh`) | A round **succeeded** within three `ZKROSS_ATTEST_INTERVAL`s (default 300 s). A round where any settlement failed (account out of funds, RPC down) counts as failed; `lastRoundFailed` and `lastSuccessAgoSeconds` show it | No: loopback only, it holds a signing key |
| Indexer | `https://<VM host>/indexer/health` (on the Mac: `http://127.0.0.1:8790/health`) | Both ingesters finished a step in the last 2 minutes (see `indexer.md`) | Only once it has a public URL |

Rounds start every interval, counted from the start of the previous round, so
a slow round does not stretch the gap between two rounds past the threshold.
"Alive" means the loop keeps succeeding, so a hung RPC call, failing rounds or a dead loop
turns the route to 503 even though the process is up. Details of why a round
fails are in the logs (`journalctl -u zkross-bridge`, `-u zkross-refund-attester`,
`-u zkross-indexer`; on the Mac, `bash scripts/indexer/launchd.sh status`).

## Uptime check

`.github/workflows/uptime.yml` runs every 15 minutes (and on demand from the
Actions tab). It needs no account and no secret. It probes each configured URL
twice, 10 seconds apart, and counts a probe as failed unless it gets HTTP 200
with `"ok": true`.

- **On failure** it opens one issue labelled `uptime` listing what is down
  (later failures add a comment to it) and the run fails. GitHub notifies the
  repository's watchers, so keep notifications on for issues and failed
  workflow runs in your GitHub settings.
- **On recovery** it comments and closes the issue.
- **With no URL configured** it ends green with a notice.

Repository variables (Settings → Secrets and variables → Actions → Variables),
all optional, all full `https://` URLs. Run logs and the issue are public: the check prints names, not URLs, but keep tokens out of `UPTIME_EXTRA_URLS` anyway:

| Variable | Default | Probes |
| --- | --- | --- |
| `UPTIME_RELAYER_URL` | `VITE_RELAYER_URL` + `/health` | The relayer, and the root poster at `<URL>/loops` |
| `UPTIME_INDEXER_URL` | `VITE_INDEXER_URL` + `/health` (unset or `off`: skipped) | The indexer |
| `UPTIME_EXTRA_URLS` | none | One `name=https://url` per line, for anything else |

So once the site's `VITE_RELAYER_URL` and `VITE_INDEXER_URL` are set for the
deploy, the check works without further configuration.

Try the same probe by hand:

```sh
bash scripts/ops/uptime-check.sh relayer=https://<VM host>/health indexer=https://<VM host>/indexer/health
```

## Limits

- **The indexer on the operator's Mac** is checked only once a tunnel gives it
  a public URL (`docs/indexer.md`); until then check it with
  `bash scripts/indexer/launchd.sh status`. A sleeping laptop will raise an
  alert once the URL exists: that is correct, the site then falls back to RPC.
- **The refund attester** is not reachable from GitHub. On the VM:
  `curl -fsS http://127.0.0.1:8791/health`. Its unit gets the port only when
  `server-setup.sh` is re-run (or `ZKROSS_ATTESTER_HEALTH_PORT=8791` is added to
  its unit by hand).
- GitHub may delay scheduled runs by several minutes under load and disables
  them after 60 days without repository activity: re-enable them from the
  Actions tab if that happens.
- The check proves a service is alive, not that transfers succeed; the
  end-to-end run of task 3.4 does that.
