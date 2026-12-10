# Groth16 on Soroban

A minimal, self-contained example of verifying a [Circom](https://docs.circom.io/) /
[snarkjs](https://github.com/iden3/snarkjs) Groth16 proof in a Soroban smart contract on
Stellar testnet, with the proof made in the browser and the transaction signed by
[Freighter](https://freighter.app).

It is extracted from [ZKross](../../README.md), which verifies Groth16 proofs on Soroban
for a private USDC bridge. **Testnet only**: the keys come from a single-party setup, so
whoever ran it could forge proofs.

## What it proves

`circuit/multiplier.circom`: "I know `a` and `b`, neither equal to 1, such that
`a · b = c`", for a public product `c` and a public `tag`. The factors stay private.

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

The contract (`contract/src/lib.rs`) has four entry points:

| Function | What it does |
|---|---|
| `__constructor(vk)` | Stores the verification key once, at deployment. It can never be replaced. |
| `verify(proof, public_inputs) -> bool` | Checks the proof. Read-only: call it by simulation, with no signature and no fee. |
| `record(sender, proof, public_inputs)` | Checks the proof, requires `sender`'s signature and stores the statement once (a second call fails with `AlreadyRecorded`). |
| `recorded_by(public_inputs)` | Returns who recorded a statement, if anyone did. |

`public_inputs` is a `Vec<U256>` in the order snarkjs writes `public.json`: Circom outputs
first, then public inputs. Here that is `[c, tag]`.

## Layout

```
circuit/multiplier.circom   The circuit
scripts/setup.sh            Compiles the circuit and runs the setup into build/ (not committed)
scripts/encode-vk.mjs       Encodes build/verification_key.json into build/vk.json, the deploy argument
scripts/prove.mjs           Proves in Node and prints the Stellar CLI arguments
scripts/fixtures.mjs        Copies a key and proof from build/ into contract/fixtures/, as test vectors
src/encode.mjs              snarkjs JSON -> Soroban bytes (shared by Node, tests and the page)
src/scval.mjs               Encoded values -> Soroban contract arguments for stellar-sdk
web/                        The browser page (Vite)
contract/                   The Soroban contract, its tests and their fixtures
test/                       Encoder tests (node --test)
```

The keys are not committed: `npm run setup` makes new ones in `build/` on every run, and
you deploy your own contract with them. `contract/fixtures/` keeps one key and one proof
(snarkjs JSON and Soroban encoding) so the contract tests run without Circom.

## Prerequisites

| Tool | Version used | Needed for |
|---|---|---|
| Node.js | 20.19 or later | proving, the page, the encoder tests |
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
cd contract && cargo test && cd ..         # contract: valid proof, tampering, input >= r, replay, auth, cost
cd contract && stellar contract build && cd ..
```

`stellar contract build` writes
`contract/target/wasm32v1-none/release/groth16_verifier_example.wasm` (about 8 KB).
`cargo test -- --nocapture verification_fits_the_budget` prints the cost of one
verification: about 26M CPU instructions out of Soroban's 100M per transaction.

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

## A deployed instance

The fixture key (`contract/fixtures/vk.json`) is deployed on testnet as
[`CB676PLWPOC6T7XVZY2YTOECQGJCTAOCW6H3Y6K6RKAHFPFA75RVKSUD`](https://stellar.expert/explorer/testnet/contract/CB676PLWPOC6T7XVZY2YTOECQGJCTAOCW6H3Y6K6RKAHFPFA75RVKSUD).
Its proving key is not published, so new proofs need your own deployment, but the fixture
proof verifies against it with no setup at all:

```sh
stellar contract invoke --id CB676PLWPOC6T7XVZY2YTOECQGJCTAOCW6H3Y6K6RKAHFPFA75RVKSUD \
  --source demo --network testnet --send=no -- verify \
  --proof "$(node -p 'JSON.stringify(require("./contract/fixtures/proof.json").proof)')" \
  --public_inputs '["33","42"]'
```

| Step | Transaction |
|---|---|
| Deploy with the key | [`4ad7b1f4…`](https://stellar.expert/explorer/testnet/tx/4ad7b1f4444e57b293201ecdb36a1eb9469f04a1fe3c82f969de65c0bb931278) |
| `verify`, sent as a transaction | [`2f2f9a09…`](https://stellar.expert/explorer/testnet/tx/2f2f9a09e0f7e3dfce2e3f2b4ed7697dfc771dfd6d5559ede82e6875ca29161c) |
| `record` from the Stellar CLI, `[33, 42]` | [`502fc40d…`](https://stellar.expert/explorer/testnet/tx/502fc40d27f75d5e65f73fd366b1df845f152663a815966b20c740b74145b056) |
| `record` through `src/scval.mjs` and stellar-sdk, `[35, 9]` | [`55eef64e…`](https://stellar.expert/explorer/testnet/tx/55eef64e37729b1074a98d35dd45621bbbf8abeb3847eee9bcae5d1f4d5eb3d1) |

Following this README from step 1 with fresh keys gave
[`CAXZFT62…`](https://stellar.expert/explorer/testnet/contract/CAXZFT62EUC5R6G6RYP5NO3APBVMUMHGEEZN5OCWSCSAPLUTZIX6RLWQ)
([deploy](https://stellar.expert/explorer/testnet/tx/156daec32777ed4f53051533b71ac2b42065f4e9f341173eba719b978b8dc511),
[`record` of `[36, 7]`](https://stellar.expert/explorer/testnet/tx/426119ecff49359e418ecd2190758c8ffd27645017ace741c424c401dbdef5c7)).

## Encoding: where proofs usually break

Soroban's BN254 host functions take the same layout as the Ethereum precompiles, all
big-endian:

| Value | Bytes | Layout |
|---|---|---|
| Field element | 32 | big-endian integer |
| G1 point (`A`, `C`, `alpha`, `IC[i]`) | 64 | `x ‖ y` |
| G2 point (`B`, `beta`, `gamma`, `delta`) | 128 | `x.c1 ‖ x.c0 ‖ y.c1 ‖ y.c0`, imaginary part **first** |

snarkjs JSON stores each G2 coordinate as `[c0, c1]`, real part first, so
`src/encode.mjs` swaps them. Getting this wrong gives an `InvalidProof` with no other hint.

Three checks matter in the contract:

- **Public inputs must be below the scalar field size `r`.** `Bn254Fr::from(U256)` reduces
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

- `record` does not bind the proof to `sender`: someone who sees a pending transaction can
  submit the same proof first. A real application puts the caller (or a hash of it) in a
  public input that the circuit constrains.
- A recorded statement lives for about 30 days of ledgers, then must be extended
  (`extend_ttl`) or it expires, as all Soroban storage does.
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
