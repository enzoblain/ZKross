//! Groth16 proofs with SPP's witness calculator and prover.

use anyhow::{Context, Result, ensure};
use ark_bn254::Fr;
use ark_ff::PrimeField;
use serde_json::{Value, json};
use stellar_private_payments::zk::{prover::Prover, witness::WitnessCalculator};

use crate::field::{bytes_hex, field_hex};

/// Proves a circuit's witness inputs.
///
/// `req` is a `build_*` result (its `inputs` are proved) or bare witness
/// inputs. `pk`, `graph` and `r1cs` are the circuit's proving key, witness
/// graph and R1CS, as collected by `scripts/build/collect-circuits.sh`.
///
/// Returns `{proof, words, public_signals}`: SPP's 256-byte uncompressed proof
/// as `0x` hex, the same bytes as eight 32-byte words (the EVM verifier's
/// calldata, docs/spec.md A "Proof"), and the public signals as 32-byte `0x` hex.
///
/// # Errors
/// On malformed JSON or circuit files, or when the proof does not verify.
pub fn prove(req: &str, pk: &[u8], graph: &[u8], r1cs: &[u8]) -> Result<Value> {
    let req: Value = serde_json::from_str(req).context("parse inputs")?;
    let inputs = req.get("inputs").unwrap_or(&req);
    let witness = WitnessCalculator::from_graph(graph)?.compute_witness(&inputs.to_string())?;
    let prover = Prover::new(pk, r1cs)?;
    let compressed = prover.prove_bytes(&witness)?;
    let publics = prover.extract_public_inputs(&witness)?;
    // Checked here so that a bad witness fails before a transaction is built
    // and submitted, not on-chain.
    ensure!(
        prover.verify(&compressed, &publics)?,
        "the proof does not verify (the witness does not satisfy the circuit)"
    );
    let proof = prover.proof_bytes_to_uncompressed(&compressed)?;
    let signals: Vec<String> = publics
        .chunks(32)
        .map(|le| field_hex(&Fr::from_le_bytes_mod_order(le)))
        .collect();
    let words: Vec<String> = proof.chunks(32).map(bytes_hex).collect();
    Ok(json!({
        "proof": bytes_hex(&proof),
        "words": words,
        "public_signals": signals,
    }))
}
