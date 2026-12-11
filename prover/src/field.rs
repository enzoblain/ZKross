//! Field-element and byte encodings shared by every request and result.
//!
//! Requests carry field elements as `0x` hex or decimal strings. Results write
//! them as 32-byte big-endian `0x` hex (docs/spec.md's wire format), except circuit
//! inputs, which are decimal strings because that is what SPP's witness
//! calculator reads.

use anyhow::{Context, Result, anyhow, ensure};
use ark_bn254::Fr;
use ark_ff::{BigInteger, PrimeField};
use num_bigint::BigUint;
use serde_json::Value;
use stellar_private_payments::types::Field;

/// Parses a field element written as `0x` hex or decimal.
///
/// Values at or above the BN254 scalar field size `r` are refused rather than
/// reduced: a reduced value has a second encoding, and the contracts reject
/// non-canonical public inputs (accepting them allows double spends).
pub(crate) fn parse_field(s: &str) -> Result<Fr> {
    let value = match s.strip_prefix("0x") {
        Some(hex) => BigUint::parse_bytes(hex.as_bytes(), 16).context("bad hex")?,
        None => BigUint::parse_bytes(s.as_bytes(), 10).context("bad decimal")?,
    };
    let modulus = BigUint::from_bytes_be(&Fr::MODULUS.to_bytes_be());
    ensure!(value < modulus, "value {s} is not below the field size");
    Ok(Fr::from_be_bytes_mod_order(&value.to_bytes_be()))
}

/// Parses every element of `values` with [`parse_field`].
pub(crate) fn parse_fields(values: &[String]) -> Result<Vec<Fr>> {
    values.iter().map(|s| parse_field(s)).collect()
}

/// A field element as 32-byte big-endian `0x` hex.
pub(crate) fn field_hex(f: &Fr) -> String {
    bytes_hex(&f.into_bigint().to_bytes_be())
}

/// A field element as a decimal string.
pub(crate) fn field_dec(f: &Fr) -> String {
    BigUint::from_bytes_be(&f.into_bigint().to_bytes_be()).to_str_radix(10)
}

/// A JSON array of decimal strings.
pub(crate) fn fields_dec(values: &[Fr]) -> Value {
    Value::from(values.iter().map(field_dec).collect::<Vec<_>>())
}

/// A JSON array of 32-byte big-endian `0x` hex strings.
pub(crate) fn fields_hex(values: &[Fr]) -> Value {
    Value::from(values.iter().map(field_hex).collect::<Vec<_>>())
}

/// Bytes as lowercase `0x` hex.
pub(crate) fn bytes_hex(bytes: &[u8]) -> String {
    let digits: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    format!("0x{digits}")
}

/// Parses hex bytes, with or without a `0x` prefix.
pub(crate) fn parse_hex_bytes(s: &str) -> Result<Vec<u8>> {
    let hex = s.strip_prefix("0x").unwrap_or(s);
    // Checked up front so that slicing below never splits a multi-byte
    // character (a panic would abort the whole WebAssembly module).
    ensure!(hex.bytes().all(|b| b.is_ascii_hexdigit()), "bad hex");
    ensure!(hex.len().is_multiple_of(2), "odd-length hex");
    (0..hex.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).context("bad hex"))
        .collect()
}

/// Parses exactly 32 hex bytes (an X25519 key).
pub(crate) fn parse_bytes32(s: &str) -> Result<[u8; 32]> {
    parse_hex_bytes(s)?
        .try_into()
        .map_err(|_| anyhow!("expected 32 bytes"))
}

/// Converts to the field type of SPP's SDK.
pub(crate) fn to_spp_field(f: &Fr) -> Field {
    let mut le = [0u8; 32];
    le.copy_from_slice(&f.into_bigint().to_bytes_le());
    Field::from_le_bytes_mod_order(le)
}

/// Converts from the field type of SPP's SDK.
pub(crate) fn from_spp_field(f: &Field) -> Fr {
    Fr::from_le_bytes_mod_order(&f.to_le_bytes())
}

#[cfg(test)]
mod tests {
    use super::*;

    const R: &str = "21888242871839275222246405745257275088548364400416034343698204186575808495617";

    #[test]
    fn parses_hex_and_decimal() {
        assert_eq!(parse_field("0x1f").unwrap(), Fr::from(31u64));
        assert_eq!(parse_field("31").unwrap(), Fr::from(31u64));
        assert_eq!(parse_field("0").unwrap(), Fr::from(0u64));
    }

    #[test]
    fn refuses_values_outside_the_field() {
        assert!(parse_field(R).is_err());
        let r_minus_one = R.replace("617", "616");
        assert_eq!(parse_field(&r_minus_one).unwrap(), -Fr::from(1u64));
    }

    #[test]
    fn refuses_malformed_numbers() {
        for bad in ["", "0x", "0xzz", "12a", "-1"] {
            assert!(parse_field(bad).is_err(), "{bad:?} was accepted");
        }
    }

    #[test]
    fn writes_32_byte_big_endian_hex_and_decimal() {
        let f = Fr::from(258u64);
        assert_eq!(field_hex(&f), format!("0x{}0102", "0".repeat(60)));
        assert_eq!(field_dec(&f), "258");
        assert_eq!(parse_field(&field_hex(&-f)).unwrap(), -f);
    }

    #[test]
    fn parses_hex_bytes_without_panicking() {
        assert_eq!(parse_hex_bytes("0x01ff").unwrap(), vec![1, 255]);
        assert_eq!(parse_hex_bytes("01FF").unwrap(), vec![1, 255]);
        assert!(parse_hex_bytes("0x0").is_err());
        assert!(parse_hex_bytes("0xgg").is_err());
        assert!(parse_hex_bytes("aéa").is_err());
        assert!(parse_bytes32("0x01").is_err());
    }

    #[test]
    fn spp_field_conversion_round_trips() {
        let f = -Fr::from(12345u64);
        assert_eq!(from_spp_field(&to_spp_field(&f)), f);
    }
}
