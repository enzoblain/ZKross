//! Circuit inputs for `policy_tx_2_2_gvk_T` (SPP's pool transact),
//! `bridge_out` and `bridge_in` (docs/spec.md B8).
//!
//! The witness input names below are the circuits' signal names: renaming one
//! breaks proving against the deployed keys.

use anyhow::{Result, ensure};
use ark_bn254::Fr;
use circuits::core::merkle::PrefixTree;
use serde::Deserialize;
use serde_json::{Map, Value, json};

use crate::{
    field::{field_dec, field_hex, fields_dec, fields_hex, parse_field, parse_fields},
    hash::{BridgeMessage, claim_nullifier, commitment, nullifier, pubkey},
    parse_request,
};

/// A note spent by a transaction.
#[derive(Deserialize)]
struct InputNote {
    /// Leaf index in the pool tree; `null` for a zero-amount dummy input.
    leaf_index: Option<usize>,
    sk: String,
    amount: String,
    blinding: String,
}

/// A note created by a transaction.
#[derive(Deserialize)]
struct OutputNote {
    pk: String,
    amount: String,
    blinding: String,
}

/// The spending part shared by `transact` and `bridge_out` requests.
#[derive(Deserialize)]
struct SpendRequest {
    levels: usize,
    /// The pool tree's leaves in insertion order.
    leaves: Vec<String>,
    /// The pool's Global View Key `D` as `[x, y]`.
    d: [String; 2],
    ext_data_hash: String,
    inputs: [InputNote; 2],
    outputs: [OutputNote; 2],
    /// Salts of the Global View Key encryption of each note.
    in_salts: [String; 2],
    out_salts: [String; 2],
}

#[derive(Deserialize)]
struct TransactRequest {
    #[serde(flatten)]
    spend: SpendRequest,
    /// `ext_amount` as a field element (docs/spec.md A, "Public amount").
    public_amount: String,
}

#[derive(Deserialize)]
struct BridgeOutRequest {
    #[serde(flatten)]
    spend: SpendRequest,
    amount: String,
    scale: String,
    asset_id: String,
    src_chain: String,
    dst_chain: String,
    deadline_bucket: String,
    recipient_pk: String,
    claim_secret: String,
    refund_pk: String,
    refund_blinding: String,
    refund_salt: String,
    bridge_salt: String,
}

/// A note created by a claim; its owner is the bridge message's recipient.
#[derive(Deserialize)]
struct ClaimedNote {
    amount: String,
    blinding: String,
}

#[derive(Deserialize)]
struct BridgeInRequest {
    levels: usize,
    /// The remote outbox tree's leaves (pairs `(C, 0)`) in insertion order.
    outbox_leaves: Vec<String>,
    /// Leaf index of the claimed `C` in the outbox tree.
    index: usize,
    d: [String; 2],
    ext_data_hash: String,
    amount: String,
    scale: String,
    asset_id: String,
    src_chain: String,
    dst_chain: String,
    deadline_bucket: String,
    recipient_sk: String,
    claim_secret: String,
    outputs: [ClaimedNote; 2],
    out_salts: [String; 2],
}

/// Inserts a field element as a decimal string.
fn insert_dec(inputs: &mut Map<String, Value>, name: &str, value: &Fr) {
    inputs.insert(name.into(), field_dec(value).into());
}

/// Inserts field elements as an array of decimal strings.
fn insert_decs(inputs: &mut Map<String, Value>, name: &str, values: &[Fr]) {
    inputs.insert(name.into(), fields_dec(values));
}

/// Spent inputs and new outputs, shared by `transact` and `bridge_out`.
struct Spend {
    root: Fr,
    nullifiers: Vec<Fr>,
    /// Output commitments (change notes, for `bridge_out`).
    commitments: Vec<Fr>,
    /// The witness inputs common to both circuits.
    inputs: Map<String, Value>,
}

