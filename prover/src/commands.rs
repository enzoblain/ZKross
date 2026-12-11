//! Single-value commands: a note's public key, commitment and nullifier, a
//! bridge message, the admin key and a tree root.

use anyhow::Result;
use ark_bn254::Fr;
use circuits::core::merkle::PrefixTree;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::{
    field::{field_hex, parse_field, parse_fields},
    gvk::admin_key,
    hash::{BridgeMessage, claim_nullifier, commitment, nullifier, pubkey},
    parse_request,
};

/// A note public key from its private key: `{pk}`.
///
/// # Errors
/// When `sk` is not a field element.
pub fn pubkey_of(sk: &str) -> Result<Value> {
    Ok(json!({ "pk": field_hex(&pubkey(parse_field(sk)?)) }))
}

/// A note commitment: `{commitment}`.
///
/// # Errors
/// When an argument is not a field element.
pub fn commitment_of(amount: &str, pk: &str, blinding: &str) -> Result<Value> {
    let cm = commitment(
        parse_field(amount)?,
        parse_field(pk)?,
        parse_field(blinding)?,
    );
    Ok(json!({ "commitment": field_hex(&cm) }))
}

/// A note's nullifier at `leaf_index`, to check on-chain whether it is spent:
/// `{nullifier}`.
///
/// # Errors
/// When `sk` or `commitment` is not a field element.
pub fn nullifier_of(sk: &str, commitment: &str, leaf_index: u64) -> Result<Value> {
    let n = nullifier(
        parse_field(sk)?,
        parse_field(commitment)?,
        Fr::from(leaf_index),
    );
    Ok(json!({ "nullifier": field_hex(&n) }))
}

#[derive(Deserialize)]
struct BridgeMessageRequest {
    amount: String,
    asset_id: String,
    src_chain: String,
    dst_chain: String,
    recipient_pk: String,
    claim_secret: String,
    deadline_bucket: String,
}

/// A bridge message `C` and its claim nullifier (docs/spec.md B3, B4):
/// `{bridge_message, claim_nullifier}`.
///
/// `req` is `{amount, asset_id, src_chain, dst_chain, recipient_pk,
/// claim_secret, deadline_bucket}`.
///
/// # Errors
/// On malformed JSON or field elements.
pub fn bridge_message_of(req: &str) -> Result<Value> {
    let req: BridgeMessageRequest = parse_request(req)?;
    let message = BridgeMessage {
        amount: parse_field(&req.amount)?,
        asset_id: parse_field(&req.asset_id)?,
        src_chain: parse_field(&req.src_chain)?,
        dst_chain: parse_field(&req.dst_chain)?,
        recipient_pk: parse_field(&req.recipient_pk)?,
        claim_secret: parse_field(&req.claim_secret)?,
        deadline_bucket: parse_field(&req.deadline_bucket)?,
    };
    Ok(json!({
        "bridge_message": field_hex(&message.hash()),
        "claim_nullifier": field_hex(&claim_nullifier(message.claim_secret)),
    }))
}

/// The admin's Global View Key `D` for a private scalar: `{x, y}`.
///
/// # Errors
/// When `d_priv` is not a field element or not a valid BabyJubJub scalar.
pub fn admin_key_of(d_priv: &str) -> Result<Value> {
    let (x, y) = admin_key(parse_field(d_priv)?)?;
    Ok(json!({ "x": field_hex(&x), "y": field_hex(&y) }))
}

#[derive(Deserialize)]
struct TreeRequest {
    levels: usize,
    leaves: Vec<String>,
}

/// The root of SPP's Merkle tree (pool or outbox) holding `leaves`: `{root}`.
///
/// `req` is `{levels, leaves}`, leaves in insertion order.
///
/// # Errors
/// On malformed JSON or field elements.
pub fn tree_root(req: &str) -> Result<Value> {
    let req: TreeRequest = parse_request(req)?;
    let root = PrefixTree::new(&parse_fields(&req.leaves)?, req.levels).root();
    Ok(json!({ "root": field_hex(&root) }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tests::spec_vectors;

    #[test]
    fn the_outbox_root_matches_the_spec_vectors() {
        let v = &spec_vectors()["bridge_messages"][0];
        let req = json!({ "levels": 20, "leaves": [v["C"], "0"] });
        assert_eq!(
            tree_root(&req.to_string()).unwrap()["root"],
            v["outbox_root_after_insert"]
        );
    }

    #[test]
    fn bridge_message_matches_the_spec_vectors() {
        let v = &spec_vectors()["bridge_messages"][0];
        let req = json!({
            "amount": v["amount"].to_string(), "asset_id": v["asset_id"].to_string(),
            "src_chain": v["src_chain"], "dst_chain": v["dst_chain"],
            "recipient_pk": v["recipient_pk"], "claim_secret": v["claim_secret"],
            "deadline_bucket": v["deadline_bucket"],
        });
        let out = bridge_message_of(&req.to_string()).unwrap();
        assert_eq!(out["bridge_message"], v["C"]);
        assert_eq!(out["claim_nullifier"], v["claim_nullifier"]);
    }

    #[test]
    fn admin_key_refuses_a_non_field_scalar() {
        assert!(admin_key_of("0xzz").is_err());
        assert!(admin_key_of("1").is_ok());
    }
}
