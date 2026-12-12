//! Note delivery (docs/spec.md A "Note delivery", B10): payloads only the
//! recipient can open, so a recipient learns the notes sent to them.
//!
//! X25519-XSalsa20-Poly1305 exactly as SPP's SDK (`zk/encryption.rs`): a
//! payload is `ephemeral_pk (32) ‖ nonce (24) ‖ ciphertext ‖ tag (16)`, the
//! cipher keyed with the raw X25519 shared secret. A 48-byte plaintext is SPP's
//! note format (`amount (16 LE) ‖ blinding (32 LE)`), so SPP's
//! `decrypt_output_note` reads it.

use anyhow::{Result, anyhow};
use crypto_secretbox::{KeyInit, Nonce, XSalsa20Poly1305, aead::Aead};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use x25519_dalek::{PublicKey, StaticSecret};

use crate::field::{bytes_hex, parse_bytes32, parse_hex_bytes};

/// Separates the encryption-key derivation from any other use of the
/// wallet's key-derivation signature.
const ENCRYPTION_KEY_DOMAIN: &[u8] = b"zkross/encryption-key/v1";
const EPHEMERAL_PK_LEN: usize = 32;
const NONCE_LEN: usize = 24;
const TAG_LEN: usize = 16;

/// The X25519 key pair of an identity, `SHA-256(domain ‖ signature)` with
/// `signature` the wallet's key-derivation signature (hex), as SPP derives its
/// own encryption key: `{sk, pk}` as 32-byte `0x` hex.
///
/// # Errors
/// When `signature` is not hex.
pub fn encryption_key_of(signature: &str) -> Result<Value> {
    let mut hasher = Sha256::new();
    hasher.update(ENCRYPTION_KEY_DOMAIN);
    hasher.update(parse_hex_bytes(signature)?);
    let seed: [u8; 32] = hasher.finalize().into();
    let secret = StaticSecret::from(seed);
    let public = PublicKey::from(&secret);
    Ok(json!({ "sk": bytes_hex(&secret.to_bytes()), "pk": bytes_hex(public.as_bytes()) }))
}

/// Encrypts hex `plaintext` to the X25519 public key `pk` with a fresh
/// ephemeral key and nonce: `{ciphertext}` as `0x` hex.
///
/// # Errors
/// When `pk` is not 32 hex bytes, `plaintext` is not hex, or the system has
/// no randomness.
pub fn encrypt_to(pk: &str, plaintext: &str) -> Result<Value> {
    let mut ephemeral = [0u8; EPHEMERAL_PK_LEN];
    let mut nonce = [0u8; NONCE_LEN];
    getrandom::getrandom(&mut ephemeral).map_err(|e| anyhow!("randomness: {e}"))?;
    getrandom::getrandom(&mut nonce).map_err(|e| anyhow!("randomness: {e}"))?;
    let ephemeral = StaticSecret::from(ephemeral);
    let shared = ephemeral.diffie_hellman(&PublicKey::from(parse_bytes32(pk)?));
    let sealed = XSalsa20Poly1305::new(shared.as_bytes().into())
        .encrypt(&Nonce::from(nonce), parse_hex_bytes(plaintext)?.as_slice())
        .map_err(|_| anyhow!("encryption failed"))?;
    let mut payload = PublicKey::from(&ephemeral).as_bytes().to_vec();
    payload.extend_from_slice(&nonce);
    payload.extend_from_slice(&sealed);
    Ok(json!({ "ciphertext": bytes_hex(&payload) }))
}

/// Opens a payload with the X25519 private key `sk`: `{plaintext}` as `0x`
/// hex, or `null` when the payload is not addressed to `sk`. Wallets try every
/// delivery event, so a foreign or malformed payload is not an error.
///
/// # Errors
/// When `sk` is not 32 hex bytes or `data` is not hex.
pub fn decrypt_from(sk: &str, data: &str) -> Result<Value> {
    let data = parse_hex_bytes(data)?;
    if data.len() < EPHEMERAL_PK_LEN + NONCE_LEN + TAG_LEN {
        return Ok(json!({ "plaintext": null }));
    }
    let (ephemeral, rest) = data.split_at(EPHEMERAL_PK_LEN);
    let (nonce, sealed) = rest.split_at(NONCE_LEN);
    let ephemeral: [u8; EPHEMERAL_PK_LEN] = ephemeral.try_into()?;
    let nonce: [u8; NONCE_LEN] = nonce.try_into()?;
    let shared = StaticSecret::from(parse_bytes32(sk)?).diffie_hellman(&PublicKey::from(ephemeral));
    let plaintext = XSalsa20Poly1305::new(shared.as_bytes().into())
        .decrypt(&Nonce::from(nonce), sealed)
        .ok();
    Ok(json!({ "plaintext": plaintext.map(|p| bytes_hex(&p)) }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use stellar_private_payments::{
        types::{EncryptionPrivateKey, NoteAmount},
        zk::encryption::decrypt_output_note,
    };

    fn key(v: &Value, name: &str) -> String {
        v[name].as_str().unwrap().to_owned()
    }

    #[test]
    fn a_48_byte_note_is_read_by_spps_own_decryption() {
        let keys = encryption_key_of("0x1234").unwrap();
        let mut note = vec![0u8; 48];
        note[..16].copy_from_slice(&123_456_789u128.to_le_bytes());
        note[16] = 7; // blinding = 7, little endian
        let ct = encrypt_to(&key(&keys, "pk"), &bytes_hex(&note)).unwrap();
        let ct = parse_hex_bytes(&key(&ct, "ciphertext")).unwrap();
        assert_eq!(ct.len(), EPHEMERAL_PK_LEN + NONCE_LEN + 48 + TAG_LEN);
        let sk = EncryptionPrivateKey(parse_bytes32(&key(&keys, "sk")).unwrap());
        let (amount, blinding) = decrypt_output_note(&sk, &ct).unwrap().unwrap();
        assert_eq!(amount, NoteAmount::from(123_456_789u128));
        assert_eq!(blinding.to_le_bytes()[0], 7);
    }

    #[test]
    fn decrypts_its_own_payloads_and_nothing_else() {
        let me = encryption_key_of("0xaa").unwrap();
        let other = encryption_key_of("0xbb").unwrap();
        let ct = encrypt_to(&key(&me, "pk"), "0x0102030405").unwrap();
        let ct = key(&ct, "ciphertext");
        assert_eq!(
            decrypt_from(&key(&me, "sk"), &ct).unwrap()["plaintext"],
            "0x0102030405"
        );
        assert!(decrypt_from(&key(&other, "sk"), &ct).unwrap()["plaintext"].is_null());
        assert!(decrypt_from(&key(&me, "sk"), "0x01").unwrap()["plaintext"].is_null());
    }

    #[test]
    fn a_tampered_payload_does_not_open() {
        let me = encryption_key_of("0xaa").unwrap();
        let ct = encrypt_to(&key(&me, "pk"), "0x0102").unwrap();
        let mut bytes = parse_hex_bytes(&key(&ct, "ciphertext")).unwrap();
        *bytes.last_mut().unwrap() ^= 1;
        let out = decrypt_from(&key(&me, "sk"), &bytes_hex(&bytes)).unwrap();
        assert!(out["plaintext"].is_null());
    }

    #[test]
    fn the_key_is_deterministic_per_signature() {
        assert_eq!(
            encryption_key_of("0x01").unwrap(),
            encryption_key_of("0x01").unwrap()
        );
        assert_ne!(
            encryption_key_of("0x01").unwrap()["pk"],
            encryption_key_of("0x02").unwrap()["pk"]
        );
    }
}
