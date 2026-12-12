# Groth16 on Soroban

A minimal, self-contained example of verifying a [Circom](https://docs.circom.io/) /
[snarkjs](https://github.com/iden3/snarkjs) Groth16 proof in a Soroban smart contract on
Stellar testnet, with the proof made in the browser and the transaction signed by
[Freighter](https://freighter.app).

It is extracted from [ZKross](../../README.md), which verifies Groth16 proofs on Soroban
for a private USDC bridge. **Testnet only**: the keys come from a single-party setup, so
whoever ran it could forge proofs.

It is also published on its own, with its own CI, as
[enzoblain/Groth16-Soroban](https://github.com/enzoblain/Groth16-Soroban). That repository
is the one to clone; this folder is the copy ZKross tests in its own CI.

## What it proves

`circuit/multiplier.circom`: "I know `a` and `b`, both below 2⁶⁴ and neither equal to 1,
such that `a · b = c`", for a public product `c` and a public `tag`. The factors stay
private.

The range checks are what make this a statement at all. Circuits compute modulo the BN254
scalar field size `r`, where every `c` has a "factorisation" `a = 2`, `b = c / 2 mod r`.
With both factors below 2⁶⁴, `a · b` cannot wrap around `r`, so it is an ordinary integer
product and the proof shows real knowledge of its factors. Any circuit that means integer
arithmetic needs such checks.

```mermaid
flowchart LR
    C[multiplier.circom] -->|npm run setup: circom + snarkjs| K[wasm, zkey, verification key]
    K -->|snarkjs fullProve, in the browser| P[proof.json + public signals]
    P -->|src/encode.mjs| E[Soroban byte layout]
    K -->|src/encode.mjs| V[VerificationKey struct]
    V -->|stellar contract deploy| S[Soroban contract]
    E -->|verify: simulation| S
    E -->|record: signed with Freighter| S
```

The contract (`contract/src/lib.rs`) has five entry points:

| Function | What it does |
|---|---|
| `__constructor(vk)` | Stores the verification key once, at deployment. It can never be replaced. |
| `verification_key() -> VerificationKey` | Returns the stored key, to check which key a deployed contract uses. |
| `verify(proof, public_inputs) -> bool` | Checks the proof. Read-only: call it by simulation, with no signature and no fee. |
| `record(sender, proof, public_inputs)` | Checks the proof, requires `sender`'s signature and stores the statement once (a second call fails with `AlreadyRecorded`). |
| `recorded_by(public_inputs) -> Option<Address>` | Returns who recorded a statement, if anyone did. |

`public_inputs` is a `Vec<U256>` in the order snarkjs writes `public.json`: Circom outputs
first, then public inputs. Here that is `[c, tag]`.

## Layout

```
circuit/multiplier.circom   The circuit
scripts/setup.sh            Compiles the circuit and runs the setup into build/ (not committed)
scripts/encode-vk.mjs       Encodes build/verification_key.json into build/vk.json, the deploy argument
scripts/prove.mjs           Proves in Node and prints the Stellar CLI arguments
scripts/cost.mjs            Simulates verify on testnet and prints the metered resources
scripts/fixtures.mjs        Copies a key and proof from build/ into contract/fixtures/, as test vectors
src/encode.mjs              snarkjs JSON -> Soroban bytes (shared by Node, tests and the page)
src/scval.mjs               Encoded values -> Soroban contract arguments for stellar-sdk
web/                        The browser page (Vite)
contract/                   The Soroban contract, its tests and their fixtures
test/                       Encoder tests (node --test)
eslint.config.js            Lint rules for the JavaScript (npm run lint)
```

The keys are not committed: `npm run setup` makes new ones in `build/` on every run, and
you deploy your own contract with them. `contract/fixtures/` keeps one key and one proof
(snarkjs JSON and Soroban encoding) so the contract tests run without Circom.

## Prerequisites

| Tool | Version used | Needed for |
|---|---|---|
| Node.js | 20.19, 22.13 or later | proving, the page, the encoder tests |
| Rust | 1.97.1 with the `wasm32v1-none` target (`contract/rust-toolchain.toml` installs it through rustup) | the contract |
| [Stellar CLI](https://developers.stellar.org/docs/tools/cli) | 28.1.0 | building and deploying the contract |
| [Circom](https://docs.circom.io/getting-started/installation/) | 2.2.3 | `npm run setup` (`cargo install --locked --git https://github.com/iden3/circom --tag v2.2.3 circom`) |
| [Freighter](https://freighter.app) | any, set to **Testnet** | signing `record` from the page |

All commands below run from this folder.

```sh
npm install
```

## 1. Set up, build and test

```sh
npm run setup                              # circuit + single-party setup into build/ (a few seconds)
npm test                                   # encoder: byte orders, field checks, a proof with the new keys
npm run lint                               # ESLint on the scripts, encoder, tests and page
cd contract && cargo test && cd ..         # contract: valid proof, tampering, input >= r, replay, auth, cost
cd contract && stellar contract build && cd ..
```

`stellar contract build` writes
`contract/target/wasm32v1-none/release/groth16_verifier_example.wasm` (about 8 KB).
`cargo test -- --nocapture verification_fits_the_budget` prints the cost of one
verification: about 26M CPU instructions (see [Resource costs](#resource-costs)).

`npm install` may print a warning about skipped install scripts (`fsevents`): ignore it.
Everything on this page was run from a fresh clone on a machine with no
build output: `npm install`, `npm run setup`, `npm test`, `cargo test`,
`stellar contract build`, `npm run prove` and `npm run build` all succeed as written.

## 2. Deploy on testnet

Create a throwaway testnet identity funded by Friendbot. The Stellar CLI keeps its key in
`~/.config/stellar`, outside this repository; never use a key that holds real funds.

```sh
stellar keys generate demo --network testnet --fund
stellar contract deploy \
  --wasm contract/target/wasm32v1-none/release/groth16_verifier_example.wasm \
  --source demo --network testnet \
  -- --vk-file-path build/vk.json
```

The last argument is the constructor's `vk`: `build/vk.json` is
`build/verification_key.json` encoded by `src/encode.mjs` at the end of `npm run setup`.
The command prints the contract ID (`C...`); the commands below call it `$CONTRACT`.

## 3. Prove and verify from the command line

```sh
npm run prove -- 3 11 42                   # a = 3, b = 11, tag = 42; prints --proof and --public_inputs
stellar contract invoke --id $CONTRACT --source demo --network testnet --send=no \
  -- verify --proof '<printed --proof JSON>' --public_inputs '["33","42"]'
```

`--send=no` only simulates the call: it prints `true`, or fails with `Error(Contract, #3)`
(`InvalidProof`) if you change `33` or `42`. To store the statement on chain, signed by
`demo`:

```sh
stellar contract invoke --id $CONTRACT --source demo --network testnet \
  -- record --sender demo --proof '<printed --proof JSON>' --public_inputs '["33","42"]'
stellar contract invoke --id $CONTRACT --source demo --network testnet --send=no \
  -- recorded_by --public_inputs '["33","42"]'
```

## 4. Prove in the browser and sign with Freighter

```sh
npm run dev                                # http://localhost:5173
```

1. Paste the contract ID (or open `http://localhost:5173/?contract=$CONTRACT`).
2. **Prove**: snarkjs runs `multiplier.wasm` and the zkey from `build/` in the page
   (under 100 ms). The factors never leave the browser.
3. **Verify (simulation, no wallet)**: simulates `verify` through the testnet RPC from a
   throwaway source account and prints the result.
4. **Record with Freighter**: builds a `record` call with your Freighter address as
   `sender`, lets the RPC simulation fill in the footprint, fees and auth, asks Freighter
   to sign, sends it and links the transaction. Fund the Freighter account with Friendbot
   first. Recording the same `[c, tag]` twice fails with `Error(Contract, #4)`.

`npm run build` writes a static site to `dist/`.

## Resource costs

Soroban meters every transaction against per-network limits. On testnet today
(`stellar network settings --network testnet`): 400M CPU instructions, 40 MiB of memory,
200 ledger entries read, 132 KB of transaction size. Older documentation quotes 100M
instructions; check the live values before you rely on a margin.

Measured for one `verify` of the fixture proof (2 public inputs):

| Measure | CPU instructions | Memory | Ledger bytes read / written | Minimum resource fee |
|---|---:|---:|---:|---:|
| Test host (`cargo test -- --nocapture verification_fits_the_budget`) | 26,307,773 (6.6% of 400M) | 302,321 bytes | n/a | n/a |
| Testnet simulation (`npm run cost -- $CONTRACT`) | 28,008,478 (7.0% of 400M) | not reported | 0 / 0 | 15,473 stroops (about 0.0015 XLM) |

- The test host runs the contract natively, so it leaves out WASM instantiation and
  execution overhead. The simulation is the figure to budget with; the host figure is a
  lower bound about 6% under it.
- The work is one `g1_msm` (for `vk_x`) and one 4-pair `pairing_check`. Only the first
  grows with the number of public inputs; the pairing does not.
- A read-only `verify` reads no ledger entry bytes that the simulation bills (the key is
  in the instance, which is in memory). `record` also writes one entry (the statement)
  and extends TTLs, so its fee is higher (not measured here).
- The contract is about 8 KB of WASM, far below the 131,072-byte limit.
- ZKross measures its own entrypoints the same way, in
  [`docs/security/resource-costs.md`](../../docs/security/resource-costs.md): a real
  Groth16 check there costs 42M to 66M instructions with its larger circuits.

Re-measure after any circuit or contract change; figures from a different circuit do not
carry over.

## A deployed instance

The fixture key (`contract/fixtures/vk.json`) is deployed on testnet as
[`CCIGYOTNDOOHKMK2F4OUEIDEAQQMAWLDM54URWBITPB677HFEMBOM3G2`](https://stellar.expert/explorer/testnet/contract/CCIGYOTNDOOHKMK2F4OUEIDEAQQMAWLDM54URWBITPB677HFEMBOM3G2),
by following this README from step 1. Its proving key is not published, so new proofs need
your own deployment, but the fixture proof verifies against it with no setup at all:

```sh
stellar contract invoke --id CCIGYOTNDOOHKMK2F4OUEIDEAQQMAWLDM54URWBITPB677HFEMBOM3G2 \
  --source demo --network testnet --send=no -- verify \
  --proof "$(node -p 'JSON.stringify(require("./contract/fixtures/proof.json").proof)')" \
  --public_inputs '["33","42"]'
```

| Step | Transaction |
|---|---|
| Upload the WASM, then deploy with the key | [`28993abc…`](https://stellar.expert/explorer/testnet/tx/28993abc2cdc9bb24942dc720937f305d24fef0b1b031186a1cfef1aa2973bb8), [`b982a290…`](https://stellar.expert/explorer/testnet/tx/b982a2909287e640ba15376f8433578156ba36e3a097ea56670f50ae3a0ce521) |
| `verify`, sent as a transaction | [`6c362c3f…`](https://stellar.expert/explorer/testnet/tx/6c362c3f3bfb38cadad6cc881caa73aead202c64012daf96732d432cc1307cc1) |
| `record` from the Stellar CLI, `[33, 42]` | [`e928b118…`](https://stellar.expert/explorer/testnet/tx/e928b118b42129c02390e6242f9d8c41479d2d1cd2bc85a0b2d055d9e838faf1) |
| `record` through `src/scval.mjs` and stellar-sdk, `[35, 9]` | [`bd61b942…`](https://stellar.expert/explorer/testnet/tx/bd61b942ac803105eb9aa9f63f473eecd753f4841aef58bec9812ca9ad95d9e3) |
| `stellar contract extend` of the instance | [`f1d3a240…`](https://stellar.expert/explorer/testnet/tx/f1d3a24084324ed2d8bc63fa0f7cf30fe105a5a5f5f930487cfa7f59d3e22b59) |

## Encoding: where proofs usually break

Soroban's BN254 host functions take the same layout as the Ethereum precompiles, all
big-endian:

| Value | Bytes | Layout |
|---|---|---|
| Field element | 32 | big-endian integer |
| G1 point (`A`, `C`, `alpha`, `IC[i]`) | 64 | `x ‖ y` |
| G2 point (`B`, `beta`, `gamma`, `delta`) | 128 | `x.c1 ‖ x.c0 ‖ y.c1 ‖ y.c0`, imaginary part **first** |

snarkjs JSON stores each G2 coordinate as `[c0, c1]`, real part first, so
`src/encode.mjs` swaps them. Getting this wrong gives an `InvalidProof` with no other hint,
or, if the swapped bytes are not a point on the curve, a host error: the BN254 host
functions trap on malformed points (a coordinate ≥ p, a point off the curve or outside the
subgroup) instead of returning, so the contract never gets to return `InvalidProof`
(`a_malformed_point_traps_instead_of_returning_invalid_proof`).

Three checks matter in the contract:

- **Public inputs must be below the scalar field size `r`.** `Bn254Fr::from_u256` reduces
  modulo `r` silently, so `c` and `c + r` would both verify with one proof. An
  application that keys anything on the inputs (nullifiers, recorded statements) would
  accept the same proof twice. The contract takes `U256` and rejects values `≥ r` before
  converting (`InputNotInField`, tested in `rejects_an_input_not_below_r`).
- **The number of public inputs must match the key** (`IC` has one point per input plus
  one).
- **Every public input must be constrained in the circuit.** A public input used in no
  constraint is not bound by the proof. `multiplier.circom` squares `tag` for that reason;
  `rejects_a_changed_tag` checks it.

`vk_x = IC[0] + Σ input[i] · IC[i+1]` is computed with one `g1_msm` instead of one
`g1_mul` and `g1_add` per input, which costs much less when there are many inputs.

## Limits of this example

- **Freighter signing was not exercised with the real extension.** The page's `record`
  flow is covered by the encoder and contract tests and by a `record` transaction
  built with the same `src/scval.mjs` and stellar-sdk code and signed with a keypair
  (see the table above), but no agent tested it against the Freighter browser extension
  itself. Try it on testnet and report what breaks.
- `record` does not bind the proof to `sender`: someone who sees a pending transaction can
  submit the same proof first. A real application puts the caller (or a hash of it) in a
  public input that the circuit constrains.
- Soroban storage expires. `record` extends its entry and the contract instance by about
  30 days, but a contract used only through `verify` (a simulation, which changes nothing)
  never does: its instance, which holds the key, is archived when its TTL runs out, and
  calls fail until it is restored. Extend it yourself, or restore it once archived:

  ```sh
  stellar contract extend --id $CONTRACT --source demo --network testnet \
    --ledgers-to-extend 535679 --durability persistent
  stellar contract restore --id $CONTRACT --source demo --network testnet
  ```
- The setup in `scripts/setup.sh` is single-party, made for testnet. A production circuit
  needs a multi-party ceremony.

## Changing the circuit

```sh
npm run setup      # new keys in build/
npm run prove      # a sample proof in build/
npm run fixtures   # copies both into contract/fixtures/ for the tests
```

Then update the contract tests to the new public inputs, and deploy a new contract: the
key is fixed at deployment.

## License

Apache-2.0, like ZKross. snarkjs is GPL-3.0; it is used as a library and not
redistributed here.
