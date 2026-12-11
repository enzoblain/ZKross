//! SPP's note hashes and the bridge hashes of docs/spec.md Part B.
//!
//! Every hash is one Poseidon2 permutation from `taceo_poseidon2` (the crate
//! SPP's SDK and circuits use) keeping `out[0]`, with the domain tag as the last
//! state element. The tags and constructions must match the deployed circuits
//! and contracts on both chains: docs/spec.md and its test vectors are the source of
//! truth.

use ark_bn254::Fr;
use taceo_poseidon2::bn254::{t3, t4};

/// SPP's note commitment tag.
const TAG_COMMITMENT: u64 = 0x01;
/// SPP's nullifier tag.
const TAG_NULLIFIER: u64 = 0x02;
/// SPP's note public key tag.
const TAG_PUBKEY: u64 = 0x03;
/// SPP's nullifier signature tag.
const TAG_SIGNATURE: u64 = 0x04;
/// Bridge message `C` (docs/spec.md B3). Ours start after SPP's `0x01`–`0x06`.
const TAG_BRIDGE_MESSAGE: u64 = 0x07;
/// Claim nullifier (docs/spec.md B4).
const TAG_CLAIM_NULLIFIER: u64 = 0x08;

/// `P2(a, b; tag)`.
fn p2(a: Fr, b: Fr, tag: u64) -> Fr {
    t3::permutation(&[a, b, Fr::from(tag)])[0]
}

/// `P3(a, b, c; tag)`.
fn p3(a: Fr, b: Fr, c: Fr, tag: u64) -> Fr {
    t4::permutation(&[a, b, c, Fr::from(tag)])[0]
}

/// A note public key: `P2(sk, 0; 0x03)`.
pub(crate) fn pubkey(sk: Fr) -> Fr {
    p2(sk, Fr::from(0u64), TAG_PUBKEY)
}

/// A note commitment: `P3(amount, pk, blinding; 0x01)`.
pub(crate) fn commitment(amount: Fr, pk: Fr, blinding: Fr) -> Fr {
    p3(amount, pk, blinding, TAG_COMMITMENT)
}

/// A note nullifier: `P3(cm, pathIndices, P3(sk, cm, pathIndices; 0x04); 0x02)`.
pub(crate) fn nullifier(sk: Fr, cm: Fr, path_indices: Fr) -> Fr {
    let signature = p3(sk, cm, path_indices, TAG_SIGNATURE);
    p3(cm, path_indices, signature, TAG_NULLIFIER)
}

/// The fields hashed into a bridge message `C` (docs/spec.md B3).
pub(crate) struct BridgeMessage {
    /// In bridge units (10⁻⁶ USDC, docs/spec.md B1).
    pub amount: Fr,
    pub asset_id: Fr,
    pub src_chain: Fr,
    pub dst_chain: Fr,
    /// The recipient's note public key on the destination chain.
    pub recipient_pk: Fr,
    pub claim_secret: Fr,
    /// Hours since 1970 (docs/spec.md B5).
    pub deadline_bucket: Fr,
}

impl BridgeMessage {
    /// `C`: three chained `P3` calls with tag `0x07`.
    pub(crate) fn hash(&self) -> Fr {
        let h1 = p3(
            self.amount,
            self.asset_id,
            self.src_chain,
            TAG_BRIDGE_MESSAGE,
        );
        let h2 = p3(h1, self.dst_chain, self.recipient_pk, TAG_BRIDGE_MESSAGE);
        p3(
            h2,
            self.claim_secret,
            self.deadline_bucket,
            TAG_BRIDGE_MESSAGE,
        )
    }
}

/// The claim nullifier `P2(claim_secret, 0; 0x08)` (docs/spec.md B4). It never
/// takes `C` as input, so a claim cannot be linked to its source message.
pub(crate) fn claim_nullifier(claim_secret: Fr) -> Fr {
    p2(claim_secret, Fr::from(0u64), TAG_CLAIM_NULLIFIER)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        field::{field_hex, parse_field},
        tests::spec_vectors,
    };

    fn field(v: &serde_json::Value) -> Fr {
        match v {
            serde_json::Value::Number(n) => Fr::from(n.as_u64().unwrap()),
            v => parse_field(v.as_str().unwrap()).unwrap(),
        }
    }

    #[test]
    fn matches_the_spec_vectors() {
        let vectors = spec_vectors();
        let messages = vectors["bridge_messages"].as_array().unwrap();
        assert!(!messages.is_empty());
        for v in messages {
            let recipient_pk = pubkey(field(&v["recipient_sk"]));
            assert_eq!(field_hex(&recipient_pk), v["recipient_pk"]);
            let message = BridgeMessage {
                amount: field(&v["amount"]),
                asset_id: field(&v["asset_id"]),
                src_chain: field(&v["src_chain"]),
                dst_chain: field(&v["dst_chain"]),
                recipient_pk,
                claim_secret: field(&v["claim_secret"]),
                deadline_bucket: field(&v["deadline_bucket"]),
            };
            assert_eq!(field_hex(&message.hash()), v["C"]);
            let nullifier = claim_nullifier(message.claim_secret);
            assert_eq!(field_hex(&nullifier), v["claim_nullifier"]);
            let refund = commitment(
                field(&v["refund_value"]),
                field(&v["refund_pk"]),
                field(&v["refund_blinding"]),
            );
            assert_eq!(field_hex(&refund), v["refund_commitment"]);
        }
    }

    #[test]
    fn uses_the_spec_tags() {
        let tags = &spec_vectors()["tags"];
        assert_eq!(tags["bridge"], TAG_BRIDGE_MESSAGE);
        assert_eq!(tags["claim"], TAG_CLAIM_NULLIFIER);
    }

    #[test]
    fn the_nullifier_depends_on_the_leaf_position() {
        let (sk, cm) = (Fr::from(5u64), Fr::from(6u64));
        assert_ne!(
            nullifier(sk, cm, Fr::from(0u64)),
            nullifier(sk, cm, Fr::from(1u64))
        );
        assert_ne!(
            nullifier(sk, cm, Fr::from(0u64)),
            nullifier(Fr::from(7u64), cm, Fr::from(0u64))
        );
    }
}
