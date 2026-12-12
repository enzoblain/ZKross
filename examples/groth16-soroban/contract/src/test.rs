//! Tests against a real proof made by `npm run prove` and encoded by
//! `npm run fixtures`: they check the JavaScript encoder and the contract
//! agree on every byte order.

extern crate std;

use super::*;
use soroban_sdk::{Bytes, testutils::Address as _};

const VK_JSON: &str = include_str!("../fixtures/vk.json");
const PROOF_JSON: &str = include_str!("../fixtures/proof.json");

fn bytes_n<const N: usize>(env: &Env, value: &serde_json::Value) -> BytesN<N> {
    let raw = hex::decode(value.as_str().unwrap()).unwrap();
    BytesN::from_array(env, &raw.try_into().unwrap())
}

fn fixture_vk(env: &Env) -> VerificationKey {
    let v: serde_json::Value = serde_json::from_str(VK_JSON).unwrap();
    let mut ic = Vec::new(env);
    for point in v["ic"].as_array().unwrap() {
        ic.push_back(bytes_n(env, point));
    }
    VerificationKey {
        alpha: bytes_n(env, &v["alpha"]),
        beta: bytes_n(env, &v["beta"]),
        gamma: bytes_n(env, &v["gamma"]),
        delta: bytes_n(env, &v["delta"]),
        ic,
    }
}

fn fixture_proof(env: &Env) -> (Proof, Vec<U256>) {
    let v: serde_json::Value = serde_json::from_str(PROOF_JSON).unwrap();
    let proof = Proof {
        a: bytes_n(env, &v["proof"]["a"]),
        b: bytes_n(env, &v["proof"]["b"]),
        c: bytes_n(env, &v["proof"]["c"]),
    };
    let mut inputs = Vec::new(env);
    for s in v["public_inputs"].as_array().unwrap() {
        let n: u128 = s.as_str().unwrap().parse().unwrap();
        inputs.push_back(U256::from_u128(env, n));
    }
    (proof, inputs)
}

fn setup(env: &Env) -> Groth16VerifierClient<'_> {
    let id = env.register(Groth16Verifier, (fixture_vk(env),));
    Groth16VerifierClient::new(env, &id)
}

fn r(env: &Env) -> U256 {
    U256::from_be_bytes(env, &Bytes::from_array(env, &BN254_R))
}

#[test]
fn verifies_a_valid_proof() {
    let env = Env::default();
    let client = setup(&env);
    let (proof, inputs) = fixture_proof(&env);
    assert!(client.verify(&proof, &inputs));
}

#[test]
fn rejects_a_changed_output() {
    let env = Env::default();
    let client = setup(&env);
    let (proof, mut inputs) = fixture_proof(&env);
    let c = inputs.get_unchecked(0);
    inputs.set(0, c.add(&U256::from_u32(&env, 1)));
    assert_eq!(
        client.try_verify(&proof, &inputs),
        Err(Ok(Error::InvalidProof))
    );
}

#[test]
fn rejects_a_changed_tag() {
    // The tag is bound only because the circuit squares it (multiplier.circom).
    let env = Env::default();
    let client = setup(&env);
    let (proof, mut inputs) = fixture_proof(&env);
    inputs.set(1, U256::from_u32(&env, 7));
    assert_eq!(
        client.try_verify(&proof, &inputs),
        Err(Ok(Error::InvalidProof))
    );
}

#[test]
fn rejects_a_tampered_proof() {
    let env = Env::default();
    let client = setup(&env);
    let (mut proof, inputs) = fixture_proof(&env);
    // Swap A and C: both valid curve points, wrong proof.
    core::mem::swap(&mut proof.a, &mut proof.c);
    assert_eq!(
        client.try_verify(&proof, &inputs),
        Err(Ok(Error::InvalidProof))
    );
}

#[test]
fn rejects_an_input_not_below_r() {
    // c + r reduces to c mod r: without the range check this would verify,
    // giving two "different" statements for one proof.
    let env = Env::default();
    let client = setup(&env);
    let (proof, mut inputs) = fixture_proof(&env);
    let aliased = inputs.get_unchecked(0).add(&r(&env));
    assert_eq!(
        Bn254Fr::from_u256(aliased.clone()),
        Bn254Fr::from_u256(inputs.get_unchecked(0))
    );
    inputs.set(0, aliased);
    assert_eq!(
        client.try_verify(&proof, &inputs),
        Err(Ok(Error::InputNotInField))
    );
}

