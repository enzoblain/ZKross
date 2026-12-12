//! zkross-prover for the browser: the library's commands through
//! wasm-bindgen. Requests and results are the CLI's JSON, as strings; errors
//! become JavaScript `Error`s carrying the full error chain.
//!
//! `adminKey` and `decrypt` serve the Admin page, which keeps the pasted view
//! key in memory only and never sends or stores it.

use wasm_bindgen::prelude::*;

fn to_js(result: anyhow::Result<serde_json::Value>) -> Result<String, JsError> {
    result
        .map(|v| v.to_string())
        .map_err(|e| JsError::new(&format!("{e:#}")))
}

/// Inputs for `policy_tx_2_2_gvk_T` (see `zkross_prover::build_transact`).
#[wasm_bindgen(js_name = buildTransact)]
pub fn build_transact(req: &str) -> Result<String, JsError> {
    to_js(zkross_prover::build_transact(req))
}

/// Inputs for `bridge_out` (see `zkross_prover::build_bridge_out`).
#[wasm_bindgen(js_name = buildBridgeOut)]
pub fn build_bridge_out(req: &str) -> Result<String, JsError> {
    to_js(zkross_prover::build_bridge_out(req))
}

/// Inputs for `bridge_in` (see `zkross_prover::build_bridge_in`).
#[wasm_bindgen(js_name = buildBridgeIn)]
pub fn build_bridge_in(req: &str) -> Result<String, JsError> {
    to_js(zkross_prover::build_bridge_in(req))
}

/// Proves a `build*` result with the circuit's proving key, witness graph and
/// R1CS.
#[wasm_bindgen]
pub fn prove(req: &str, pk: &[u8], graph: &[u8], r1cs: &[u8]) -> Result<String, JsError> {
    to_js(zkross_prover::prove(req, pk, graph, r1cs))
}

/// A note public key from its private key.
#[wasm_bindgen]
pub fn pubkey(sk: &str) -> Result<String, JsError> {
    to_js(zkross_prover::pubkey_of(sk))
}

/// A note commitment.
#[wasm_bindgen]
pub fn commitment(amount: &str, pk: &str, blinding: &str) -> Result<String, JsError> {
    to_js(zkross_prover::commitment_of(amount, pk, blinding))
}

/// A note's nullifier at `leaf_index` (a decimal string).
#[wasm_bindgen]
pub fn nullifier(sk: &str, commitment: &str, leaf_index: &str) -> Result<String, JsError> {
    let index = leaf_index
        .parse::<u64>()
        .map_err(|_| JsError::new("leaf_index must be a number"))?;
    to_js(zkross_prover::nullifier_of(sk, commitment, index))
}

/// A bridge message `C` and its claim nullifier.
#[wasm_bindgen(js_name = bridgeMessage)]
pub fn bridge_message(req: &str) -> Result<String, JsError> {
    to_js(zkross_prover::bridge_message_of(req))
}

/// The root of a tree `{levels, leaves}`.
#[wasm_bindgen(js_name = treeRoot)]
pub fn tree_root(req: &str) -> Result<String, JsError> {
    to_js(zkross_prover::tree_root(req))
}

/// The X25519 note-delivery key pair derived from a wallet signature.
#[wasm_bindgen(js_name = encryptionKey)]
pub fn encryption_key(signature: &str) -> Result<String, JsError> {
    to_js(zkross_prover::encryption_key_of(signature))
}

/// Encrypts a note-delivery payload to an X25519 public key.
#[wasm_bindgen(js_name = encryptTo)]
pub fn encrypt_to(pk: &str, plaintext: &str) -> Result<String, JsError> {
    to_js(zkross_prover::encrypt_to(pk, plaintext))
}

/// Opens a note-delivery payload; `plaintext` is null when it is not ours.
#[wasm_bindgen(js_name = decryptFrom)]
pub fn decrypt_from(sk: &str, data: &str) -> Result<String, JsError> {
    to_js(zkross_prover::decrypt_from(sk, data))
}

/// The admin's Global View Key `D` for a private scalar.
#[wasm_bindgen(js_name = adminKey)]
pub fn admin_key(d_priv: &str) -> Result<String, JsError> {
    to_js(zkross_prover::admin_key_of(d_priv))
}

/// Admin decryption of GVK ciphertexts.
#[wasm_bindgen]
pub fn decrypt(req: &str) -> Result<String, JsError> {
    to_js(zkross_prover::decrypt(req))
}
