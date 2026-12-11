//! zkross-prover: circuit inputs, hashes and Groth16 proofs for ZKross.
//!
//! Every hash is SPP's Poseidon2 in SPP's style and every format follows
//! docs/spec.md, so the results match the circuits and contracts deployed on both
//! chains. Proofs come from SPP's own witness calculator and Groth16 prover.
//!
//! The API takes and returns JSON (and circuit files as bytes) and does no
//! I/O, so the same code serves the CLI (`src/main.rs`), the browser
//! (`wasm/`) and the scripts that drive the CLI. Field elements are read as
//! `0x` hex or decimal and written as 32-byte big-endian `0x` hex.

mod commands;
mod field;
mod gvk;
mod hash;
mod inputs;
mod note_delivery;
mod proof;

use anyhow::{Context, Result};
use serde::de::DeserializeOwned;

pub use commands::{
    admin_key_of, bridge_message_of, commitment_of, nullifier_of, pubkey_of, tree_root,
};
pub use gvk::decrypt;
pub use inputs::{build_bridge_in, build_bridge_out, build_transact};
pub use note_delivery::{decrypt_from, encrypt_to, encryption_key_of};
pub use proof::prove;

/// Parses a JSON request.
fn parse_request<T: DeserializeOwned>(json: &str) -> Result<T> {
    serde_json::from_str(json).context("parse request")
}

#[cfg(test)]
mod tests {
    /// docs/spec.md's shared test vectors, also checked by the circuits and both
    /// chains' contracts.
    pub(crate) fn spec_vectors() -> serde_json::Value {
        serde_json::from_str(include_str!(
            "../../contracts/ethereum/test/fixtures/spec_vectors.json"
        ))
        .expect("spec vectors parse")
    }
}
