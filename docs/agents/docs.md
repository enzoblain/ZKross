# Documentation

Read when your task changes behavior, setup, architecture, environment variables, folders or a public API, or edits the README. Docs are updated **in the same pull request as the change**; a PR that changes behavior without its docs is incomplete and the reviewer flags it.

| If your change... | Update |
|---|---|
| adds or changes a user-facing feature | README: *Using the app*, *How it works* |
| changes the architecture, a component or a data flow | README: *Architecture*, and `docs/architecture.md` |
| changes setup, commands, dependencies or prerequisites | README: *Getting started*, and the commands in `CLAUDE.md` |
| adds or renames an environment variable | `.env.example` |
| adds, moves or removes a top-level folder | README: *Project structure* |
| changes a public function, API route or contract interface | its docstring, and `docs/api.md` if it exists |
| changes a format, encoding, nullifier or bridge message | `SPEC.md`, with its test vectors |
| changes a pinned tool or the SPP commit | `VERSIONS.md` |
| deploys or redeploys a contract | `deployments.json`, and README: *Deployed contracts* |
| finishes or drops a planned item | `docs/roadmap.md` |

- English, professional tone, no secrets, nothing the code does not actually do; never describe a feature before it works.
- Docs go in the same commit or in a `docs(<scope>): ...` commit on the same branch; architecture notes that do not fit the README go in `docs/`, diagrams in Mermaid.

## README structure

The README already exists; keep its sections and order:

1. Title and one-line pitch, testnet warning.
2. **Why ZKross**, **Use cases**.
3. **How it works**: the idea, a transfer step by step (Mermaid), key concepts.
4. **Using the app**: pages and a first transfer.
5. **Privacy model**: hidden, still public, trust assumptions.
6. **Architecture**: Mermaid diagram and layer table.
7. **Deployed contracts**.
8. **Getting started**, **Deploying for free**, **Testing**.
9. **Repository layout**.
10. **Team and acknowledgements**, **License**.

Concise and factual: no marketing superlatives, no emoji in headings, no claim the code does not support.
