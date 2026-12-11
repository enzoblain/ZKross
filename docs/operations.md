# Operations: health routes and uptime checks

How the operator knows the public beta's services are alive (roadmap task 3.2).
Deployment itself is in [`deployment.md`](deployment.md).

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
