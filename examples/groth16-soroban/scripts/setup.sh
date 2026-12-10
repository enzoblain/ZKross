#!/usr/bin/env bash
# Compiles the circuit and runs a single-party Groth16 setup.
#
# The powers of tau are generated locally instead of downloaded, so the
# example needs no network. A single-party setup is fine for a testnet demo
# and never for real value: whoever ran it can forge proofs.
#
# Outputs, in build/ (not committed: every run makes new keys):
#   build/multiplier.wasm         witness generator, used by the prover
#   build/multiplier_final.zkey   proving key
#   build/verification_key.json   verification key (snarkjs JSON)
#   build/vk.json                 the same key encoded for the contract constructor
set -euo pipefail

cd "$(dirname "$0")/.."
snarkjs="node_modules/.bin/snarkjs"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir -p build

circom circuit/multiplier.circom --r1cs --wasm -o "$work"

# 2^8 constraints are plenty for this circuit (about 135); bigger circuits need a bigger power.
"$snarkjs" powersoftau new bn128 8 "$work/pot_0.ptau"
"$snarkjs" powersoftau contribute "$work/pot_0.ptau" "$work/pot_1.ptau" \
  --name="example" -e="$(openssl rand -hex 32)"
"$snarkjs" powersoftau prepare phase2 "$work/pot_1.ptau" "$work/pot_final.ptau"

"$snarkjs" groth16 setup "$work/multiplier.r1cs" "$work/pot_final.ptau" "$work/multiplier_0.zkey"
"$snarkjs" zkey contribute "$work/multiplier_0.zkey" build/multiplier_final.zkey \
  --name="example" -e="$(openssl rand -hex 32)"
"$snarkjs" zkey export verificationkey build/multiplier_final.zkey build/verification_key.json

cp "$work/multiplier_js/multiplier.wasm" build/multiplier.wasm
node scripts/encode-vk.mjs
echo "Setup done: new keys in build/. Run 'npm run prove' next."