fn build_spend(req: &SpendRequest) -> Result<Spend> {
    let leaves = parse_fields(&req.leaves)?;
    let tree = PrefixTree::new(&leaves, req.levels);
    let root = tree.root();

    let mut nullifiers = Vec::new();
    let (mut amounts, mut sks, mut blindings) = (Vec::new(), Vec::new(), Vec::new());
    let (mut path_indices, mut path_elements) = (Vec::new(), Vec::new());
    for note in &req.inputs {
        let sk = parse_field(&note.sk)?;
        let amount = parse_field(&note.amount)?;
        let blinding = parse_field(&note.blinding)?;
        let cm = commitment(amount, pubkey(sk), blinding);
        let (siblings, index) = match note.leaf_index {
            Some(i) => {
                ensure!(leaves.get(i) == Some(&cm), "input note is not at leaf {i}");
                tree.proof(i)
            }
            // The circuit skips the membership check of zero-amount inputs,
            // so any path will do.
            None => {
                ensure!(
                    amount == Fr::from(0u64),
                    "an input without a leaf index must have amount 0"
                );
                (vec![Fr::from(0u64); req.levels], 0)
            }
        };
        let index = Fr::from(index);
        nullifiers.push(nullifier(sk, cm, index));
        amounts.push(amount);
        sks.push(sk);
        blindings.push(blinding);
        path_indices.push(index);
        path_elements.extend(siblings);
    }

    let mut commitments = Vec::new();
    let (mut out_amounts, mut out_pks, mut out_blindings) = (Vec::new(), Vec::new(), Vec::new());
    for note in &req.outputs {
        let pk = parse_field(&note.pk)?;
        let amount = parse_field(&note.amount)?;
        let blinding = parse_field(&note.blinding)?;
        commitments.push(commitment(amount, pk, blinding));
        out_amounts.push(amount);
        out_pks.push(pk);
        out_blindings.push(blinding);
    }

    let ext_data_hash = parse_field(&req.ext_data_hash)?;
    let mut m = Map::new();
    insert_decs(&mut m, "D", &parse_fields(&req.d)?);
    // The nonce is the external-data hash, as in SPP (docs/spec.md A, "Nonce").
    insert_dec(&mut m, "nonce", &ext_data_hash);
    insert_dec(&mut m, "root", &root);
    insert_dec(&mut m, "extDataHash", &ext_data_hash);
    insert_decs(&mut m, "inputNullifier", &nullifiers);
    insert_decs(&mut m, "inAmount", &amounts);
    insert_decs(&mut m, "inPrivateKey", &sks);
    insert_decs(&mut m, "inBlinding", &blindings);
    insert_decs(&mut m, "inPathIndices", &path_indices);
    insert_decs(&mut m, "inPathElements", &path_elements);
    insert_decs(&mut m, "outAmount", &out_amounts);
    insert_decs(&mut m, "outPubkey", &out_pks);
    insert_decs(&mut m, "outBlinding", &out_blindings);
    insert_decs(&mut m, "inSalt", &parse_fields(&req.in_salts)?);
    insert_decs(&mut m, "outSalt", &parse_fields(&req.out_salts)?);
    Ok(Spend {
        root,
        nullifiers,
        commitments,
        inputs: m,
    })
}

