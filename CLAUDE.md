# ZKross

A private USDC bridge between Stellar and Ethereum, auditable through a Global View Key, built on Nethermind's Stellar Private Payments (SPP). **Testnet only.**

Born at HackMeridian 2026; now in a Stellar Instawards sprint (December 1 to 30, 2026) whose deliverables are the roadmap: event indexer, security hardening, public beta and a "Groth16 on Soroban" reference.

## Project context

- **Project note** (Obsidian vault, in French): `/Users/enzoblain/Obsidian/Projets/ZKross/Projet.md`. Scope, plan, risks, decision log. When your work decides something about scope, stack, architecture or way of working, add a French line to its decision log (`- YYYY-MM-DD — décision — raison`, with the PR number) and update the part of the plan it changes. It is outside the repository: nothing to commit.
- **Roadmap**: [`docs/roadmap.md`](docs/roadmap.md), the task breakdown. Work only on your task; update its row in your own pull request.
- **Detailed rules**, read only when your task needs them:

| Read | When your task... |
|---|---|
| [`docs/agents/zk-bridge.md`](docs/agents/zk-bridge.md) | touches circuits, contracts, the prover, services, encodings, the token or deployments |
| [`docs/agents/secrets.md`](docs/agents/secrets.md) | touches config, environment variables, keys, wallets, the relayer, CORS or frontend variables |
| [`docs/agents/docs.md`](docs/agents/docs.md) | changes behavior, setup, architecture, env vars, folders, formats or a public API (it says which doc to update), or edits the README |
| [`docs/agents/hygiene.md`](docs/agents/hygiene.md) | adds files, dependencies or folders, or before opening a pull request |
| [`docs/agents/review.md`](docs/agents/review.md) | is a review, or needs one |
| [`docs/agents/branches.md`](docs/agents/branches.md) | creates a branch, opens a pull request or merges |

## One task per session

- A session handles **exactly one task**: a roadmap row, a review or an audit. A session started by the pilot (`/pilot`) has its task confirmed; otherwise propose the next ⬜ task whose dependencies are ✅ and wait for confirmation.
- Read this file, the project note, the roadmap, and only what the task needs.
- Work outside the task (another feature, a bug elsewhere) goes to a new session: say so and hand it off. Review fixes for this task are part of it.
- **End** once the pull request is open and its checks have run; do not start the next task. Report: PR number, CI result, what was done, how it was tested, anything uncertain. Without the pilot, suggest `/pilot` for the next task.
- Nothing lives only in the conversation: what the next session needs goes in the PR body, the roadmap row or the decision log.
- Parallel sessions on one machine each use their own git worktree.

## Stack and commands

Repository layout (commit scope = top folder): `spp/` SPP subtree with our circuits and Soroban bridge (Circom, Rust) · `contracts/ethereum/` Foundry pool and verifiers (Solidity) · `prover/` browser prover (Rust → WebAssembly) · `services/bridge/` relayer, root poster, refund attester (TypeScript) · `services/indexer/` persistent event indexer (TypeScript, SQLite) · `apps/frontend/` web app (React, Vite) · `examples/groth16-soroban/` standalone Groth16-on-Soroban reference (Circom, Rust, JS) · `scripts/` build, deploy, circuit mutation and end-to-end scripts. Transversal scopes: `docs`, `ci`, `repo`.

- Install: `npm install`; once, the browser prover files: `bash scripts/build/stage-zk.sh`
- Run: `npm start` (site on :5173, relayer on :8788)
- Test: `npm test` (frontend), `npm run test:ethereum`, `npm run test:stellar`, `npm test` in `services/bridge`, `npm run test:indexer`, `npm run test:groth16-example`, `node scripts/circuits/mutate.mjs` (circuit mutations)

## Rules

### Language

Everything in the repository is in **English**: code, identifiers, comments, commits, docs, README, issues, pull requests. Talking to the user (chat, questions, reports) is always in **French**.

### Commits

[Conventional Commits](https://www.conventionalcommits.org/), enforced by `.githooks/commit-msg`: `<type>(<scope>): <subject>`, types `feat fix docs style refactor perf test build ci chore revert`, imperative lowercase subject, no trailing period, 72 characters max. One logical change per commit; every commit builds. Never `--no-verify`: if a hook blocks by mistake, tell the user.

### Branches and pull requests

**Never commit or push to `main`** or to a `feature/` branch (the hooks block it). Work is organised by feature: each roadmap milestone has a `feature/<name>` branch; each task branches from it (`<type>/<name>-<task>`), comes back by a squash-merged pull request, and the feature reaches `main` in one reviewed squash once finished. Full rules: [`docs/agents/branches.md`](docs/agents/branches.md), read before branching or merging.

**CI.** Every pull request must pass the `ci` check before merging. Never disable a job, skip a test or loosen a lint rule to make it pass; fix the cause or tell the user.

### Process level

This project runs at the **light** level: one task branch and one pull request per roadmap task (a task too big for one session is split into tasks sharing its branch; the last one opens the PR). A separate review is required for PRs touching secrets, the relayer, transactions, circuits or smart contracts, or changing more than about 300 lines, and always for a feature → `main` PR. Review comments do not block the merge; blocking findings must be fixed.

### Crunch mode

Crunch mode starts at **2026-12-27 00:00 Europe/Paris**, the merge freeze at **2026-12-30 18:00 Europe/Paris**, the sprint ends **2026-12-30 23:59 Europe/Paris**. Check `date` at the start of every session.
- **Crunch:** no new features or refactoring; only beta-breaking fixes, deliverables, evidence and docs, on small `hotfix/<topic>` PRs. Non-blocking review comments get "Deferred until after the sprint".
- **Freeze:** nothing is merged unless the user asks for that specific change.

### Always

- No secret in code, tests, docs, comments, commits or logs: environment variables only, listed in `.env.example`. If one is committed or exposed, stop and tell the user at once.
- Docs change in the same pull request as the code (`docs/agents/docs.md`); comments, hygiene: `docs/agents/hygiene.md`.
