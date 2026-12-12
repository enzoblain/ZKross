#!/usr/bin/env bash
# Runs on this machine the checks of .github/workflows/ci.yml, so a pull
# request can be checked before it is pushed. GitHub still runs the workflow on
# every pull request; this script does not replace it.
#
# Usage: scripts/ci.sh [--all] [title]
#   --all  also run the slow jobs: the Groth16 on Soroban example and the
#          circuit mutation check (needs circom 2.2.3 and the SPP tree under
#          $ZKROSS_BUILD/spp, see README "Development")
#   title  the pull request's title, checked as the pr-title job does
#
# Exits non-zero on the first check that fails. A component whose toolchain is
# not installed is skipped and named at the end: the CI still runs it.
set -euo pipefail

root="$(git rev-parse --show-toplevel)"
cd "$root"

all=0
if [ "${1:-}" = "--all" ]; then
    all=1
    shift
fi

skipped=()
step() { printf '\n==> %s\n' "$1"; }
have() {
    if command -v "$1" >/dev/null 2>&1; then
        return 0
    fi
    echo "$1 is not installed ($2): skipping." >&2
    skipped+=("$3")
    return 1
}

if [ "$#" -gt 0 ]; then
    step "Pull request title"
    title="$1"
    types='feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert'
    if ! printf '%s\n' "$title" | grep -Eq "^($types)(\([a-z0-9._/-]+\))?!?: [^A-Z].*[^.]$"; then
        echo "The title must follow Conventional Commits: <type>(<scope>): <lowercase subject without trailing period>" >&2
        exit 1
    fi
    if [ "${#title}" -gt 72 ]; then
        echo "The title is ${#title} characters long; keep it to 72 or fewer." >&2
        exit 1
    fi
fi

step "Secrets (gitleaks, whole history)"
if have gitleaks "brew install gitleaks" secrets; then
    gitleaks git --redact --exit-code 1 .
fi

step "Install the npm workspace"
npm ci
# npm 11.10 and later skip install scripts unless allowed: fetch the native
# SQLite module the indexer needs, as its own install script does on the
# CI's npm.
(cd node_modules/better-sqlite3 && { npx --no-install prebuild-install || npx --no-install node-gyp rebuild --release; })

step "Site: lint, types, tests, build"
npm run lint --workspace=apps/frontend
(cd apps/frontend && npx tsc -b)
npm test --workspace=apps/frontend
npm run build --workspace=apps/frontend

# Throwaway keys made here, as in the CI: the tests never touch a network or
# real keys.
step "Bridge service: relayer tests"
(
    cd services/bridge
    STELLAR_RELAYER_SECRET="$(node -e "console.log(require('@stellar/stellar-sdk').Keypair.random().secret())")"
    SEPOLIA_RELAYER_KEY="0x$(openssl rand -hex 32)"
    export STELLAR_RELAYER_SECRET SEPOLIA_RELAYER_KEY
    npm test
)

step "Indexer: types, tests on recorded data"
npm run typecheck --workspace=services/indexer
npm test --workspace=services/indexer

step "Ethereum contracts: forge test"
if have forge "foundryup" ethereum; then
    (cd contracts/ethereum && forge test)
fi

step "Stellar contracts: fmt, clippy, cargo test -p pool-gvk"
if have cargo "rustup" stellar; then
    npm run lint:stellar
    npm run test:stellar
fi

if [ "$all" -eq 1 ]; then
    step "Groth16 on Soroban example: encoder, contract, page"
    if have circom "docs/versions.md" groth16-example && have stellar "docs/versions.md" groth16-example; then
        (
            cd examples/groth16-soroban
            npm ci
            npm run setup
            npm test
            npm run lint
            npm run build
            cd contract
            cargo fmt --check
            cargo clippy --all-targets --locked -- -D warnings
            cargo test --locked
            stellar contract build --locked
        )
    fi

    step "Circuits: mutation tests"
    if have circom "docs/versions.md" circuits; then
        node scripts/circuits/mutate.mjs
        git diff --exit-code scripts/circuits/mutation-report.md
    fi
else
    skipped+=("groth16-example and circuits (run with --all)")
fi

if [ "${#skipped[@]}" -gt 0 ]; then
    printf '\nPassed, but not run here: %s. The CI runs them.\n' "${skipped[*]}"
else
    printf '\nAll checks passed.\n'
fi