/// Builds the inputs of an SPP pool transaction (`policy_tx_2_2_gvk_T`).
///
/// `req` is a JSON object: `levels`, `leaves` (the pool tree in insertion
/// order), `d` (the Global View Key `[x, y]`), `ext_data_hash`,
/// `public_amount`, two `inputs` (`leaf_index`, `sk`, `amount`, `blinding`),
/// two `outputs` (`pk`, `amount`, `blinding`), `in_salts` and `out_salts`.
///
/// Returns `{circuit, inputs, root, nullifiers, commitments}`: the witness
/// inputs for [`prove`](crate::prove) and the public values the transaction
/// submits.
///
/// # Errors
/// On malformed JSON or field elements, an input note that is not at its leaf
/// index, or a dummy input (no leaf index) with a non-zero amount.
pub fn build_transact(req: &str) -> Result<Value> {
    let req: TransactRequest = parse_request(req)?;
    let mut spend = build_spend(&req.spend)?;
    insert_dec(
        &mut spend.inputs,
        "publicAmount",
        &parse_field(&req.public_amount)?,
    );
    insert_decs(&mut spend.inputs, "outputCommitment", &spend.commitments);
    Ok(json!({
        "circuit": "policy_tx_2_2_gvk_T",
        "inputs": spend.inputs,
        "root": field_hex(&spend.root),
        "nullifiers": fields_hex(&spend.nullifiers),
        "commitments": fields_hex(&spend.commitments),
    }))
}

/// Builds the inputs of `bridge_out`: spend two notes into two change notes
/// and a bridge message `C` worth `amount × scale` (docs/spec.md B1, B3, B7, B8).
///
/// `req` has the fields of [`build_transact`] except `public_amount`, plus
/// `amount` (bridge units), `scale`, `asset_id`, `src_chain`, `dst_chain`,
/// `deadline_bucket`, `recipient_pk`, `claim_secret`, `refund_pk`,
/// `refund_blinding`, `refund_salt` and `bridge_salt`.
///
/// Returns `{circuit, inputs, root, nullifiers, change_commitments,
/// bridge_message, refund_commitment, claim_nullifier}`.
///
/// # Errors
/// As [`build_transact`].
pub fn build_bridge_out(req: &str) -> Result<Value> {
    let req: BridgeOutRequest = parse_request(req)?;
    let mut spend = build_spend(&req.spend)?;
    let amount = parse_field(&req.amount)?;
    let scale = parse_field(&req.scale)?;
    let message = BridgeMessage {
        amount,
        asset_id: parse_field(&req.asset_id)?,
        src_chain: parse_field(&req.src_chain)?,
        dst_chain: parse_field(&req.dst_chain)?,
        recipient_pk: parse_field(&req.recipient_pk)?,
        claim_secret: parse_field(&req.claim_secret)?,
        deadline_bucket: parse_field(&req.deadline_bucket)?,
    };
    let c = message.hash();
    let refund_pk = parse_field(&req.refund_pk)?;
    let refund_blinding = parse_field(&req.refund_blinding)?;
    let refund = commitment(amount * scale, refund_pk, refund_blinding);

    let m = &mut spend.inputs;
    insert_decs(m, "changeCommitment", &spend.commitments);
    insert_dec(m, "bridgeMessage", &c);
    insert_dec(m, "refundCommitment", &refund);
    insert_dec(m, "scale", &scale);
    insert_dec(m, "assetId", &message.asset_id);
    insert_dec(m, "srcChain", &message.src_chain);
    insert_dec(m, "dstChain", &message.dst_chain);
    insert_dec(m, "deadlineBucket", &message.deadline_bucket);
    insert_dec(m, "amount", &amount);
    insert_dec(m, "recipientPk", &message.recipient_pk);
    insert_dec(m, "claimSecret", &message.claim_secret);
    insert_dec(m, "refundPk", &refund_pk);
    insert_dec(m, "refundBlinding", &refund_blinding);
    insert_dec(m, "refundSalt", &parse_field(&req.refund_salt)?);
    insert_dec(m, "bridgeSalt", &parse_field(&req.bridge_salt)?);
    Ok(json!({
        "circuit": "bridge_out",
        "inputs": spend.inputs,
        "root": field_hex(&spend.root),
        "nullifiers": fields_hex(&spend.nullifiers),
        "change_commitments": fields_hex(&spend.commitments),
        "bridge_message": field_hex(&c),
        "refund_commitment": field_hex(&refund),
        "claim_nullifier": field_hex(&claim_nullifier(message.claim_secret)),
    }))
}

