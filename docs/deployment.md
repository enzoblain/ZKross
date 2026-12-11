# Deployment of the public testnet beta

How the public beta is deployed from `main` (roadmap task 3.1): the site on
Cloudflare Pages, the services on the VM, and where the indexer's public API
URL comes from. Setting up a VM or a Pages project by hand is described in the
README, *Deploying for free*; this page covers what GitHub Actions does on
every push to `main` and what it needs.

## Topology

| Part | Where | Deployed by | Public address |
| --- | --- | --- | --- |
| Site | Cloudflare Pages, project `zkross` | `.github/workflows/deploy-site.yml` | <https://zkross.pages.dev> |
| Relayer and root poster (`zkross-bridge`) | The VM, under systemd, behind Caddy | `.github/workflows/deploy-service.yml` | `VITE_RELAYER_URL` (`https://<VM IP>.sslip.io`) |
| Refund attester (`zkross-refund-attester`) | The VM, when its keys are in the VM's `.env` | `deploy-service.yml`, restarted if installed | none |
| Indexer (`services/indexer`) | The operator's Mac for now (`scripts/indexer/launchd.sh`); the VM later | `deploy-service.yml` once its unit is on the VM | `VITE_INDEXER_URL`, unset until a public URL exists |

The site is a static build: the relayer and indexer addresses are compiled
into it, so changing either variable takes effect at the next site deploy
(push to `main`, or run *Deploy site* by hand from the Actions tab).

## On every push to `main`

- **Deploy site** builds the browser prover and circuit files
  (`scripts/build/stage-zk.sh`), builds `apps/frontend` with
  `VITE_RELAYER_URL` and `VITE_INDEXER_URL`, and uploads `dist/` with
  `wrangler pages deploy --branch=main` (the production branch).
- **Deploy service** (only when `services/bridge`, `services/indexer`, the
  ABIs, `deployments.json` or the lockfiles change) connects to the VM over
  SSH, fast-forwards its checkout to `main`, runs `npm ci`, restarts
  `zkross-bridge`, then `zkross-refund-attester` and `zkross-indexer` if those
  units are installed, and waits for the relayer's `/health` and, when
  installed, the indexer's `/v1/status`.

Each workflow first runs a `config` job that checks its settings. **When the
secrets are absent, the deploy job is skipped (with a notice), not failed**,
so forks and a repository without deployment credentials keep a green run.
Once the secrets are there, a missing or malformed variable (a relayer or
indexer URL that is not `https://`, a missing `VITE_RELAYER_URL`) fails the
run: that is a mistake to fix. The service deploy treats `VM_HOST` and
`VM_USER` like its secret: without all three it is skipped.

## Secrets and variables

Set in **Settings → Secrets and variables → Actions**. Values never go in the
repository; the services' testnet keys stay in the VM's `.env` and never reach
GitHub.

| Name | Kind | Used by | Required | Value |
| --- | --- | --- | --- | --- |
| `CLOUDFLARE_API_TOKEN` | secret | site | yes | Cloudflare API token with *Cloudflare Pages: Edit* |
| `CLOUDFLARE_ACCOUNT_ID` | secret | site | yes | Cloudflare account ID |
| `VITE_RELAYER_URL` | variable | site | yes | The relayer's `https://` address |
| `VITE_INDEXER_URL` | variable | site | no | The indexer's public `https://` base URL; unset or `off` builds a site that reads the chains over RPC only |
| `CLOUDFLARE_PAGES_PROJECT` | variable | site | no | Pages project name, default `zkross` |
| `VM_SSH_KEY` | secret | service | yes | Private key used only for deploys (its public key in the VM user's `~/.ssh/authorized_keys`) |
| `VM_KNOWN_HOSTS` | secret | service | recommended | `ssh-keyscan <VM_HOST>` output; without it the key the VM presents is trusted, with a warning |
| `VM_HOST` | variable | service | yes | The VM's address |
| `VM_USER` | variable | service | yes | The VM's user, e.g. `ubuntu` |
| `VM_REPO_DIR` | variable | service | no | Checkout folder relative to the user's home, default `ZKross` |

## The indexer's public API URL

The site reads the indexer through `VITE_INDEXER_URL`. It is a variable, not a
fixed address, so the indexer can move without touching the workflows:

1. **Now: the operator's Mac.** The indexer runs under launchd
   (`bash scripts/indexer/launchd.sh install`, see `docs/indexer.md`). The
   hosted site can reach it only through a tunnel (Cloudflare Tunnel or
   Tailscale Funnel), which exposes a process on that machine: set one up
   only with the operator's go-ahead, following *A public URL from the user's
   machine* in `docs/indexer.md`, with `ZKROSS_INDEXER_ORIGINS` set to the
   site's address and `ZKROSS_INDEXER_TRUST_PROXY=1`. Then set
   `VITE_INDEXER_URL` to the tunnel's `https://` address and redeploy the
   site. Until then the variable stays unset and the site uses RPC only
   (recovery is then limited to the RPC retention window).
2. **Later: the VM.** On the VM, from its checkout:

   ```sh
   ZKROSS_SETUP_INDEXER=1 bash scripts/deploy/server-setup.sh https://zkross.pages.dev
   ```

   This installs a `zkross-indexer` systemd unit (bound to `127.0.0.1:8790`,
   CORS limited to the site, rate limit behind the proxy) and serves it with
   the same Caddy as the relayer at `https://<relayer host>/indexer`. Its
   settings, including `SEPOLIA_RPC_URL` and `ZKROSS_STELLAR_ARCHIVE_URL`
   from the VM's `.env`, go to `/etc/zkross/indexer.env` (root, mode 0600),
   since the RPC URL may embed an API key. Later runs of the script keep the
   indexer installed. Copying
   the Mac's database to the path in `ZKROSS_INDEXER_DB` (default
   `services/indexer/data/indexer.sqlite`) skips the first backfill. Set
   `VITE_INDEXER_URL=https://<relayer host>/indexer` and redeploy the site;
   from then on *Deploy service* restarts the indexer on every relevant push.