#[test]
fn a_malformed_point_traps_instead_of_returning_invalid_proof() {
    // Bytes that are not a curve point make the BN254 host function trap: the
    // caller gets a host error, not Error::InvalidProof.
    let env = Env::default();
    let client = setup(&env);
    let (mut proof, inputs) = fixture_proof(&env);
    proof.a = BytesN::from_array(&env, &[0x01; 64]);
    assert!(matches!(client.try_verify(&proof, &inputs), Err(Err(_))));
}

#[test]
fn rejects_a_wrong_number_of_inputs() {
    let env = Env::default();
    let client = setup(&env);
    let (proof, mut inputs) = fixture_proof(&env);
    inputs.pop_back();
    assert_eq!(
        client.try_verify(&proof, &inputs),
        Err(Ok(Error::MalformedInputs))
    );
}

#[test]
fn rejects_a_key_without_constant_term() {
    let env = Env::default();
    let mut vk = fixture_vk(&env);
    vk.ic = Vec::new(&env);
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        env.register(Groth16Verifier, (vk,))
    }));
    assert!(result.is_err());
}

#[test]
fn records_once_with_the_sender_signature() {
    let env = Env::default();
    env.mock_all_auths();
    let client = setup(&env);
    let (proof, inputs) = fixture_proof(&env);
    let sender = Address::generate(&env);

    assert_eq!(client.recorded_by(&inputs), None);
    client.record(&sender, &proof, &inputs);
    assert_eq!(env.auths()[0].0, sender);
    assert_eq!(client.recorded_by(&inputs), Some(sender.clone()));

    let other = Address::generate(&env);
    assert_eq!(
        client.try_record(&other, &proof, &inputs),
        Err(Ok(Error::AlreadyRecorded))
    );
}

#[test]
fn record_requires_the_sender_signature() {
    let env = Env::default();
    let client = setup(&env);
    let (proof, inputs) = fixture_proof(&env);
    assert!(
        client
            .try_record(&Address::generate(&env), &proof, &inputs)
            .is_err()
    );
}

#[test]
fn a_failed_record_stores_nothing() {
    // A rejected call leaves no record (the host rolls back every write of a
    // failed call), so the statement can still be recorded with a valid proof.
    let env = Env::default();
    env.mock_all_auths();
    let client = setup(&env);
    let (mut proof, inputs) = fixture_proof(&env);
    let valid = proof.clone();
    core::mem::swap(&mut proof.a, &mut proof.c);
    let sender = Address::generate(&env);

    assert_eq!(
        client.try_record(&sender, &proof, &inputs),
        Err(Ok(Error::InvalidProof))
    );
    assert_eq!(client.recorded_by(&inputs), None);
    client.record(&sender, &valid, &inputs);
    assert_eq!(client.recorded_by(&inputs), Some(sender));
}

#[test]
fn returns_the_stored_key() {
    let env = Env::default();
    let client = setup(&env);
    let stored = client.verification_key();
    let expected = fixture_vk(&env);
    assert_eq!(stored.alpha, expected.alpha);
    assert_eq!(stored.beta, expected.beta);
    assert_eq!(stored.gamma, expected.gamma);
    assert_eq!(stored.delta, expected.delta);
    assert_eq!(stored.ic, expected.ic);
}

#[test]
fn verification_fits_the_budget() {
    // Prints the host cost of one verification. Testnet allows 400M
    // instructions per transaction today; the bound below is the older 100M
    // limit, which leaves a wide margin.
    let env = Env::default();
    let client = setup(&env);
    let (proof, inputs) = fixture_proof(&env);
    env.cost_estimate().budget().reset_default();
    client.verify(&proof, &inputs);
    let cpu = env.cost_estimate().budget().cpu_instruction_cost();
    let mem = env.cost_estimate().budget().memory_bytes_cost();
    std::println!("verify: {cpu} CPU instructions, {mem} memory bytes");
    assert!(cpu < 100_000_000);
}
