# ZKross

A private USDC bridge between Stellar and Ethereum, auditable through a Global View Key, built on Nethermind's Stellar Private Payments (SPP). **Testnet only.**

A long-lived project, by one developer with Claude Code, started at HackMeridian 2026. Current work: the Stellar Instawards sprint (December 1 to 30, 2026); its deliverables are the roadmap.

## Project context

- **Project note** (Obsidian, in French): `~/Obsidian/Projets/ZKross/Projet.md`. Scope, plan, risks, decision log. When your work decides scope, stack, architecture or way of working, add a French line to its decision log (`- YYYY-MM-DD — décision — raison`, with the PR number) and update the plan it changes. Outside the repo: nothing to commit.
- **Roadmap**: [`docs/roadmap.md`](docs/roadmap.md). Work only on your task; update its row in your own PR.
- **Detailed rules**, read only when your task needs them:

| Read | When your task... |
|---|---|
| [`docs/agents/zk-bridge.md`](docs/agents/zk-bridge.md) | touches circuits, contracts, the prover, services, encodings, the token or deployments |
| [`docs/agents/secrets.md`](docs/agents/secrets.md) | touches config, env vars, keys, wallets, the relayer, CORS or frontend variables |
| [`docs/agents/docs.md`](docs/agents/docs.md) | changes behavior, setup, architecture, env vars, folders, formats or a public API, or edits the README |
| [`docs/agents/hygiene.md`](docs/agents/hygiene.md) | adds files, dependencies or folders, or before opening a PR |
| [`docs/agents/review.md`](docs/agents/review.md) | is a review, or needs one |
| [`docs/agents/branches.md`](docs/agents/branches.md) | creates a branch, opens a PR or merges |

## One task per session

- A session handles **exactly one task**: a roadmap row, a review or an audit. Under `/pilot` it is confirmed; otherwise propose the next ⬜ task whose dependencies are ✅ and wait for confirmation.
- Read this file, the project note, the roadmap, and only what the task needs.
- Work outside the task goes to a new session: say so and hand it off. Review fixes for this task are part of it.
- **End** once the PR is open and its checks have run; do not start the next task. Report: PR number, CI result, what was done, how it was tested, anything uncertain. Without the pilot, suggest `/pilot`.
- Nothing lives only in the conversation: hand-off goes in the PR body, roadmap row or decision log.
- Parallel sessions on one machine each use their own git worktree.

## Repository layout

Monorepo, one build tool per component; commit scope = top folder. `spp/` SPP subtree with our circuits and Soroban bridge (Circom, Rust) · `contracts/ethereum/` Foundry pool and verifiers (Solidity) · `prover/` browser prover (Rust → WebAssembly) · `services/bridge/` relayer, root poster, refund attester (TypeScript) · `services/indexer/` event indexer (TypeScript, SQLite) · `apps/frontend/` web app (React, Vite) · `examples/groth16-soroban/` Groth16-on-Soroban reference · `scripts/` build, deploy, mutation, e2e · `docs/` (`spec.md` formats, `versions.md` pins, `history/hackathon/` kept as written). `deployments.json` (root) holds the addresses the code reads. Cross-cutting scopes: `docs`, `ci`, `repo`.

## Stack and commands

- Install: `npm install`; once, the browser prover files: `bash scripts/build/stage-zk.sh`
- Run: `npm start` (site on :5173, relayer on :8788, indexer on :8790)
- Test: `npm test` (frontend), `npm run test:ethereum`, `npm run test:stellar`, `npm test` in `services/bridge`, `npm run test:indexer`, `npm run test:groth16-example`, `node scripts/circuits/mutate.mjs`
- All CI checks, from the root: `scripts/ci.sh "<PR title>"` (skips, and names, a component whose toolchain is missing)

## Rules

### Language

Everything in the repo is in **English**: code, comments, commits, docs, PRs. Talking to the user is always in **French**.

### Commits

[Conventional Commits](https://www.conventionalcommits.org/), enforced by `.githooks/commit-msg`: `<type>(<scope>): <subject>`, types `feat fix docs style refactor perf test build ci chore revert`, imperative lowercase subject, no trailing period, 72 characters max. One logical change per commit; every commit builds. Never `--no-verify`: if a hook blocks by mistake, tell the user.

### Branches and pull requests

**Never commit or push to `main`** or to a `feature/` branch (hooks block it). Each roadmap milestone has a `feature/<name>` branch; each task branches from it (`<type>/<name>-<task>`), returns by a squash-merged PR, and the feature reaches `main` in one reviewed squash. Work outside a milestone: `<type>/<topic>` from `main`. Full rules: [`docs/agents/branches.md`](docs/agents/branches.md).

**CI.** Every PR must pass the `ci` check before merging. Never disable a job, skip a test or loosen a lint rule to make it pass; fix the cause or tell the user.

### Process level

**light**: one task branch and one PR per roadmap task (a task too big for one session is split into tasks sharing its branch; the last opens the PR). A separate review is required for PRs touching secrets, the relayer, transactions, circuits or smart contracts, or over about 300 lines, and always for a feature → `main` PR. Review comments do not block the merge; blocking findings must be fixed.

### Crunch mode

Crunch starts **2026-12-27 00:00 Europe/Paris**, merge freeze **2026-12-30 18:00**, sprint ends **2026-12-30 23:59**. Check `date` at the start of every session.
- **Crunch:** no new features or refactoring; only beta-breaking fixes, deliverables, evidence and docs, on small `hotfix/<topic>` PRs. Non-blocking comments get "Deferred until after the sprint".
- **Freeze:** nothing is merged unless the user asks for that specific change.

### Always

- No secret in code, tests, docs, comments, commits or logs: env vars only, listed in `.env.example`. If one is committed or exposed, stop and tell the user at once.
- Comments explain why; no commented-out code or vague `TODO`; public functions have a docstring.
- Docs change in the same PR as the code (`docs/agents/docs.md`).
- No scratch files, dead code or template leftovers.
