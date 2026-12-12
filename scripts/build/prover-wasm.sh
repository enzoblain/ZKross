#!/usr/bin/env bash
# Builds zkross-prover for the browser (prover/wasm) and writes the
# wasm-bindgen output to $1 (default: $ZKROSS_BUILD/prover-wasm). Needs the
# wasm32-unknown-unknown target and wasm-bindgen-cli 0.2.128 (SPP's pin).
# Prints the output folder.
#
# Usage: bash scripts/build/prover-wasm.sh [out dir]
set -euo pipefail
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
BUILD="${ZKROSS_BUILD:-$HOME/zkross-build}"
OUT="${1:-$BUILD/prover-wasm}"
export CARGO_TARGET_DIR="$BUILD/prover-wasm-target"
cd "$REPO/prover/wasm"
# Apple's system ar can emit an empty archive for WebAssembly C objects
# (SQLite then fails to link: "undefined symbol: sqlite3_vfs_register").
# Prefer Homebrew's LLVM when it is installed, else the llvm-ar that rustup
# ships with llvm-tools (rustup component add llvm-tools).
if [ "$(uname -s)" = Darwin ]; then
  if [ -x /opt/homebrew/opt/llvm/bin/llvm-ar ]; then
    export AR_wasm32_unknown_unknown="${AR_wasm32_unknown_unknown:-/opt/homebrew/opt/llvm/bin/llvm-ar}"
    export CC_wasm32_unknown_unknown="${CC_wasm32_unknown_unknown:-/opt/homebrew/opt/llvm/bin/clang}"
  else
    RUSTUP_AR="$(rustc --print sysroot)/lib/rustlib/$(rustc -vV | sed -n 's/^host: //p')/bin/llvm-ar"
    [ -x "$RUSTUP_AR" ] || { echo "macOS needs llvm-ar: rustup component add llvm-tools (or brew install llvm)" >&2; exit 1; }
    export AR_wasm32_unknown_unknown="${AR_wasm32_unknown_unknown:-$RUSTUP_AR}"
  fi
fi
"${CARGO:-cargo}" build --locked --release --target wasm32-unknown-unknown
mkdir -p "$OUT"
"${WASM_BINDGEN:-wasm-bindgen}" --target web --out-dir "$OUT" "$CARGO_TARGET_DIR/wasm32-unknown-unknown/release/zkross_prover_wasm.wasm"
echo "$OUT"
