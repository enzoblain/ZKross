# Documentation

Read when your task changes behavior, setup, architecture, environment variables, folders or a public API, or edits the README. Docs are updated **in the same pull request as the change**; a PR that changes behavior without its docs is incomplete and the reviewer flags it.

| If your change... | Update |
|---|---|
| adds or changes a user-facing feature | README: *The solution*, *How it works*, *Using the app*; `docs/user-guide.md` |
| changes the architecture, a component or a data flow | README: *Architecture*, and `docs/architecture.md` |
| changes setup, commands, dependencies or prerequisites | README: *Getting started*, *Development*, the commands in `CLAUDE.md`, and `scripts/ci.sh` if it is a check |
| adds or renames an environment variable | `.env.example` |
| adds, moves or removes a top-level folder | README: *Project structure* |
| changes a public function, API route or contract interface | its docstring, and `docs/api.md` if it exists |
| changes a format, encoding, nullifier or bridge message | `docs/spec.md`, with its test vectors |
| changes a pinned tool or the SPP commit | `docs/versions.md` |
| deploys or redeploys a contract | `deployments.json`, and README: *Deployed contracts* |
| changes a service, its settings or its health route | `docs/operations.md` |
| changes the trust model, a threat or a mitigation | README: *Security*, and `docs/security/threat-model.md` |
| finishes or drops a planned item | `docs/roadmap.md` |

- English, professional tone, no secrets, nothing the code does not actually do; never describe a feature before it works.
- Docs go in the same commit or in a `docs(<scope>): ...` commit on the same branch; architecture notes that do not fit the README go in `docs/`, diagrams in Mermaid.

## README structure

Keep these sections, in this order:

1. Title, one-line pitch, badges, short description, testnet warning, links to the beta, the user guide and the Groth16 reference.
2. **Status**: where the project stands and the current sprint, with a link to the roadmap.
3. **The problem**, **The solution** (comparison table and use cases).
4. **How it works**: the idea, a transfer step by step (Mermaid), key concepts.
5. **Using the app**: pages and a first transfer.
6. **Architecture**: Mermaid diagram, layer table, decimals, **Deployed contracts**.
7. **Security**: hidden, still public, trust assumptions, links to the threat model and the hardening report.
8. **Getting started**: prerequisites, run everything, Windows, deploying (details in `docs/deployment.md`).
9. **Development**: hooks, test commands, end-to-end run, contributing.
10. **Project structure**: folder, role, language.
11. **Roadmap**, **History and acknowledgements** (the HackMeridian origin and its team, kept short), **License**.

Concise and factual: no marketing superlatives, no emoji in headings, no claim the code does not support. Hackathon documents stay in `docs/history/hackathon/` as they were written.
