#!/usr/bin/env bash
# Mirrors spp/ into $ZKROSS_BUILD/spp (default ~/zkross-build/spp), so the
# circuit and contract builds write their large target/ outside the checkout,
# and seeds its testdata/ with the committed keys: SPP's testnet keys and our
# bridge keys, so the circuit compiler never regenerates a key that already
# exists (a new key would no longer match the deployed verifiers).
# Prints the mirror's path. Used by stage-zk.sh and deploy-stellar.sh.
#
# Usage: bash scripts/build/sync-spp.sh
set -euo pipefail
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
BUILD="${ZKROSS_BUILD:-$HOME/zkross-build}"
mkdir -p "$BUILD/spp/testdata"
rsync -a --delete --exclude target --exclude testdata --exclude circuits/src/circomlib "$REPO/spp/" "$BUILD/spp/"
cp -n "$BUILD/spp/deployments/testnet/circuit_keys/"*.{bin,json} "$BUILD/spp/testdata/" 2>/dev/null || true
if [ -d "$REPO/spp/deployments/zkross/circuit_keys" ]; then
  cp -n "$REPO/spp/deployments/zkross/circuit_keys/"* "$BUILD/spp/testdata/" 2>/dev/null || true
fi
echo "$BUILD/spp"
