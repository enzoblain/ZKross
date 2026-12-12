//! The admin side of SPP's Global View Key: the public key `D` and the
//! decryption of the GVK ciphertexts every transaction carries.

use anyhow::{Context, Result};
use ark_bn254::Fr;
use serde::Deserialize;
use serde_json::{Value, json};
use stellar_private_payments::types::{BabyJubJubPoint, GlobalViewKeyCiphertext};

use crate::{
    field::{field_dec, field_hex, from_spp_field, parse_field, to_spp_field},
    hash::commitment,
    parse_request,
};

/// The admin's Global View Key `D = d_priv * BASE8` as `(x, y)`.
pub(crate) fn admin_key(d_priv: Fr) -> Result<(Fr, Fr)> {
    let point =
        BabyJubJubPoint::from_priv_scalar(&to_spp_field(&d_priv)).context("bad admin scalar")?;
    Ok((from_spp_field(&point.x), from_spp_field(&point.y)))
}

/// One GVK ciphertext `(R, c1, c2, c3)` as the contracts emit it.
#[derive(Deserialize)]
struct Ciphertext {
    rx: String,
    ry: String,
    c1: String,
    c2: String,
    c3: String,
}

#[derive(Deserialize)]
struct DecryptRequest {
    d_priv: String,
    ciphertexts: Vec<Ciphertext>,
}

fn decrypt_one(d_priv: &Fr, c: &Ciphertext) -> Result<Value> {
    let ciphertext = GlobalViewKeyCiphertext {
        r: BabyJubJubPoint {
            x: to_spp_field(&parse_field(&c.rx)?),
            y: to_spp_field(&parse_field(&c.ry)?),
        },
        c1: to_spp_field(&parse_field(&c.c1)?),
        c2: to_spp_field(&parse_field(&c.c2)?),
        c3: to_spp_field(&parse_field(&c.c3)?),
    };
    let note = ciphertext.decrypt(&to_spp_field(d_priv))?;
    let pk = from_spp_field(&note.pk);
    let amount = from_spp_field(&note.amount);
    let blinding = from_spp_field(&note.blinding);
    Ok(json!({
        "pk": field_hex(&pk),
        "amount": field_dec(&amount),
        "blinding": field_hex(&blinding),
        "commitment": field_hex(&commitment(amount, pk, blinding)),
    }))
}

/// Decrypts GVK ciphertexts with the admin's private scalar (SPP's SDK).
///
/// `req` is `{d_priv, ciphertexts: [{rx, ry, c1, c2, c3}]}`. Returns
/// `{notes: [{pk, amount, blinding, commitment}]}` in the same order; the
/// caller checks `commitment` against the chain to tell a real note from the
/// garbage a wrong key yields.
///
/// # Errors
/// On malformed JSON or field elements, or a ciphertext SPP cannot decrypt.
pub fn decrypt(req: &str) -> Result<Value> {
    let req: DecryptRequest = parse_request(req)?;
    let d_priv = parse_field(&req.d_priv)?;
    let notes = req
        .ciphertexts
        .iter()
        .map(|c| decrypt_one(&d_priv, c))
        .collect::<Result<Vec<_>>>()?;
    Ok(json!({ "notes": notes }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::hash::pubkey;
    use stellar_private_payments::zk::gvk::GvkNote;

    #[test]
    fn decrypts_what_spp_encrypts() {
        let d_priv = Fr::from(12345u64);
        let (dx, dy) = admin_key(d_priv).unwrap();
        let d = BabyJubJubPoint {
            x: to_spp_field(&dx),
            y: to_spp_field(&dy),
        };
        let (pk, amount, blinding) = (pubkey(Fr::from(9u64)), Fr::from(1_000u64), Fr::from(77u64));
        let note = GvkNote {
            pk: to_spp_field(&pk),
            amount: to_spp_field(&amount),
            blinding: to_spp_field(&blinding),
            salt: to_spp_field(&Fr::from(3u64)),
        };
        let ct = note
            .encrypt(&d, &to_spp_field(&Fr::from(42u64)), 0)
            .unwrap();
        let hex = |f| field_hex(&from_spp_field(f));
        let req = json!({
            "d_priv": "12345",
            "ciphertexts": [{"rx": hex(&ct.r.x), "ry": hex(&ct.r.y),
                             "c1": hex(&ct.c1), "c2": hex(&ct.c2), "c3": hex(&ct.c3)}],
        });
        let out = decrypt(&req.to_string()).unwrap();
        let recovered = &out["notes"][0];
        assert_eq!(recovered["pk"], field_hex(&pk));
        assert_eq!(recovered["amount"], "1000");
        assert_eq!(recovered["blinding"], field_hex(&blinding));
        assert_eq!(
            recovered["commitment"],
            field_hex(&commitment(amount, pk, blinding))
        );
    }
}
