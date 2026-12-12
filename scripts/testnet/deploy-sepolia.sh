#!/usr/bin/env bash
# Deploys ZKross on SEPOLIA (Circle's USDC, traceable GVK, paired with
# Stellar testnet) with the throwaway keys in .env, and records the
# addresses in deployments.json. Refuses any chain but Sepolia.
#
# Usage: bash scripts/testnet/deploy-sepolia.sh
# Needs Foundry, jq, and zkross-prover built in
# $ZKROSS_BUILD/prover-target/release (default ZKROSS_BUILD: ~/zkross-build),
# to derive the Global View Key from ZKROSS_GVK_PRIV.
set -euo pipefail
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
BUILD="${ZKROSS_BUILD:-$HOME/zkross-build}"
# shellcheck source=/dev/null
set -a; . "$REPO/.env"; set +a
RPC="${SEPOLIA_RPC_URL:-https://ethereum-sepolia-rpc.publicnode.com}"
[ "$(cast chain-id --rpc-url "$RPC")" = 11155111 ] || { echo "RPC is not Sepolia" >&2; exit 1; }

# Read by script/Deploy.s.sol. Assigned before export so a failing command
# stops the script (export would hide its status).
D=$("$BUILD/prover-target/release/zkross-prover" admin-key "$ZKROSS_GVK_PRIV")
ZKROSS_GVK_X=$(echo "$D" | jq -r .x)
ZKROSS_GVK_Y=$(echo "$D" | jq -r .y)
ZKROSS_TOKEN=$(jq -r .sepolia.usdc.address "$REPO/deployments.json")
ZKROSS_REMOTE_CHAIN_ID=$(jq -r .stellarTestnet.chainId "$REPO/deployments.json")
export ZKROSS_GVK_X ZKROSS_GVK_Y ZKROSS_TOKEN ZKROSS_REMOTE_CHAIN_ID
export ZKROSS_ROOT_POSTER=$SEPOLIA_POSTER_ADDRESS ZKROSS_ATTESTER=$ZKROSS_ATTESTER_ADDRESS ZKROSS_ADMIN=$SEPOLIA_DEPLOYER_ADDRESS
export ZKROSS_MAX_DEPOSIT=10000000

cd "$REPO/contracts/ethereum"
# Sepolia now prices state creation (code, new accounts) far above forge's
# local simulation (about 1 590 gas per code byte): the gas limits get an 8x
# margin (only used gas is paid). Fees: Sepolia's base fee is a few wei, so a
# 0.01 gwei tip is plenty; forge would otherwise tip 1 gwei.
forge script script/Deploy.s.sol:Deploy --rpc-url "$RPC" --private-key "$SEPOLIA_DEPLOYER_KEY" --broadcast --slow \
  --gas-estimate-multiplier 800 --priority-gas-price 10000000 --with-gas-price 50000000
node -e '
const fs = require("fs");
const d = JSON.parse(fs.readFileSync(process.argv[1]));
const s = JSON.parse(fs.readFileSync(process.argv[2]));
d.sepolia.zkross = { pool: s.pool, token: s.token, deployBlock: s.deployBlock, transactVerifier: s.transactVerifier,
                     bridgeOutVerifier: s.bridgeOutVerifier, bridgeInVerifier: s.bridgeInVerifier };
fs.writeFileSync(process.argv[1], JSON.stringify(d, null, 2) + "\n");
console.log(JSON.stringify(d.sepolia, null, 2));
' "$REPO/deployments.json" deploy-out/11155111.json