/// Builds the inputs of `bridge_in`: claim a bridge message `C` from the
/// remote outbox tree into two notes of the recipient (docs/spec.md B4, B6, B8).
///
/// `req` is a JSON object: `levels`, `outbox_leaves` (the remote outbox tree
/// in insertion order), `index` (the leaf of `C`), `d`, `ext_data_hash`,
/// `amount`, `scale`, `asset_id`, `src_chain`, `dst_chain`,
/// `deadline_bucket`, `recipient_sk`, `claim_secret`, two `outputs`
/// (`amount`, `blinding`) and `out_salts`.
///
/// Returns `{circuit, inputs, remote_root, bridge_message, claim_nullifier,
/// commitments, recipient_pk}`.
///
/// # Errors
/// On malformed JSON or field elements, or when the message rebuilt from the
/// request is not the outbox leaf at `index`.
pub fn build_bridge_in(req: &str) -> Result<Value> {
    let req: BridgeInRequest = parse_request(req)?;
    let amount = parse_field(&req.amount)?;
    let scale = parse_field(&req.scale)?;
    let recipient_pk = pubkey(parse_field(&req.recipient_sk)?);
    let message = BridgeMessage {
        amount,
        asset_id: parse_field(&req.asset_id)?,
        src_chain: parse_field(&req.src_chain)?,
        dst_chain: parse_field(&req.dst_chain)?,
        recipient_pk,
        claim_secret: parse_field(&req.claim_secret)?,
        deadline_bucket: parse_field(&req.deadline_bucket)?,
    };
    let c = message.hash();
    let leaves = parse_fields(&req.outbox_leaves)?;
    ensure!(
        leaves.get(req.index) == Some(&c),
        "the bridge message is not at outbox leaf {}",
        req.index
    );
    let tree = PrefixTree::new(&leaves, req.levels);
    let remote_root = tree.root();
    let (siblings, path_index) = tree.proof(req.index);
    let ext_data_hash = parse_field(&req.ext_data_hash)?;

    let (mut amounts, mut blindings, mut commitments) = (Vec::new(), Vec::new(), Vec::new());
    for note in &req.outputs {
        let note_amount = parse_field(&note.amount)?;
        let blinding = parse_field(&note.blinding)?;
        commitments.push(commitment(note_amount, recipient_pk, blinding));
        amounts.push(note_amount);
        blindings.push(blinding);
    }
    let claim = claim_nullifier(message.claim_secret);

    let mut m = Map::new();
    insert_decs(&mut m, "D", &parse_fields(&req.d)?);
    insert_dec(&mut m, "nonce", &ext_data_hash);
    insert_dec(&mut m, "remoteRoot", &remote_root);
    insert_dec(&mut m, "extDataHash", &ext_data_hash);
    insert_dec(&mut m, "claimNullifier", &claim);
    insert_decs(&mut m, "outputCommitment", &commitments);
    insert_dec(&mut m, "scale", &scale);
    insert_dec(&mut m, "assetId", &message.asset_id);
    insert_dec(&mut m, "srcChain", &message.src_chain);
    insert_dec(&mut m, "dstChain", &message.dst_chain);
    insert_dec(&mut m, "deadlineBucket", &message.deadline_bucket);
    insert_dec(&mut m, "amount", &amount);
    insert_dec(&mut m, "recipientPk", &recipient_pk);
    insert_dec(&mut m, "claimSecret", &message.claim_secret);
    insert_dec(&mut m, "pathIndices", &Fr::from(path_index));
    insert_decs(&mut m, "pathElements", &siblings);
    insert_decs(&mut m, "outAmount", &amounts);
    insert_decs(&mut m, "outBlinding", &blindings);
    insert_decs(&mut m, "outSalt", &parse_fields(&req.out_salts)?);
    Ok(json!({
        "circuit": "bridge_in",
        "inputs": m,
        "remote_root": field_hex(&remote_root),
        "bridge_message": field_hex(&c),
        "claim_nullifier": field_hex(&claim),
        "commitments": fields_hex(&commitments),
        "recipient_pk": field_hex(&recipient_pk),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tests::spec_vectors;

    const LEVELS: usize = 20;

    fn sorted_keys(v: &Value) -> Vec<&str> {
        let mut keys: Vec<&str> = v.as_object().unwrap().keys().map(String::as_str).collect();
        keys.sort_unstable();
        keys
    }

    fn sorted(mut names: Vec<&'static str>) -> Vec<&'static str> {
        names.sort_unstable();
        names
    }

    const SPEND_INPUTS: [&str; 15] = [
        "D",
        "nonce",
        "root",
        "extDataHash",
        "inputNullifier",
        "inAmount",
        "inPrivateKey",
        "inBlinding",
        "inPathIndices",
        "inPathElements",
        "outAmount",
        "outPubkey",
        "outBlinding",
        "inSalt",
        "outSalt",
    ];

    /// A transaction spending `in0` at leaf 0 of a two-leaf tree, plus a dummy.
    fn transact_request(in0_amount: &str) -> Value {
        let cm = commitment(Fr::from(70u64), pubkey(Fr::from(2u64)), Fr::from(3u64));
        json!({
            "levels": LEVELS, "leaves": [field_hex(&cm), "0"],
            "d": ["5", "6"], "ext_data_hash": "0x1234", "public_amount": "0",
            "inputs": [
                {"leaf_index": 0, "sk": "2", "amount": in0_amount, "blinding": "3"},
                {"leaf_index": null, "sk": "4", "amount": "0", "blinding": "5"},
            ],
            "outputs": [
                {"pk": "6", "amount": "30", "blinding": "7"},
                {"pk": "8", "amount": "40", "blinding": "9"},
            ],
            "in_salts": ["11", "12"], "out_salts": ["13", "14"],
        })
    }

    fn bridge_in_request(index: usize) -> Value {
        let v = &spec_vectors()["bridge_messages"][0];
        json!({
            "levels": LEVELS, "outbox_leaves": [v["C"], "0"], "index": index,
            "d": ["5", "6"], "ext_data_hash": "77",
            "amount": v["amount"].to_string(), "scale": v["scale_dst"].to_string(),
            "asset_id": v["asset_id"].to_string(), "src_chain": v["src_chain"],
            "dst_chain": v["dst_chain"], "deadline_bucket": v["deadline_bucket"],
            "recipient_sk": v["recipient_sk"], "claim_secret": v["claim_secret"],
            "outputs": [{"amount": v["dst_value"].to_string(), "blinding": "31"},
                        {"amount": "0", "blinding": "32"}],
            "out_salts": ["33", "34"],
        })
    }

    #[test]
    fn transact_has_the_circuit_inputs() {
        let built = build_transact(&transact_request("70").to_string()).unwrap();
        assert_eq!(built["circuit"], "policy_tx_2_2_gvk_T");
        let mut expected = SPEND_INPUTS.to_vec();
        expected.extend(["publicAmount", "outputCommitment"]);
        assert_eq!(sorted_keys(&built["inputs"]), sorted(expected));
        let inputs = &built["inputs"];
        assert_eq!(inputs["nonce"], inputs["extDataHash"]);
        assert_eq!(inputs["extDataHash"], "4660");
        assert_eq!(
            inputs["inPathElements"].as_array().unwrap().len(),
            2 * LEVELS
        );
        assert_eq!(inputs["inPathIndices"], json!(["0", "0"]));
    }

    #[test]
    fn transact_root_is_the_pool_tree_root() {
        let req = transact_request("70");
        let built = build_transact(&req.to_string()).unwrap();
        let tree =
            crate::tree_root(&json!({"levels": LEVELS, "leaves": req["leaves"]}).to_string());
        assert_eq!(built["root"], tree.unwrap()["root"]);
    }

    #[test]
    fn transact_refuses_a_note_that_is_not_at_its_leaf() {
        assert!(build_transact(&transact_request("71").to_string()).is_err());
    }

    #[test]
    fn transact_refuses_a_dummy_input_with_value() {
        let mut req = transact_request("70");
        req["inputs"][1]["amount"] = json!("1");
        assert!(build_transact(&req.to_string()).is_err());
    }

    #[test]
    fn transact_refuses_a_non_canonical_external_hash() {
        let mut req = transact_request("70");
        req["ext_data_hash"] =
            json!("21888242871839275222246405745257275088548364400416034343698204186575808495617");
        assert!(build_transact(&req.to_string()).is_err());
    }

    #[test]
    fn bridge_out_matches_the_spec_vectors() {
        let v = &spec_vectors()["bridge_messages"][0];
        let mut req = transact_request("0");
        req["inputs"][0]["leaf_index"] = Value::Null;
        for (key, value) in [
            ("amount", v["amount"].to_string()),
            ("scale", v["scale_src"].to_string()),
            ("asset_id", v["asset_id"].to_string()),
        ] {
            req[key] = json!(value);
        }
        for key in [
            "src_chain",
            "dst_chain",
            "deadline_bucket",
            "recipient_pk",
            "claim_secret",
            "refund_pk",
            "refund_blinding",
        ] {
            req[key] = v[key].clone();
        }
        req["refund_salt"] = json!("21");
        req["bridge_salt"] = json!("22");
        let built = build_bridge_out(&req.to_string()).unwrap();
        assert_eq!(built["circuit"], "bridge_out");
        assert_eq!(built["bridge_message"], v["C"]);
        assert_eq!(built["refund_commitment"], v["refund_commitment"]);
        assert_eq!(built["claim_nullifier"], v["claim_nullifier"]);
        let mut expected = SPEND_INPUTS.to_vec();
        expected.extend([
            "changeCommitment",
            "bridgeMessage",
            "refundCommitment",
            "scale",
            "assetId",
            "srcChain",
            "dstChain",
            "deadlineBucket",
            "amount",
            "recipientPk",
            "claimSecret",
            "refundPk",
            "refundBlinding",
            "refundSalt",
            "bridgeSalt",
        ]);
        assert_eq!(sorted_keys(&built["inputs"]), sorted(expected));
    }

    #[test]
    fn bridge_in_matches_the_spec_vectors() {
        let v = &spec_vectors()["bridge_messages"][0];
        let built = build_bridge_in(&bridge_in_request(0).to_string()).unwrap();
        assert_eq!(built["circuit"], "bridge_in");
        assert_eq!(built["bridge_message"], v["C"]);
        assert_eq!(built["claim_nullifier"], v["claim_nullifier"]);
        assert_eq!(built["recipient_pk"], v["recipient_pk"]);
        assert_eq!(built["remote_root"], v["outbox_root_after_insert"]);
        let expected = sorted(vec![
            "D",
            "nonce",
            "remoteRoot",
            "extDataHash",
            "claimNullifier",
            "outputCommitment",
            "scale",
            "assetId",
            "srcChain",
            "dstChain",
            "deadlineBucket",
            "amount",
            "recipientPk",
            "claimSecret",
            "pathIndices",
            "pathElements",
            "outAmount",
            "outBlinding",
            "outSalt",
        ]);
        assert_eq!(sorted_keys(&built["inputs"]), expected);
        assert_eq!(
            built["inputs"]["pathElements"].as_array().unwrap().len(),
            LEVELS
        );
    }

    #[test]
    fn bridge_in_refuses_a_message_at_the_wrong_leaf() {
        assert!(build_bridge_in(&bridge_in_request(1).to_string()).is_err());
        assert!(build_bridge_in(&bridge_in_request(2).to_string()).is_err());
    }
}
