//! Adversarial tests of the Stellar pool (task 2.2), named as
//! `docs/security/threat-model.md` section 8 names them. The Ethereum twins
//! live in `contracts/ethereum/test/ShieldedPoolAdversarial.t.sol`.
//!
//! Most tests keep the strict mock verifier of `test_bridge.rs`, which accepts
//! only the exact (proof, public inputs) pair a test registered, so a test
//! that changes a value and still succeeds would mean the pool did not pass
//! that value to the verifier. The view-key and malformed-proof tests (P-8,
//! P-9, C-11) use real Groth16 proofs of the committed `bridge_out` and
//! `bridge_in` circuits, made with the committed proving keys by
//! `scripts/security/soroban-proof-fixtures.mjs`, against SPP's pairing check
//! with the committed verification keys.
// Test arithmetic is on small constants and ledger times; an overflow would
// fail the test, not hide a bug.
#![allow(clippy::arithmetic_side_effects)]
extern crate alloc;
extern crate std;

use crate::{
    BridgeInExtData, BridgeInProof, BridgeKey, BridgeOutProof, Error, ExtData, PoolGvkContract,
    PoolGvkContractClient, Proof,
    gvk::{BabyJubJubPoint, GvkCiphertext, TRACEABLE},
    merkle_with_history::TreeState,
    pool_gvk::DataKey,
    test::{
        ASP_MEMBERSHIP_LEVELS, KDF_DOMAIN, TestVerifier, TestVerifierClient, deploy_same_code,
        mk_mock_groth16_proof, setup_test_contracts, test_env, wasm_hash,
    },
    test_bridge::{
        Ctx, NOW, SEPOLIA, STELLAR_TESTNET, StrictVerifier, StrictVerifierClient,
        TESTNET_PASSPHRASE, accept_in, accept_out, attester_key, bytes_u256, config, cts, ctx,
        deploy_pool, do_out, err, f, field_major, hex32, hour, in_ext, mk_in, mk_out, out_ext,
        post, remote_root, sign, to_settle_time,
    },
};
use ark_bn254::{Fq, Fq2, G1Affine as ArkG1, G2Affine as ArkG2};
use asp_membership::ASPMembershipClient;
use asp_non_membership::ASPNonMembershipClient;
use contract_types::{Groth16Proof, VerificationKeyBytes};
use core::str::FromStr;
use soroban_sdk::{
    Address, Bytes, BytesN, Env, I256, String, Symbol, U256, Vec,
    crypto::bn254::{Bn254Fr, Bn254G1Affine, Bn254G2Affine},
    testutils::{Address as _, AuthorizedFunction, Ledger as _, storage::Persistent as _},
    token::{Client as TokenClient, StellarAssetClient},
};
use soroban_utils::{constants::bn256_modulus, g1_bytes_from_ark, g2_bytes_from_ark};

#[path = "test_adversarial_fixtures.rs"]
mod fixtures;

// ========== Helpers ==========

/// A second pool on the same ledger, with the same bridge verifiers, root
/// poster and attester as `c`'s: its address, token and transact verifier
/// differ.
fn second_pool(c: &Ctx) -> Ctx {
    let env = c.env.clone();
    let (pool, token, admin, transact_v) = deploy_pool(&env);
    pool.init_bridge(&config(&env, &c.poster, &c.attester, &c.out_v, &c.in_v));
    Ctx {
        env,
        pool,
        token,
        admin,
        poster: c.poster.clone(),
        transact_v,
        out_v: c.out_v.clone(),
        in_v: c.in_v.clone(),
        attester: attester_key(7),
    }
}

/// An SPP `transact` (traceable GVK mode, open policy) spending `n0` and `n1`
/// against the current root. `ext_amount < 0` withdraws to `recipient`.
fn mk_tx(c: &Ctx, n0: u32, n1: u32, ext_amount: i128, recipient: &Address) -> (Proof, ExtData) {
    let env = &c.env;
    let ext = ExtData {
        recipient: recipient.clone(),
        ext_amount: I256::from_i128(env, ext_amount),
        encrypted_output0: Bytes::new(env),
        encrypted_output1: Bytes::new(env),
    };
    let abs = U256::from_u128(env, ext_amount.unsigned_abs());
    let public_amount = if ext_amount < 0 {
        bn256_modulus(env).sub(&abs)
    } else {
        abs
    };
    let proof = Proof {
        proof: mk_mock_groth16_proof(env),
        root: c.pool.get_root(),
        input_nullifiers: soroban_sdk::vec![env, U256::from_u32(env, n0), U256::from_u32(env, n1)],
        output_commitment0: U256::from_u32(env, 0x31),
        output_commitment1: U256::from_u32(env, 0x32),
        public_amount,
        ext_data_hash: c.pool.hash_ext_data(&ext),
        asp_membership_root: U256::from_u32(env, 0),
        asp_non_membership_root: U256::from_u32(env, 0),
        output_gvk_ciphertexts: cts(env, 2, 300),
        input_gvk_ciphertexts: cts(env, 2, 400),
    };
    (proof, ext)
}

/// SPP's `transact` public signals for `deploy_pool`'s pool (D = (1, 2)).
fn accept_tx(c: &Ctx, proof: &Proof) {
    let env = &c.env;
    let mut inputs = Vec::new(env);
    let mut all = proof.input_gvk_ciphertexts.clone();
    all.append(&proof.output_gvk_ciphertexts);
    field_major(env, &mut inputs, &all);
    let eh = bytes_u256(env, &proof.ext_data_hash);
    for x in [
        U256::from_u32(env, 1),
        U256::from_u32(env, 2),
        eh.clone(),
        proof.root.clone(),
        proof.public_amount.clone(),
        eh,
    ] {
        inputs.push_back(f(env, &x));
    }
    for n in proof.input_nullifiers.iter() {
        inputs.push_back(f(env, &n));
    }
    inputs.push_back(f(env, &proof.output_commitment0));
    inputs.push_back(f(env, &proof.output_commitment1));
    StrictVerifierClient::new(env, &c.transact_v).expect(&proof.proof, &inputs);
}

fn do_tx(c: &Ctx, n0: u32, n1: u32) {
    let (p, ext) = mk_tx(c, n0, n1, 0, &Address::generate(&c.env));
    accept_tx(c, &p);
    c.pool.transact(&p, &ext, &Address::generate(&c.env));
}

fn n(c: &Ctx, v: u32) -> U256 {
    U256::from_u32(&c.env, v)
}

/// Five-second ledgers, as on the network.
const LEDGERS_PER_HOUR: u32 = 720;
/// The network's `min_persistent_ttl` (SPP's cost test uses the same value).
const NETWORK_MIN_PERSISTENT_TTL: u32 = 2_073_600;

fn live_until(c: &Ctx, key: &BridgeKey) -> u32 {
    c.env.as_contract(&c.pool.address, || {
        c.env.ledger().sequence() + c.env.storage().persistent().get_ttl(key)
    })
}

fn nullifier_live_until(c: &Ctx, v: &U256) -> u32 {
    c.env.as_contract(&c.pool.address, || {
        c.env.ledger().sequence()
            + c.env
                .storage()
                .persistent()
                .get_ttl(&DataKey::Nullifier(v.clone()))
    })
}

// ========== P-1 Double spend across functions ==========

#[test]
fn adv_nullifier_spent_by_transact_blocks_bridge_out() {
    let c = ctx();
    do_tx(&c, 0x51, 0x52);
    for (n0, n1) in [(0x51, 0x60), (0x61, 0x52)] {
        let (p, ext) = mk_out(&c, n0, n1, &n(&c, n0 + n1));
        accept_out(&c, &p);
        assert_eq!(
            err(c.pool.try_bridge_out(&p, &ext, &Address::generate(&c.env))),
            Error::AlreadySpentNullifier
        );
    }
}

#[test]
fn adv_nullifier_spent_by_bridge_out_blocks_transact() {
    let c = ctx();
    do_out(&c, 0x61, 0x62, &n(&c, 0xC1));
    for (n0, n1) in [(0x61, 0x70), (0x71, 0x62)] {
        let (p, ext) = mk_tx(&c, n0, n1, 0, &Address::generate(&c.env));
        accept_tx(&c, &p);
        assert_eq!(
            err(c.pool.try_transact(&p, &ext, &Address::generate(&c.env))),
            Error::AlreadySpentNullifier
        );
    }
}

/// The pool does not compare the two input nullifiers of one call: SPP's
/// transaction core inside `BridgeOut` does (`sameNullifiers` in
/// `policyTransaction.circom`), so no valid proof carries two equal ones. A
/// proof the verifier accepts with equal nullifiers spends the note once,
/// and the note can't be spent again.
#[test]
fn adv_bridge_out_leaves_equal_nullifiers_to_the_circuit() {
    let c = ctx();
    let (p, ext) = mk_out(&c, 0x91, 0x91, &n(&c, 0xC1));
    accept_out(&c, &p);
    c.pool.bridge_out(&p, &ext, &Address::generate(&c.env));
    assert!(c.pool.is_spent(&n(&c, 0x91)));
    let (p, ext) = mk_out(&c, 0x91, 0x92, &n(&c, 0xC2));
    accept_out(&c, &p);
    assert_eq!(
        err(c.pool.try_bridge_out(&p, &ext, &Address::generate(&c.env))),
        Error::AlreadySpentNullifier
    );
    let (p, ext) = mk_tx(&c, 0x93, 0x91, 0, &Address::generate(&c.env));
    accept_tx(&c, &p);
    assert_eq!(
        err(c.pool.try_transact(&p, &ext, &Address::generate(&c.env))),
        Error::AlreadySpentNullifier
    );
}

// ========== P-2 Double claim ==========

#[test]
fn adv_second_claim_with_new_outputs_is_refused() {
    let c = ctx();
    let env = &c.env;
    post(&c, &remote_root(env));
    let (p, ext) = mk_in(&c, 0xCA, &remote_root(env));
    accept_in(&c, &p);
    c.pool.bridge_in(&p, &ext, &Address::generate(env));
    let root = c.pool.get_root();

    // Same claim nullifier; new outputs, new delivery payloads, another
    // posted root and another deadline: everything a second proof of the
    // same C could change.
    let other_root = U256::from_u32(env, 0xBBBB);
    post(&c, &other_root);
    let ext2 = crate::BridgeInExtData {
        encrypted_output0: Bytes::from_slice(env, &[0xe0]),
        encrypted_output1: Bytes::from_slice(env, &[0xe1]),
    };
    let (mut q, _) = mk_in(&c, 0xCA, &other_root);
    q.output_commitment0 = U256::from_u32(env, 0x41);
    q.output_commitment1 = U256::from_u32(env, 0x42);
    q.deadline_bucket = hour(env) + 30;
    q.ext_data_hash = c.pool.hash_bridge_in_ext_data(&ext2);
    accept_in(&c, &q);
    assert_eq!(
        err(c.pool.try_bridge_in(&q, &ext2, &Address::generate(env))),
        Error::AlreadyClaimed
    );
    assert_eq!(c.pool.get_root(), root, "no note inserted");
}

// ========== P-3 Wrong root ==========

/// A root leaves the 90-root history after 90 newer insertions.
#[test]
fn adv_bridge_out_rejects_an_evicted_root() {
    let c = ctx();
    do_tx(&c, 1, 2);
    let old = c.pool.get_root();
    for i in 0..89u32 {
        do_tx(&c, 1000 + 2 * i, 1001 + 2 * i);
    }
    assert!(
        c.pool.is_known_root(&old),
        "still in the history after 89 insertions"
    );
    do_tx(&c, 98, 99);
    assert!(!c.pool.is_known_root(&old), "evicted by the 90th");

    let (mut p, ext) = mk_out(&c, 0xA1, 0xA2, &n(&c, 0xC1));
    p.root = old;
    accept_out(&c, &p);
    assert_eq!(
        err(c.pool.try_bridge_out(&p, &ext, &Address::generate(&c.env))),
        Error::UnknownRoot
    );
    do_out(&c, 0xA1, 0xA2, &n(&c, 0xC1));
}

#[test]
fn adv_bridge_in_refuses_a_local_outbox_root() {
    let c = ctx();
    do_out(&c, 1, 2, &n(&c, 0xC1));
    let outbox = c.pool.get_outbox_root();
    let (p, ext) = mk_in(&c, 0xCA, &outbox);
    accept_in(&c, &p);
    assert_eq!(
        err(c.pool.try_bridge_in(&p, &ext, &Address::generate(&c.env))),
        Error::UnknownRemoteRoot
    );
}

#[test]
fn adv_bridge_in_refuses_a_local_note_root() {
    let c = ctx();
    do_tx(&c, 1, 2);
    let note_root = c.pool.get_root();
    assert!(c.pool.is_known_root(&note_root));
    let (p, ext) = mk_in(&c, 0xCA, &note_root);
    accept_in(&c, &p);
    assert_eq!(
        err(c.pool.try_bridge_in(&p, &ext, &Address::generate(&c.env))),
        Error::UnknownRemoteRoot
    );
}

#[test]
fn adv_bridge_out_refuses_a_posted_remote_root() {
    let c = ctx();
    let posted = remote_root(&c.env);
    post(&c, &posted);
    let (mut p, ext) = mk_out(&c, 1, 2, &n(&c, 0xC1));
    p.root = posted;
    accept_out(&c, &p);
    assert_eq!(
        err(c.pool.try_bridge_out(&p, &ext, &Address::generate(&c.env))),
        Error::UnknownRoot
    );
}

// ========== P-4 Timing boundaries ==========

/// Claims at `deadline + at` seconds.
fn claim_at(c: &Ctx, at: u64) -> Result<(), Error> {
    post(c, &remote_root(&c.env));
    let (p, ext) = mk_in(c, 0xCA, &remote_root(&c.env));
    accept_in(c, &p);
    c.env.ledger().set_timestamp(p.deadline_bucket * 3600 + at);
    match c.pool.try_bridge_in(&p, &ext, &Address::generate(&c.env)) {
        Ok(_) => Ok(()),
        r => Err(err(r)),
    }
}

#[test]
fn adv_claim_one_second_before_the_deadline_succeeds() {
    let c = ctx();
    post(&c, &remote_root(&c.env));
    let (p, ext) = mk_in(&c, 0xCA, &remote_root(&c.env));
    accept_in(&c, &p);
    c.env.ledger().set_timestamp(p.deadline_bucket * 3600 - 1);
    c.pool.bridge_in(&p, &ext, &Address::generate(&c.env));
    assert!(c.pool.is_claimed(&n(&c, 0xCA)));
}

#[test]
fn adv_claim_at_the_deadline_is_refused() {
    assert_eq!(claim_at(&ctx(), 0), Err(Error::DeadlinePassed));
    assert_eq!(claim_at(&ctx(), 1), Err(Error::DeadlinePassed));
}

#[test]
fn adv_settle_one_second_before_the_grace_is_refused() {
    let c = ctx();
    let msg = n(&c, 0xC1);
    let p = do_out(&c, 1, 2, &msg);
    c.env
        .ledger()
        .set_timestamp(p.deadline_bucket * 3600 + 3599);
    let refund = sign(&c, &c.attester, &c.pool, &msg, 1);
    let fin = sign(&c, &c.attester, &c.pool, &msg, 2);
    assert_eq!(err(c.pool.try_refund(&msg, &refund)), Error::TooEarly);
    assert_eq!(err(c.pool.try_finalize(&msg, &fin)), Error::TooEarly);
    assert_eq!(c.pool.get_pending_message(&msg).expect("pending").status, 1);
}

#[test]
fn adv_settle_at_the_grace_succeeds() {
    let c = ctx();
    let a = n(&c, 0xC1);
    let b = n(&c, 0xC2);
    let p = do_out(&c, 1, 2, &a);
    do_out(&c, 3, 4, &b);
    c.env
        .ledger()
        .set_timestamp(p.deadline_bucket * 3600 + 3600);
    c.pool.finalize(&a, &sign(&c, &c.attester, &c.pool, &a, 2));
    c.pool.refund(&b, &sign(&c, &c.attester, &c.pool, &b, 1));
    assert_eq!(c.pool.get_pending_message(&a).expect("pending").status, 2);
    assert_eq!(c.pool.get_pending_message(&b).expect("pending").status, 3);
}

/// Three weeks of time and ledgers later, long past every TTL the pool set:
/// the refund still finds the message (automatic restoration since protocol
/// 23) and inserts the note.
#[test]
fn adv_refund_weeks_after_the_deadline_still_works() {
    let c = ctx();
    let msg = n(&c, 0xC1);
    let p = do_out(&c, 1, 2, &msg);
    let pending_until = live_until(&c, &BridgeKey::Pending(msg.clone()));
    let weeks = 3 * 7 * 24;
    c.env
        .ledger()
        .set_timestamp(p.deadline_bucket * 3600 + weeks * 3600);
    c.env.ledger().set_sequence_number(
        c.env.ledger().sequence() + u32::try_from(weeks).expect("small") * LEDGERS_PER_HOUR,
    );
    assert!(
        c.env.ledger().sequence() > pending_until,
        "the pending entry is past its TTL"
    );
    let before = c.pool.get_root();
    c.pool
        .refund(&msg, &sign(&c, &c.attester, &c.pool, &msg, 1));
    assert_eq!(c.pool.get_pending_message(&msg).expect("pending").status, 3);
    assert_ne!(c.pool.get_root(), before, "the refund note is inserted");
}

// ========== P-5 Double settlement ==========

#[test]
fn adv_refund_then_finalize_is_refused() {
    let c = ctx();
    let msg = n(&c, 0xC1);
    let p = do_out(&c, 1, 2, &msg);
    to_settle_time(&c, p.deadline_bucket);
    c.pool
        .refund(&msg, &sign(&c, &c.attester, &c.pool, &msg, 1));
    let root = c.pool.get_root();
    assert_eq!(
        err(c
            .pool
            .try_finalize(&msg, &sign(&c, &c.attester, &c.pool, &msg, 2))),
        Error::NotPending
    );
    assert_eq!(
        err(c
            .pool
            .try_refund(&msg, &sign(&c, &c.attester, &c.pool, &msg, 1))),
        Error::NotPending
    );
    assert_eq!(c.pool.get_pending_message(&msg).expect("pending").status, 3);
    assert_eq!(c.pool.get_root(), root, "no second refund note");
}

#[test]
fn adv_finalize_then_refund_is_refused() {
    let c = ctx();
    let msg = n(&c, 0xC1);
    let p = do_out(&c, 1, 2, &msg);
    to_settle_time(&c, p.deadline_bucket);
    c.pool
        .finalize(&msg, &sign(&c, &c.attester, &c.pool, &msg, 2));
    let root = c.pool.get_root();
    assert_eq!(
        err(c
            .pool
            .try_refund(&msg, &sign(&c, &c.attester, &c.pool, &msg, 1))),
        Error::NotPending
    );
    assert_eq!(c.pool.get_pending_message(&msg).expect("pending").status, 2);
    assert_eq!(c.pool.get_root(), root, "no refund note");
}

// ========== P-6 Attestation replay ==========

/// The same C is pending on two pools that share the attester: a refund
/// attestation for one is refused by the other.
#[test]
fn adv_attestation_replayed_on_a_second_pool_is_refused() {
    let a = ctx();
    let b = second_pool(&a);
    let msg = n(&a, 0xC1);
    let p = do_out(&a, 1, 2, &msg);
    do_out(&b, 1, 2, &msg);
    to_settle_time(&a, p.deadline_bucket);
    for status in [1u32, 2] {
        let on_a = sign(&a, &a.attester, &a.pool, &msg, status);
        let r = if status == 1 {
            b.pool.try_refund(&msg, &on_a)
        } else {
            b.pool.try_finalize(&msg, &on_a)
        };
        assert_eq!(err(r), Error::InvalidAttestation);
    }
    a.pool
        .refund(&msg, &sign(&a, &a.attester, &a.pool, &msg, 1));
    b.pool
        .finalize(&msg, &sign(&b, &b.attester, &b.pool, &msg, 2));
}

// ========== P-7 Field-size inputs ==========

/// Every caller-supplied `bridge_out` value set to r, and to v + r for a
/// value v the verifier accepted (which the verifier would read as v: a
/// second nullifier for the same note).
#[test]
fn adv_bridge_out_refuses_r_in_every_field() {
    let c = ctx();
    let env = &c.env;
    let r = bn256_modulus(env);
    // 5 U256 fields + 2 nullifiers + 6 ciphertexts x 5 fields.
    for i in 0..37u32 {
        for alias in [false, true] {
            let (mut p, ext) = mk_out(&c, 1, 2, &n(&c, 3));
            accept_out(&c, &p);
            let bad = |v: &U256| if alias { v.add(&r) } else { r.clone() };
            match i {
                0 => p.root = bad(&p.root),
                1 => p.change_commitment0 = bad(&p.change_commitment0),
                2 => p.change_commitment1 = bad(&p.change_commitment1),
                3 => p.bridge_message = bad(&p.bridge_message),
                4 => p.refund_commitment = bad(&p.refund_commitment),
                5 | 6 => {
                    let k = i - 5;
                    p.input_nullifiers
                        .set(k, bad(&p.input_nullifiers.get(k).expect("2")));
                }
                _ => {
                    let (k, field) = ((i - 7) / 5, (i - 7) % 5);
                    let mut ct = p.ciphertexts.get(k).expect("6");
                    match field {
                        0 => ct.r.x = bad(&ct.r.x),
                        1 => ct.r.y = bad(&ct.r.y),
                        2 => ct.c1 = bad(&ct.c1),
                        3 => ct.c2 = bad(&ct.c2),
                        _ => ct.c3 = bad(&ct.c3),
                    }
                    p.ciphertexts.set(k, ct);
                }
            }
            let expected = if i == 0 {
                Error::UnknownRoot
            } else {
                Error::NonCanonicalPublicInput
            };
            assert_eq!(
                err(c.pool.try_bridge_out(&p, &ext, &Address::generate(env))),
                expected,
                "field {i}, alias {alias}"
            );
        }
    }
    assert!(!c.pool.is_spent(&n(&c, 1)) && !c.pool.is_spent(&n(&c, 2)));
}

#[test]
fn adv_bridge_in_refuses_r_in_every_field() {
    let c = ctx();
    let env = &c.env;
    let r = bn256_modulus(env);
    post(&c, &remote_root(env));
    assert_eq!(
        err(c.pool.try_post_remote_root(&r)),
        Error::NonCanonicalPublicInput
    );
    assert_eq!(
        err(c.pool.try_post_remote_root(&remote_root(env).add(&r))),
        Error::NonCanonicalPublicInput
    );
    // remote root, claim nullifier, 2 commitments, 2 ciphertexts x 5 fields.
    for i in 0..14u32 {
        for alias in [false, true] {
            let (mut p, ext) = mk_in(&c, 0xCA, &remote_root(env));
            accept_in(&c, &p);
            let bad = |v: &U256| if alias { v.add(&r) } else { r.clone() };
            match i {
                0 => p.remote_root = bad(&p.remote_root),
                1 => p.claim_nullifier = bad(&p.claim_nullifier),
                2 => p.output_commitment0 = bad(&p.output_commitment0),
                3 => p.output_commitment1 = bad(&p.output_commitment1),
                _ => {
                    let (k, field) = ((i - 4) / 5, (i - 4) % 5);
                    let mut ct = p.ciphertexts.get(k).expect("2");
                    match field {
                        0 => ct.r.x = bad(&ct.r.x),
                        1 => ct.r.y = bad(&ct.r.y),
                        2 => ct.c1 = bad(&ct.c1),
                        3 => ct.c2 = bad(&ct.c2),
                        _ => ct.c3 = bad(&ct.c3),
                    }
                    p.ciphertexts.set(k, ct);
                }
            }
            let expected = if i == 0 {
                Error::UnknownRemoteRoot
            } else {
                Error::NonCanonicalPublicInput
            };
            assert_eq!(
                err(c.pool.try_bridge_in(&p, &ext, &Address::generate(env))),
                expected,
                "field {i}, alias {alias}"
            );
        }
    }
    // The claim, then the same claim nullifier plus r (a second claim of C).
    let (p, ext) = mk_in(&c, 0xCA, &remote_root(env));
    accept_in(&c, &p);
    c.pool.bridge_in(&p, &ext, &Address::generate(env));
    let (mut q, ext) = mk_in(&c, 0xCA, &remote_root(env));
    q.claim_nullifier = q.claim_nullifier.add(&r);
    q.output_commitment0 = U256::from_u32(env, 0x51);
    accept_in(&c, &q);
    assert_eq!(
        err(c.pool.try_bridge_in(&q, &ext, &Address::generate(env))),
        Error::NonCanonicalPublicInput
    );
}

/// r - 1, the largest canonical value, passes every range check and reaches
/// the verifier: the strict verifier accepts it, so the call succeeds.
#[test]
fn adv_bridge_out_accepts_r_minus_one_in_every_field() {
    let c = ctx();
    let env = &c.env;
    let top = bn256_modulus(env).sub(&U256::from_u32(env, 1));
    // 4 U256 fields + 2 nullifiers + 6 ciphertexts x 5 fields (the root
    // must be a known root, so it is not set). The second nullifier case
    // spends r - 1 again, so it runs on a second pool.
    let other = second_pool(&c);
    for i in 0..36u32 {
        let pool = if i == 5 { &other } else { &c };
        let (mut p, ext) = mk_out(pool, 1000 + 2 * i, 1001 + 2 * i, &n(&c, 5000 + i));
        match i {
            0 => p.change_commitment0 = top.clone(),
            1 => p.change_commitment1 = top.clone(),
            2 => p.refund_commitment = top.clone(),
            3 => p.bridge_message = top.clone(),
            4 | 5 => p.input_nullifiers.set(i - 4, top.clone()),
            _ => {
                let (k, field) = ((i - 6) / 5, (i - 6) % 5);
                let mut ct = p.ciphertexts.get(k).expect("6");
                match field {
                    0 => ct.r.x = top.clone(),
                    1 => ct.r.y = top.clone(),
                    2 => ct.c1 = top.clone(),
                    3 => ct.c2 = top.clone(),
                    _ => ct.c3 = top.clone(),
                }
                p.ciphertexts.set(k, ct);
            }
        }
        accept_out(pool, &p);
        pool.pool.bridge_out(&p, &ext, &Address::generate(env));
    }
    assert!(c.pool.get_pending_message(&top).is_some());
    assert!(c.pool.is_spent(&top) && other.pool.is_spent(&top));
}

/// The largest deadlines answer a pool error, never an arithmetic panic.
#[test]
fn adv_max_deadline_bucket_does_not_overflow() {
    let c = ctx();
    let env = &c.env;
    let (mut p, ext) = mk_out(&c, 1, 2, &n(&c, 3));
    p.deadline_bucket = u64::MAX;
    accept_out(&c, &p);
    assert_eq!(
        err(c.pool.try_bridge_out(&p, &ext, &Address::generate(env))),
        Error::InvalidDeadline
    );

    post(&c, &remote_root(env));
    for (bucket, expected) in [
        (u64::MAX, Error::Overflow),
        (u64::MAX / 3600 + 1, Error::Overflow),
        // No overflow: the claim reaches the verifier, which did not accept it.
        (u64::MAX / 3600, Error::InvalidProof),
    ] {
        let (mut q, ext) = mk_in(&c, 0xCA, &remote_root(env));
        q.deadline_bucket = bucket;
        assert_eq!(
            err(c.pool.try_bridge_in(&q, &ext, &Address::generate(env))),
            expected,
            "bucket {bucket}"
        );
    }
    // A registered proof with the largest representable deadline: the pool
    // passes the whole u64 to the verifier as one field element.
    let (mut q, ext) = mk_in(&c, 0xCA, &remote_root(env));
    q.deadline_bucket = u64::MAX / 3600;
    accept_in(&c, &q);
    c.pool.bridge_in(&q, &ext, &Address::generate(env));
}

// ========== P-10 Authorisation ==========

#[test]
fn adv_bridge_out_requires_the_sender_auth() {
    let c = ctx();
    let sender = Address::generate(&c.env);
    let (p, ext) = mk_out(&c, 1, 2, &n(&c, 3));
    accept_out(&c, &p);
    c.env.mock_auths(&[]);
    assert!(
        matches!(c.pool.try_bridge_out(&p, &ext, &sender), Err(Err(_))),
        "a host auth error, not a pool error"
    );
    assert!(!c.pool.is_spent(&n(&c, 1)));

    c.env.mock_all_auths();
    let (p, ext) = mk_out(&c, 1, 2, &n(&c, 3));
    c.pool.bridge_out(&p, &ext, &sender);
    let auths = c.env.auths();
    assert_eq!(
        auths.len(),
        1,
        "only the sender's authorization is asked for"
    );
    assert_eq!(auths[0].0, sender);
    match &auths[0].1.function {
        AuthorizedFunction::Contract((pool, name, _)) => {
            assert_eq!(pool, &c.pool.address);
            assert_eq!(name, &Symbol::new(&c.env, "bridge_out"));
        }
        other => panic!("unexpected authorization {other:?}"),
    }
}

#[test]
fn adv_bridge_in_requires_the_sender_auth() {
    let c = ctx();
    let sender = Address::generate(&c.env);
    post(&c, &remote_root(&c.env));
    let (p, ext) = mk_in(&c, 0xCA, &remote_root(&c.env));
    accept_in(&c, &p);
    c.env.mock_auths(&[]);
    assert!(
        matches!(c.pool.try_bridge_in(&p, &ext, &sender), Err(Err(_))),
        "a host auth error, not a pool error"
    );
    assert!(!c.pool.is_claimed(&n(&c, 0xCA)));

    c.env.mock_all_auths();
    let (p, ext) = mk_in(&c, 0xCA, &remote_root(&c.env));
    c.pool.bridge_in(&p, &ext, &sender);
    let auths = c.env.auths();
    assert_eq!(
        auths.len(),
        1,
        "only the sender's authorization is asked for"
    );
    assert_eq!(auths[0].0, sender);
    match &auths[0].1.function {
        AuthorizedFunction::Contract((pool, name, _)) => {
            assert_eq!(pool, &c.pool.address);
            assert_eq!(name, &Symbol::new(&c.env, "bridge_in"));
        }
        other => panic!("unexpected authorization {other:?}"),
    }
}

/// `finalize` and `refund` ask for no authorization at all: anyone can
/// submit a valid attestation, and nothing else settles a message.
#[test]
fn adv_settlement_needs_only_a_valid_attestation() {
    let c = ctx();
    let a = n(&c, 0xC1);
    let b = n(&c, 0xC2);
    let p = do_out(&c, 1, 2, &a);
    do_out(&c, 3, 4, &b);
    to_settle_time(&c, p.deadline_bucket);
    c.env.mock_auths(&[]);
    c.pool.finalize(&a, &sign(&c, &c.attester, &c.pool, &a, 2));
    assert!(c.env.auths().is_empty());
    c.pool.refund(&b, &sign(&c, &c.attester, &c.pool, &b, 1));
    assert!(c.env.auths().is_empty());
    // Without a valid attestation nothing settles, whoever calls.
    let d = n(&c, 0xC3);
    c.env.mock_all_auths();
    do_out(&c, 5, 6, &d);
    c.env
        .ledger()
        .set_timestamp(c.env.ledger().timestamp() + 48 * 3600 + 3600);
    assert_eq!(
        err(c
            .pool
            .try_refund(&d, &sign(&c, &attester_key(9), &c.pool, &d, 1))),
        Error::InvalidAttestation
    );
}

/// The reviewed exported interface. Each name is checked to be exported (its
/// contract-spec entry must exist), and the `#[contractimpl]` blocks of the
/// pool's sources must export nothing else: a new entry point fails this test
/// until it is reviewed and added here.
#[test]
fn adv_interface_is_the_reviewed_list() {
    macro_rules! reviewed {
        ($($name:ident: $why:literal),* $(,)?) => {{
            $( let _ = PoolGvkContract::$name; )*
            [$( (stringify!($name), $why) ),*]
        }};
    }
    // `spec_xdr_<fn>` is generated for every exported function only.
    let list = reviewed!(
        spec_xdr___constructor: "deploy only; every configuration value is set here",
        spec_xdr_transact: "SPP, proof-gated",
        spec_xdr_bridge_out: "proof-gated, sender auth",
        spec_xdr_bridge_in: "proof-gated, sender auth",
        spec_xdr_finalize: "attestation-gated (P-5, P-6)",
        spec_xdr_refund: "attestation-gated (P-5, P-6)",
        spec_xdr_post_remote_root: "root poster only (TA-3)",
        spec_xdr_add_liquidity: "admin only, pays in, never out",
        spec_xdr_init_bridge: "admin only, once",
        spec_xdr_update_asp_membership: "admin only, same Wasm, unused under policy 0 (TA-12)",
        spec_xdr_update_asp_non_membership: "admin only, same Wasm, unused under policy 0 (TA-12)",
        spec_xdr_update_admin: "SPP admin transfer, two-step",
        spec_xdr_accept_admin: "SPP admin transfer, two-step",
        spec_xdr_cancel_admin_transfer: "SPP admin transfer, two-step",
        spec_xdr_pause_deposits: "SPP admin, blocks deposits only",
        spec_xdr_unpause_deposits: "SPP admin",
        spec_xdr_get_admin: "read",
        spec_xdr_get_pending_admin: "read",
        spec_xdr_get_admin_view_key: "read",
        spec_xdr_get_gvk_mode: "read",
        spec_xdr_get_kdf_domain: "read",
        spec_xdr_get_policy_flags: "read",
        spec_xdr_deposits_paused: "read",
        spec_xdr_get_root: "read",
        spec_xdr_is_known_root: "read",
        spec_xdr_is_spent: "read",
        spec_xdr_get_asp_wasm_hashes: "read",
        spec_xdr_get_asp_membership_root: "read",
        spec_xdr_get_asp_non_membership_root: "read",
        spec_xdr_get_bridge_config: "read",
        spec_xdr_chain_id: "read",
        spec_xdr_get_outbox_root: "read",
        spec_xdr_outbox_next_index: "read",
        spec_xdr_is_known_remote_root: "read",
        spec_xdr_is_claimed: "read",
        spec_xdr_get_pending_message: "read",
        spec_xdr_attestation_digest: "pure",
        spec_xdr_hash_ext_data: "pure",
        spec_xdr_hash_bridge_out_ext_data: "pure",
        spec_xdr_hash_bridge_in_ext_data: "pure",
    );
    let mut reviewed: alloc::vec::Vec<&str> = list
        .iter()
        .map(|(n, _)| n.trim_start_matches("spec_xdr_"))
        .collect();
    reviewed.sort_unstable();

    let mut exported = alloc::vec::Vec::new();
    for src in [
        include_str!("pool_gvk.rs"),
        include_str!("pool_gvk/bridge.rs"),
    ] {
        exported.extend(contractimpl_fns(src));
    }
    exported.sort_unstable();
    // No other non-test source declares an exported implementation, in any
    // form (`#[contractimpl(...)]` included).
    let src = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut stack = alloc::vec![src.clone()];
    while let Some(dir) = stack.pop() {
        for entry in std::fs::read_dir(&dir).expect("src dir") {
            let path = entry.expect("entry").path();
            if path.is_dir() {
                stack.push(path);
                continue;
            }
            let rel = path
                .strip_prefix(&src)
                .expect("under src")
                .to_string_lossy()
                .into_owned();
            if rel.starts_with("test") || !rel.ends_with(".rs") {
                continue;
            }
            let text = std::fs::read_to_string(&path).expect("source");
            // Attribute lines only, not mentions in comments.
            let any = text
                .lines()
                .filter(|l| l.trim_start().starts_with("#[contractimpl"))
                .count();
            let plain = text.lines().filter(|l| *l == "#[contractimpl]").count();
            match rel.as_str() {
                "pool_gvk.rs" | "pool_gvk/bridge.rs" => assert_eq!(
                    any, plain,
                    "{rel}: a #[contractimpl] form this test does not scan"
                ),
                _ => assert_eq!(any, 0, "{rel} exports functions this test does not scan"),
            }
        }
    }
    assert_eq!(
        exported, reviewed,
        "the exported interface changed: review the new function and add it here"
    );
}

/// Names of the `pub fn`s directly inside each `#[contractimpl]` block.
fn contractimpl_fns(src: &str) -> alloc::vec::Vec<&str> {
    let mut out = alloc::vec::Vec::new();
    let mut rest = src;
    while let Some(at) = rest.find("\n#[contractimpl]\n") {
        rest = &rest[at + 1..];
        let open = rest.find('{').expect("impl block");
        let mut depth = 0i32;
        let mut end = open;
        for (i, ch) in rest[open..].char_indices() {
            match ch {
                '{' => depth += 1,
                '}' => {
                    depth -= 1;
                    if depth == 0 {
                        end = open + i;
                        break;
                    }
                }
                _ => {}
            }
        }
        for line in rest[open..end].lines() {
            if let Some(sig) = line.strip_prefix("    pub fn ") {
                let name_end = sig.find(['(', '<']).expect("fn name");
                out.push(&sig[..name_end]);
            }
        }
        rest = &rest[end..];
    }
    out
}

// ========== P-11 Admin abuse ==========

fn asp_trees(c: &Ctx) -> (Address, Address) {
    c.env.as_contract(&c.pool.address, || {
        let i = c.env.storage().instance();
        (
            i.get(&DataKey::ASPMembership).expect("tree"),
            i.get(&DataKey::ASPNonMembership).expect("tree"),
        )
    })
}

/// Proofs made before the admin swaps both ASP trees still pass after it,
/// with the same public inputs: under policy 0 no tree is read.
#[test]
fn adv_asp_tree_swap_changes_nothing_under_the_open_policy() {
    let c = ctx();
    let env = &c.env;
    assert_eq!(c.pool.get_policy_flags(), 0);
    post(&c, &remote_root(env));
    let (tp, text) = mk_tx(&c, 1, 2, 0, &Address::generate(env));
    accept_tx(&c, &tp);
    let (op, oext) = mk_out(&c, 3, 4, &n(&c, 0xC1));
    let (ip, iext) = mk_in(&c, 0xCA, &remote_root(env));
    accept_in(&c, &ip);

    let (m, nm) = asp_trees(&c);
    let new_m = deploy_same_code(env, &m, (c.admin.clone(), ASP_MEMBERSHIP_LEVELS));
    let new_nm = deploy_same_code(env, &nm, (c.admin.clone(),));
    // Non-empty trees, so their roots differ from the trees they replace.
    let (old_m_root, old_nm_root) = (
        ASPMembershipClient::new(env, &m).get_root(),
        ASPNonMembershipClient::new(env, &nm).get_root(),
    );
    ASPMembershipClient::new(env, &new_m).insert_leaf(&U256::from_u32(env, 0x1EAF));
    ASPNonMembershipClient::new(env, &new_nm)
        .insert_leaf(&U256::from_u32(env, 0x0BAD), &U256::from_u32(env, 1));
    assert_ne!(ASPMembershipClient::new(env, &new_m).get_root(), old_m_root);
    assert_ne!(
        ASPNonMembershipClient::new(env, &new_nm).get_root(),
        old_nm_root
    );
    c.pool.update_asp_membership(&new_m);
    c.pool.update_asp_non_membership(&new_nm);
    assert_eq!(asp_trees(&c), (new_m, new_nm));

    c.pool.transact(&tp, &text, &Address::generate(env));
    // bridge_out's root is the one before the transact: still in the history.
    accept_out(&c, &op);
    c.pool.bridge_out(&op, &oext, &Address::generate(env));
    c.pool.bridge_in(&ip, &iext, &Address::generate(env));
}

/// No function changes `policy_flags`: every admin function runs and the
/// stored value stays 0.
#[test]
fn adv_policy_flags_cannot_change_after_construction() {
    let c = ctx();
    let env = &c.env;
    let stored = || -> u32 {
        env.as_contract(&c.pool.address, || {
            env.storage()
                .instance()
                .get(&DataKey::PolicyFlags)
                .expect("flags")
        })
    };
    assert_eq!((c.pool.get_policy_flags(), stored()), (0, 0));
    let (m, nm) = asp_trees(&c);
    c.pool.update_asp_membership(&deploy_same_code(
        env,
        &m,
        (c.admin.clone(), ASP_MEMBERSHIP_LEVELS),
    ));
    c.pool
        .update_asp_non_membership(&deploy_same_code(env, &nm, (c.admin.clone(),)));
    c.pool.pause_deposits();
    c.pool.unpause_deposits();
    StellarAssetClient::new(env, &c.token).mint(&c.admin, &10);
    c.pool.add_liquidity(&10);
    assert!(
        c.pool
            .try_init_bridge(&config(env, &c.poster, &c.attester, &c.out_v, &c.in_v))
            .is_err()
    );
    let next = Address::generate(env);
    c.pool.update_admin(&next);
    c.pool.accept_admin();
    assert_eq!(c.pool.get_admin(), next);
    assert_eq!((c.pool.get_policy_flags(), stored()), (0, 0));
}

// ========== P-12 Liquidity ==========

/// The withdrawal passes every pool check and fails in the token transfer.
/// The Stellar Asset Contract's `BalanceError` is contract error 10, which
/// the pool lets through and a client decodes as the pool's own code 10,
/// `WrongExtHash` (see the PR #16 findings): the ext-data hash is checked to
/// be right first, so that is the only way this call can answer 10.
fn assert_token_balance_error(c: &Ctx, p: &Proof, ext: &ExtData) {
    assert_eq!(
        p.ext_data_hash,
        c.pool.hash_ext_data(ext),
        "the ext-data hash is correct"
    );
    assert_eq!(
        err(c.pool.try_transact(p, ext, &Address::generate(&c.env))),
        Error::WrongExtHash,
        "the token's BalanceError (10)"
    );
}

#[test]
fn adv_withdrawal_above_the_pool_balance_fails_atomically() {
    let c = ctx();
    let env = &c.env;
    let t = TokenClient::new(env, &c.token);
    StellarAssetClient::new(env, &c.token).mint(&c.admin, &5_000_000);
    c.pool.add_liquidity(&5_000_000);
    let root = c.pool.get_root();
    let recipient = Address::generate(env);

    let (p, ext) = mk_tx(&c, 1, 2, -5_000_001, &recipient);
    accept_tx(&c, &p);
    assert_token_balance_error(&c, &p, &ext);
    assert!(
        !c.pool.is_spent(&n(&c, 1)) && !c.pool.is_spent(&n(&c, 2)),
        "nullifiers not marked"
    );
    assert_eq!(c.pool.get_root(), root, "no note inserted");
    assert_eq!(
        (t.balance(&c.pool.address), t.balance(&recipient)),
        (5_000_000, 0)
    );

    // The same notes withdraw what the pool holds.
    let (p, ext) = mk_tx(&c, 1, 2, -5_000_000, &recipient);
    accept_tx(&c, &p);
    c.pool.transact(&p, &ext, &Address::generate(env));
    assert_eq!(
        (t.balance(&c.pool.address), t.balance(&recipient)),
        (0, 5_000_000)
    );
}

/// A claim the pool can't pay yet stays withdrawable: the withdrawal fails
/// without spending the notes and passes once liquidity is added.
#[test]
fn adv_claim_beyond_liquidity_is_withdrawable_after_add_liquidity() {
    let c = ctx();
    let env = &c.env;
    let t = TokenClient::new(env, &c.token);
    post(&c, &remote_root(env));
    let (q, qext) = mk_in(&c, 0xCA, &remote_root(env));
    accept_in(&c, &q);
    c.pool.bridge_in(&q, &qext, &Address::generate(env));
    assert_eq!(t.balance(&c.pool.address), 0);

    let recipient = Address::generate(env);
    let (p, ext) = mk_tx(&c, 0x5E, 0x5F, -20_000_000, &recipient);
    accept_tx(&c, &p);
    assert_token_balance_error(&c, &p, &ext);
    assert!(!c.pool.is_spent(&n(&c, 0x5E)));

    StellarAssetClient::new(env, &c.token).mint(&c.admin, &20_000_000);
    c.pool.add_liquidity(&20_000_000);
    let (p, ext) = mk_tx(&c, 0x5E, 0x5F, -20_000_000, &recipient);
    c.pool.transact(&p, &ext, &Address::generate(env));
    assert_eq!(t.balance(&recipient), 20_000_000);
}

// ========== P-13 Cross-pool replay ==========

/// Pool B shares A's verifier contracts and has the same note root, so only
/// the pool-bound ext-data hash stops the replay.
#[test]
fn adv_bridge_out_proof_replayed_on_another_pool_is_refused() {
    let a = ctx();
    let b = second_pool(&a);
    let env = &a.env;
    let (p, ext) = mk_out(&a, 1, 2, &n(&a, 0xC1));
    accept_out(&a, &p);
    assert_eq!(p.root, b.pool.get_root());
    assert_eq!(
        err(b.pool.try_bridge_out(&p, &ext, &Address::generate(env))),
        Error::WrongExtHash
    );
    let (mut p2, _) = mk_out(&a, 1, 2, &n(&a, 0xC1));
    p2.ext_data_hash = b.pool.hash_bridge_out_ext_data(&ext);
    assert_eq!(
        err(b.pool.try_bridge_out(&p2, &ext, &Address::generate(env))),
        Error::InvalidProof
    );
    a.pool.bridge_out(&p, &ext, &Address::generate(env));
}

#[test]
fn adv_bridge_in_proof_replayed_on_another_pool_is_refused() {
    let a = ctx();
    let b = second_pool(&a);
    let env = &a.env;
    let root = remote_root(env);
    post(&a, &root);
    post(&b, &root);
    let (p, ext) = mk_in(&a, 0xCA, &root);
    accept_in(&a, &p);
    assert_eq!(
        err(b.pool.try_bridge_in(&p, &ext, &Address::generate(env))),
        Error::WrongExtHash
    );
    let (mut p2, _) = mk_in(&a, 0xCA, &root);
    p2.ext_data_hash = b.pool.hash_bridge_in_ext_data(&ext);
    assert_eq!(
        err(b.pool.try_bridge_in(&p2, &ext, &Address::generate(env))),
        Error::InvalidProof
    );
    a.pool.bridge_in(&p, &ext, &Address::generate(env));
    assert!(!b.pool.is_claimed(&n(&a, 0xCA)));
}

// ========== P-16 Storage expiry ==========

/// Far past every TTL (and past the network's maximum TTL), so each entry
/// the pool wrote is archived.
const FAR_LEDGER: u32 = 7_000_000;

#[test]
fn adv_expired_claim_nullifier_never_reads_as_unclaimed() {
    let c = ctx();
    post(&c, &remote_root(&c.env));
    let (p, ext) = mk_in(&c, 0xCA, &remote_root(&c.env));
    accept_in(&c, &p);
    c.pool.bridge_in(&p, &ext, &Address::generate(&c.env));
    let until = live_until(&c, &BridgeKey::ClaimNullifier(n(&c, 0xCA)));
    let live_until_at_post = live_until(&c, &BridgeKey::RemoteRoot(remote_root(&c.env)));
    c.env.ledger().set_sequence_number(FAR_LEDGER);
    assert!(FAR_LEDGER > until);
    assert!(c.pool.is_claimed(&n(&c, 0xCA)));
    let (p, ext) = mk_in(&c, 0xCA, &remote_root(&c.env));
    assert_eq!(
        err(c.pool.try_bridge_in(&p, &ext, &Address::generate(&c.env))),
        Error::AlreadyClaimed
    );
    // The posted remote root is archived too: it is restored, not read as
    // unknown, so another message under it is still claimable.
    assert!(FAR_LEDGER > live_until_at_post);
    assert!(c.pool.is_known_remote_root(&remote_root(&c.env)));
    let (p, ext) = mk_in(&c, 0xCB, &remote_root(&c.env));
    accept_in(&c, &p);
    c.pool.bridge_in(&p, &ext, &Address::generate(&c.env));
    assert!(c.pool.is_claimed(&n(&c, 0xCB)));
}

#[test]
fn adv_expired_spent_nullifier_never_reads_as_unspent() {
    let c = ctx();
    do_tx(&c, 1, 2);
    do_out(&c, 3, 4, &n(&c, 0xC1));
    let until = [1, 2, 3, 4].map(|v| nullifier_live_until(&c, &n(&c, v)));
    c.env.ledger().set_sequence_number(FAR_LEDGER);
    for (v, t) in [1, 2, 3, 4].into_iter().zip(until) {
        assert!(FAR_LEDGER > t);
        assert!(c.pool.is_spent(&n(&c, v)), "nullifier {v}");
    }
    let (p, ext) = mk_out(&c, 1, 5, &n(&c, 0xC2));
    accept_out(&c, &p);
    assert_eq!(
        err(c.pool.try_bridge_out(&p, &ext, &Address::generate(&c.env))),
        Error::AlreadySpentNullifier
    );
    let (p, ext) = mk_tx(&c, 6, 3, 0, &Address::generate(&c.env));
    accept_tx(&c, &p);
    assert_eq!(
        err(c.pool.try_transact(&p, &ext, &Address::generate(&c.env))),
        Error::AlreadySpentNullifier
    );
}

/// With the network's minimum persistent TTL, a message with the longest
/// deadline is still live when it can be settled; settling renews it. Past
/// its TTL it is restored, never read as absent.
#[test]
fn adv_pending_message_is_renewed_until_settlement() {
    let c = ctx();
    c.env
        .ledger()
        .set_min_persistent_entry_ttl(NETWORK_MIN_PERSISTENT_TTL);
    let msg = n(&c, 0xC1);
    let (mut p, ext) = mk_out(&c, 1, 2, &msg);
    p.deadline_bucket = hour(&c.env) + 48;
    accept_out(&c, &p);
    c.pool.bridge_out(&p, &ext, &Address::generate(&c.env));
    let key = BridgeKey::Pending(msg.clone());
    let settle_ledger = c.env.ledger().sequence() + 50 * LEDGERS_PER_HOUR;
    // The margin comes from the network's minimum TTL, not from the pool:
    // `bridge_out` extends `Pending(C)` by at most a day (see the PR #16
    // findings for task 2.6).
    assert!(
        live_until(&c, &key) > settle_ledger,
        "live until the settlement window opens"
    );

    to_settle_time(&c, p.deadline_bucket);
    c.env.ledger().set_sequence_number(settle_ledger);
    c.pool
        .finalize(&msg, &sign(&c, &c.attester, &c.pool, &msg, 2));
    assert!(
        live_until(&c, &key) > settle_ledger + NETWORK_MIN_PERSISTENT_TTL / 2,
        "renewed on settlement"
    );

    // A second message past its TTL (SDK minimum TTL): restored, settled.
    let d = ctx();
    let other = n(&d, 0xC2);
    let q = do_out(&d, 1, 2, &other);
    let until = live_until(&d, &BridgeKey::Pending(other.clone()));
    to_settle_time(&d, q.deadline_bucket);
    d.env.ledger().set_sequence_number(until + 1);
    assert_eq!(
        d.pool
            .get_pending_message(&other)
            .expect("restored, not absent")
            .status,
        1
    );
    d.pool
        .refund(&other, &sign(&d, &d.attester, &d.pool, &other, 1));
}

// ========== P-17 Tree exhaustion ==========

fn set_outbox_next_index(c: &Ctx, next: u64) {
    c.env.as_contract(&c.pool.address, || {
        let s = c.env.storage().persistent();
        let mut state: TreeState = s.get(&BridgeKey::OutboxState).expect("outbox");
        state.next_index = next;
        s.set(&BridgeKey::OutboxState, &state);
    });
}

#[test]
fn adv_bridge_out_refuses_an_insertion_into_a_full_outbox() {
    let c = ctx();
    let full = 1u64 << 20;
    set_outbox_next_index(&c, full - 2);
    do_out(&c, 1, 2, &n(&c, 0xC1));
    assert_eq!(c.pool.outbox_next_index(), full);

    let root = c.pool.get_root();
    let (p, ext) = mk_out(&c, 3, 4, &n(&c, 0xC2));
    accept_out(&c, &p);
    assert_eq!(
        err(c.pool.try_bridge_out(&p, &ext, &Address::generate(&c.env))),
        Error::MerkleTreeFull
    );
    assert!(!c.pool.is_spent(&n(&c, 3)), "nullifiers not marked");
    assert_eq!(c.pool.get_root(), root, "change notes not inserted");
    assert!(c.pool.get_pending_message(&n(&c, 0xC2)).is_none());
}

// ========== Real proofs (P-8, P-9, C-11) ==========

// The committed verification keys, in the three forms the repository holds:
// the snarkjs JSON the deploy script builds the verifier contracts from, and
// the Rust constants and Soroban bytes generated from it.
#[path = "../../../deployments/zkross/circuit_keys/bridge_in_vk_const.rs"]
mod bridge_in_vk;
#[path = "../../../deployments/zkross/circuit_keys/bridge_out_vk_const.rs"]
mod bridge_out_vk;
#[path = "../../../deployments/testnet/circuit_keys/policy_tx_2_2_gvk_T_vk_const.rs"]
mod transact_vk;

const OUT_VK_JSON: &str =
    include_str!("../../../deployments/zkross/circuit_keys/bridge_out_vk.json");
const IN_VK_JSON: &str = include_str!("../../../deployments/zkross/circuit_keys/bridge_in_vk.json");
const OUT_VK_BIN: &[u8] =
    include_bytes!("../../../deployments/zkross/circuit_keys/bridge_out_vk_soroban.bin");
const IN_VK_BIN: &[u8] =
    include_bytes!("../../../deployments/zkross/circuit_keys/bridge_in_vk_soroban.bin");
const DEPLOY_SCRIPT: &str = include_str!("../../../../scripts/testnet/deploy-stellar.sh");

fn vk_from_consts(
    env: &Env,
    alpha: &[u8; 64],
    beta: &[u8; 128],
    gamma: &[u8; 128],
    delta: &[u8; 128],
    ic: &[[u8; 64]],
) -> VerificationKeyBytes {
    let mut v = Vec::new(env);
    for p in ic {
        v.push_back(BytesN::from_array(env, p));
    }
    VerificationKeyBytes {
        alpha: BytesN::from_array(env, alpha),
        beta: BytesN::from_array(env, beta),
        gamma: BytesN::from_array(env, gamma),
        delta: BytesN::from_array(env, delta),
        ic: v,
    }
}

fn out_vk(env: &Env) -> VerificationKeyBytes {
    use bridge_out_vk::*;
    vk_from_consts(env, &VK_ALPHA, &VK_BETA, &VK_GAMMA, &VK_DELTA, &VK_IC)
}

fn transact_vk(env: &Env) -> VerificationKeyBytes {
    use transact_vk::*;
    vk_from_consts(env, &VK_ALPHA, &VK_BETA, &VK_GAMMA, &VK_DELTA, &VK_IC)
}

fn in_vk(env: &Env) -> VerificationKeyBytes {
    use bridge_in_vk::*;
    vk_from_consts(env, &VK_ALPHA, &VK_BETA, &VK_GAMMA, &VK_DELTA, &VK_IC)
}

/// The `n` quoted strings after `"key"` in a snarkjs key file.
fn json_strings<'a>(json: &'a str, key: &str, n: usize) -> alloc::vec::Vec<&'a str> {
    let mut rest = &json[json.find(&alloc::format!("\"{key}\"")).expect("key") + key.len() + 2..];
    let mut out = alloc::vec::Vec::new();
    while out.len() < n {
        let open = rest.find('"').expect("string");
        let close = open + 1 + rest[open + 1..].find('"').expect("string end");
        out.push(&rest[open + 1..close]);
        rest = &rest[close + 1..];
    }
    out
}

fn fq(s: &str) -> Fq {
    Fq::from_str(s).expect("decimal")
}

/// The JSON key converted as the verifier's build script converts it.
fn vk_from_json(env: &Env, json: &str) -> VerificationKeyBytes {
    let g1 = |v: &[&str]| {
        BytesN::from_array(
            env,
            &g1_bytes_from_ark(ArkG1::new_unchecked(fq(v[0]), fq(v[1]))),
        )
    };
    let g2 = |v: &[&str]| {
        let x = Fq2::new(fq(v[0]), fq(v[1]));
        let y = Fq2::new(fq(v[2]), fq(v[3]));
        BytesN::from_array(env, &g2_bytes_from_ark(ArkG2::new_unchecked(x, y)))
    };
    let n_public: usize = {
        let at = json.find("\"nPublic\"").expect("nPublic") + 10;
        let digits: alloc::string::String = json[at..]
            .chars()
            .skip_while(|c| !c.is_ascii_digit())
            .take_while(char::is_ascii_digit)
            .collect();
        digits.parse().expect("count")
    };
    let ic_strings = json_strings(json, "IC", 3 * (n_public + 1));
    let mut ic = Vec::new(env);
    for p in ic_strings.chunks(3) {
        ic.push_back(g1(p));
    }
    VerificationKeyBytes {
        alpha: g1(&json_strings(json, "vk_alpha_1", 2)),
        beta: g2(&json_strings(json, "vk_beta_2", 4)),
        gamma: g2(&json_strings(json, "vk_gamma_2", 4)),
        delta: g2(&json_strings(json, "vk_delta_2", 4)),
        ic,
    }
}

/// `alpha ‖ beta ‖ gamma ‖ delta ‖ IC count (u32 LE) ‖ IC`.
fn vk_from_bin(env: &Env, b: &[u8]) -> VerificationKeyBytes {
    let count = u32::from_le_bytes(b[448..452].try_into().expect("4 bytes")) as usize;
    assert_eq!(b.len(), 452 + 64 * count);
    let mut ic = Vec::new(env);
    for i in 0..count {
        ic.push_back(BytesN::from_array(
            env,
            b[452 + 64 * i..516 + 64 * i].try_into().expect("64"),
        ));
    }
    VerificationKeyBytes {
        alpha: BytesN::from_array(env, b[..64].try_into().expect("64")),
        beta: BytesN::from_array(env, b[64..192].try_into().expect("128")),
        gamma: BytesN::from_array(env, b[192..320].try_into().expect("128")),
        delta: BytesN::from_array(env, b[320..448].try_into().expect("128")),
        ic,
    }
}

fn same_vk(a: &VerificationKeyBytes, b: &VerificationKeyBytes) -> bool {
    a.alpha == b.alpha
        && a.beta == b.beta
        && a.gamma == b.gamma
        && a.delta == b.delta
        && a.ic == b.ic
}

fn h(env: &Env, s: &str) -> U256 {
    U256::from_be_bytes(
        env,
        &Bytes::from_array(env, &hex32(s.trim_start_matches("0x"))),
    )
}

fn proof_of(env: &Env, b: &[u8; 256]) -> Groth16Proof {
    Groth16Proof {
        a: Bn254G1Affine::from_bytes(BytesN::from_array(env, b[..64].try_into().expect("64"))),
        b: Bn254G2Affine::from_bytes(BytesN::from_array(env, b[64..192].try_into().expect("128"))),
        c: Bn254G1Affine::from_bytes(BytesN::from_array(env, b[192..].try_into().expect("64"))),
    }
}

fn signals(env: &Env, s: &[&str]) -> Vec<Bn254Fr> {
    let mut v = Vec::new(env);
    for x in s {
        v.push_back(f(env, &h(env, x)));
    }
    v
}

/// Ciphertexts from field-major public signals (every R pair, then c1, c2, c3).
fn cts_from(env: &Env, s: &[&str], count: usize) -> Vec<GvkCiphertext> {
    let mut v = Vec::new(env);
    for k in 0..count {
        v.push_back(GvkCiphertext {
            r: BabyJubJubPoint {
                x: h(env, s[2 * k]),
                y: h(env, s[2 * k + 1]),
            },
            c1: h(env, s[2 * count + k]),
            c2: h(env, s[3 * count + k]),
            c3: h(env, s[4 * count + k]),
        });
    }
    v
}

fn bytes32(env: &Env, s: &str) -> BytesN<32> {
    BytesN::from_array(env, &hex32(s.trim_start_matches("0x")))
}

/// `bridge_out` arguments from a proof and its 46 public signals (docs/spec.md B8).
fn real_out(env: &Env, proof: &[u8; 256], s: &[&str; 46]) -> BridgeOutProof {
    BridgeOutProof {
        proof: proof_of(env, proof),
        root: h(env, s[33]),
        input_nullifiers: soroban_sdk::vec![env, h(env, s[35]), h(env, s[36])],
        change_commitment0: h(env, s[37]),
        change_commitment1: h(env, s[38]),
        bridge_message: h(env, s[39]),
        refund_commitment: h(env, s[40]),
        deadline_bucket: u64::from_str_radix(s[45].trim_start_matches("0x"), 16).expect("bucket"),
        ext_data_hash: bytes32(env, s[34]),
        ciphertexts: cts_from(env, s, 6),
    }
}

/// `bridge_in` arguments from a proof and its 23 public signals.
fn real_in(env: &Env, proof: &[u8; 256], s: &[&str; 23]) -> BridgeInProof {
    BridgeInProof {
        proof: proof_of(env, proof),
        remote_root: h(env, s[13]),
        claim_nullifier: h(env, s[15]),
        output_commitment0: h(env, s[16]),
        output_commitment1: h(env, s[17]),
        deadline_bucket: u64::from_str_radix(s[22].trim_start_matches("0x"), 16).expect("bucket"),
        ext_data_hash: bytes32(env, s[14]),
        ciphertexts: cts_from(env, s, 2),
    }
}

struct Real {
    env: Env,
    pool: PoolGvkContractClient<'static>,
    out_v: Address,
    in_v: Address,
}

/// A pool whose `D` is the fixtures' and whose bridge verifiers run SPP's
/// pairing check with the committed keys. The pool and token addresses are
/// the first two generated, so the ext-data hashes the fixtures were proved
/// with stay the same; `fixtures_match_this_pool` checks it.
fn real_ctx() -> Real {
    let r = real_pool(None);
    r.pool
        .post_remote_root(&h(&r.env, fixtures::IN_SIGNALS[13]));
    r
}

/// `real_ctx` without the remote root; `d` replaces the fixtures' D for the
/// fixture printer, which must run before the fixtures exist.
fn real_pool(d: Option<(u32, u32)>) -> Real {
    let env = test_env();
    env.mock_all_auths();
    env.cost_estimate().budget().reset_unlimited();
    env.ledger().set_timestamp(NOW);
    env.ledger().set_network_id(
        env.crypto()
            .sha256(&Bytes::from_slice(&env, TESTNET_PASSPHRASE))
            .to_array(),
    );
    let pool_id = Address::generate(&env);
    let token = Address::generate(&env);
    let setup = setup_test_contracts(&env);
    let transact_v = env.register(StrictVerifier, ());
    let d = match d {
        Some((x, y)) => BabyJubJubPoint {
            x: U256::from_u32(&env, x),
            y: U256::from_u32(&env, y),
        },
        None => BabyJubJubPoint {
            x: h(&env, fixtures::D[0]),
            y: h(&env, fixtures::D[1]),
        },
    };
    env.register_at(
        &pool_id,
        PoolGvkContract,
        (
            setup.admin.clone(),
            token,
            transact_v,
            setup.asp_membership_address.clone(),
            setup.asp_non_membership_address.clone(),
            wasm_hash(&setup.asp_membership_address),
            wasm_hash(&setup.asp_non_membership_address),
            U256::from_u128(&env, 1_000_000_000),
            20u32,
            0u32,
            String::from_str(&env, KDF_DOMAIN),
            d,
            TRACEABLE,
        ),
    );
    let pool = PoolGvkContractClient::new(&env, &pool_id);
    let out_v = env.register(TestVerifier, (out_vk(&env),));
    let in_v = env.register(TestVerifier, (in_vk(&env),));
    pool.init_bridge(&config(
        &env,
        &Address::generate(&env),
        &attester_key(7),
        &out_v,
        &in_v,
    ));
    Real {
        env,
        pool,
        out_v,
        in_v,
    }
}

/// Prints the values `scripts/security/soroban-proof-fixtures.mjs` proves
/// against: this pool's empty note root, its two bridge ext-data hashes
/// (`out_ext`, `in_ext`) and the current hour.
#[test]
#[ignore = "fixture input printer: run through scripts/security/soroban-proof-fixtures.mjs"]
fn real_proof_fixture_inputs() {
    let r = real_pool(Some((1, 2)));
    let hex = |u: &U256| {
        let mut b = [0u8; 32];
        u.to_be_bytes().copy_into_slice(&mut b);
        b.iter()
            .map(|x| alloc::format!("{x:02x}"))
            .collect::<alloc::string::String>()
    };
    std::println!(
        "FIXTURE|0x{}|0x{}|0x{}|{}",
        hex(&r.pool.get_root()),
        hex(&bytes_u256(
            &r.env,
            &r.pool.hash_bridge_out_ext_data(&out_ext(&r.env))
        )),
        hex(&bytes_u256(
            &r.env,
            &r.pool.hash_bridge_in_ext_data(&in_ext(&r.env))
        )),
        hour(&r.env),
    );
}

/// Guards the fixtures: they were proved for this pool's root, ext-data
/// hashes, chain IDs, scale and asset.
#[test]
fn fixtures_match_this_pool() {
    let r = real_ctx();
    let env = &r.env;
    let o = real_out(env, &fixtures::OUT_PROOF, &fixtures::OUT_SIGNALS);
    let i = real_in(env, &fixtures::IN_PROOF, &fixtures::IN_SIGNALS);
    let regen = "regenerate with scripts/security/soroban-proof-fixtures.mjs";
    assert_eq!(o.root, r.pool.get_root(), "{regen}");
    assert_eq!(
        o.ext_data_hash,
        r.pool.hash_bridge_out_ext_data(&out_ext(env)),
        "{regen}"
    );
    assert_eq!(
        i.ext_data_hash,
        r.pool.hash_bridge_in_ext_data(&in_ext(env)),
        "{regen}"
    );
    let d = r.pool.get_admin_view_key();
    for (s, at) in [
        (&fixtures::OUT_SIGNALS[..], 30),
        (&fixtures::IN_SIGNALS[..], 10),
    ] {
        assert_eq!(
            (h(env, s[at]), h(env, s[at + 1])),
            (d.x.clone(), d.y.clone()),
            "{regen}"
        );
    }
    assert_eq!(
        h(env, fixtures::OUT_SIGNALS[43]),
        U256::from_u128(env, STELLAR_TESTNET)
    );
    assert_eq!(
        h(env, fixtures::OUT_SIGNALS[44]),
        U256::from_u32(env, SEPOLIA)
    );
    assert_eq!(
        h(env, fixtures::IN_SIGNALS[20]),
        U256::from_u32(env, SEPOLIA)
    );
    assert_eq!(
        h(env, fixtures::IN_SIGNALS[21]),
        U256::from_u128(env, STELLAR_TESTNET)
    );
    let cfg = r.pool.get_bridge_config();
    for (scale, asset) in [
        (fixtures::OUT_SIGNALS[41], fixtures::OUT_SIGNALS[42]),
        (fixtures::IN_SIGNALS[18], fixtures::IN_SIGNALS[19]),
    ] {
        assert_eq!(h(env, scale), U256::from_u32(env, crate::SCALE), "{regen}");
        assert_eq!(h(env, asset), cfg.asset_id, "{regen}");
    }
}

#[test]
fn adv_bridge_verifiers_embed_the_committed_keys() {
    let env = test_env();
    for (stem, consts, json, bin, inputs) in [
        ("bridge_out", out_vk(&env), OUT_VK_JSON, OUT_VK_BIN, 46u32),
        ("bridge_in", in_vk(&env), IN_VK_JSON, IN_VK_BIN, 23),
    ] {
        assert!(
            same_vk(&consts, &vk_from_json(&env, json)),
            "{stem}: the constants are the JSON key"
        );
        assert!(
            same_vk(&consts, &vk_from_bin(&env, bin)),
            "{stem}: the Soroban bytes are the JSON key"
        );
        assert_eq!(
            consts.ic.len(),
            inputs + 1,
            "{stem}: one IC point per public signal, plus one"
        );
    }
    // The deploy script builds the bridge verifiers from these JSON files.
    assert!(DEPLOY_SCRIPT.contains("for stem in policy_tx_2_2_gvk_T bridge_out bridge_in"));
    assert!(DEPLOY_SCRIPT.contains("*) d=deployments/zkross/circuit_keys ;;"));
    assert!(DEPLOY_SCRIPT.contains("VERIFIER_VK_JSON=\"$SPP/$d/${stem}_vk.json\""));
    // And the committed proving keys' proofs verify under them.
    let r = real_ctx();
    let e = &r.env;
    assert!(TestVerifierClient::new(e, &r.out_v).verify(
        &proof_of(e, &fixtures::OUT_PROOF),
        &signals(e, &fixtures::OUT_SIGNALS)
    ));
    assert!(TestVerifierClient::new(e, &r.in_v).verify(
        &proof_of(e, &fixtures::IN_PROOF),
        &signals(e, &fixtures::IN_SIGNALS)
    ));
}

/// A real proof made for another view key D' (notes encrypted to D'): valid
/// for D', refused by the pool, which supplies its own D.
#[test]
fn adv_bridge_out_refuses_a_proof_for_another_view_key() {
    let r = real_ctx();
    let e = &r.env;
    let verifier = TestVerifierClient::new(e, &r.out_v);
    assert!(
        verifier.verify(
            &proof_of(e, &fixtures::OUT_OTHER_D_PROOF),
            &signals(e, &fixtures::OUT_OTHER_D_SIGNALS)
        ),
        "valid for D'"
    );
    assert_ne!(fixtures::OUT_OTHER_D_SIGNALS[30], fixtures::OUT_SIGNALS[30]);
    let p = real_out(
        e,
        &fixtures::OUT_OTHER_D_PROOF,
        &fixtures::OUT_OTHER_D_SIGNALS,
    );
    assert_eq!(
        err(r
            .pool
            .try_bridge_out(&p, &out_ext(e), &Address::generate(e))),
        Error::InvalidProof
    );
    let p = real_out(e, &fixtures::OUT_PROOF, &fixtures::OUT_SIGNALS);
    r.pool.bridge_out(&p, &out_ext(e), &Address::generate(e));
}

#[test]
fn adv_bridge_in_refuses_a_proof_for_another_view_key() {
    let r = real_ctx();
    let e = &r.env;
    let verifier = TestVerifierClient::new(e, &r.in_v);
    assert!(
        verifier.verify(
            &proof_of(e, &fixtures::IN_OTHER_D_PROOF),
            &signals(e, &fixtures::IN_OTHER_D_SIGNALS)
        ),
        "valid for D'"
    );
    let p = real_in(
        e,
        &fixtures::IN_OTHER_D_PROOF,
        &fixtures::IN_OTHER_D_SIGNALS,
    );
    assert_eq!(
        err(r.pool.try_bridge_in(&p, &in_ext(e), &Address::generate(e))),
        Error::InvalidProof
    );
    let p = real_in(e, &fixtures::IN_PROOF, &fixtures::IN_SIGNALS);
    r.pool.bridge_in(&p, &in_ext(e), &Address::generate(e));
}

/// A G2 point on the twist but outside the r-order subgroup.
fn g2_outside_the_subgroup() -> [u8; 128] {
    let mut x = Fq2::new(Fq::from(1u64), Fq::from(0u64));
    loop {
        if let Some(p) = ArkG2::get_point_from_x_unchecked(x, false)
            && p.is_on_curve()
            && !p.is_in_correct_subgroup_assuming_on_curve()
        {
            return g2_bytes_from_ark(p);
        }
        x.c0 += Fq::from(1u64);
    }
}

#[test]
fn adv_bridge_out_refuses_points_off_the_curve() {
    let r = real_ctx();
    let e = &r.env;
    let good = fixtures::OUT_PROOF;
    let mut cases: alloc::vec::Vec<[u8; 256]> = alloc::vec::Vec::new();
    // A and C off the curve: (1, 1).
    for at in [0usize, 192] {
        let mut b = good;
        b[at..at + 64].fill(0);
        b[at + 31] = 1;
        b[at + 63] = 1;
        cases.push(b);
    }
    // B off the twist: (1, 1) in every coordinate.
    let mut b = good;
    b[64..192].fill(0);
    for k in 0..4 {
        b[64 + 32 * k + 31] = 1;
    }
    cases.push(b);
    // B on the twist, outside the subgroup.
    let mut b = good;
    b[64..192].copy_from_slice(&g2_outside_the_subgroup());
    cases.push(b);
    // The points at infinity (all zero), and A negated (on the curve, wrong).
    for (lo, hi) in [(0usize, 64usize), (64, 192), (192, 256)] {
        let mut b = good;
        b[lo..hi].fill(0);
        cases.push(b);
    }
    let a = ArkG1::new_unchecked(fq_be(&good[..32]), fq_be(&good[32..64]));
    let mut b = good;
    b[..64].copy_from_slice(&g1_bytes_from_ark(-a));
    cases.push(b);

    for (i, bytes) in cases.iter().enumerate() {
        let p = real_out(e, bytes, &fixtures::OUT_SIGNALS);
        assert_eq!(
            err(r
                .pool
                .try_bridge_out(&p, &out_ext(e), &Address::generate(e))),
            Error::InvalidProof,
            "case {i}"
        );
    }
    assert!(!r.pool.is_spent(&h(e, fixtures::OUT_SIGNALS[35])));
    r.pool.bridge_out(
        &real_out(e, &good, &fixtures::OUT_SIGNALS),
        &out_ext(e),
        &Address::generate(e),
    );
}

fn fq_be(b: &[u8]) -> Fq {
    use ark_ff::PrimeField;
    Fq::from_be_bytes_mod_order(b)
}

/// A real proof of SPP's transact circuit, valid under the committed
/// transact key, submitted with a valid `bridge_in`'s public values.
#[test]
fn adv_bridge_in_refuses_a_transact_proof() {
    let r = real_ctx();
    let e = &r.env;
    let tv = e.register(TestVerifier, (transact_vk(e),));
    assert!(
        TestVerifierClient::new(e, &tv).verify(
            &proof_of(e, &fixtures::TX_PROOF),
            &signals(e, &fixtures::TX_SIGNALS)
        ),
        "a valid transact proof"
    );
    let mut p = real_in(e, &fixtures::IN_PROOF, &fixtures::IN_SIGNALS);
    p.proof = proof_of(e, &fixtures::TX_PROOF);
    assert_eq!(
        err(r.pool.try_bridge_in(&p, &in_ext(e), &Address::generate(e))),
        Error::InvalidProof
    );
    assert!(!r.pool.is_claimed(&h(e, fixtures::IN_SIGNALS[15])));
    r.pool.bridge_in(
        &real_in(e, &fixtures::IN_PROOF, &fixtures::IN_SIGNALS),
        &in_ext(e),
        &Address::generate(e),
    );
}

#[test]
fn adv_bridge_out_refuses_a_bridge_in_proof() {
    let r = real_ctx();
    let e = &r.env;
    let mut p = real_out(e, &fixtures::OUT_PROOF, &fixtures::OUT_SIGNALS);
    p.proof = proof_of(e, &fixtures::IN_PROOF);
    assert_eq!(
        err(r
            .pool
            .try_bridge_out(&p, &out_ext(e), &Address::generate(e))),
        Error::InvalidProof
    );
    r.pool.bridge_out(
        &real_out(e, &fixtures::OUT_PROOF, &fixtures::OUT_SIGNALS),
        &out_ext(e),
        &Address::generate(e),
    );
}

/// Each public value of a valid real claim changed by one, the rest kept.
#[test]
fn adv_bridge_in_refuses_a_real_proof_with_one_signal_changed() {
    let r = real_ctx();
    let e = &r.env;
    let one = U256::from_u32(e, 1);
    let other_ext = BridgeInExtData {
        encrypted_output0: Bytes::from_slice(e, &[0xd2]),
        encrypted_output1: Bytes::from_slice(e, &[0xd1]),
    };
    for i in 0..15u32 {
        let mut p = real_in(e, &fixtures::IN_PROOF, &fixtures::IN_SIGNALS);
        let mut ext = in_ext(e);
        match i {
            0 => p.claim_nullifier = p.claim_nullifier.add(&one),
            1 => p.output_commitment0 = p.output_commitment0.add(&one),
            2 => p.output_commitment1 = p.output_commitment1.add(&one),
            3 => p.deadline_bucket += 1,
            4 => {
                p.remote_root = p.remote_root.add(&one);
                r.pool.post_remote_root(&p.remote_root);
            }
            // Other delivery payloads with their own (correct) hash.
            5 => {
                ext = other_ext.clone();
                p.ext_data_hash = r.pool.hash_bridge_in_ext_data(&ext);
            }
            _ => {
                let (k, field) = ((i - 6) / 5, (i - 6) % 5);
                let mut ct = p.ciphertexts.get(k).expect("2");
                match field {
                    0 => ct.r.x = ct.r.x.add(&one),
                    1 => ct.r.y = ct.r.y.add(&one),
                    2 => ct.c1 = ct.c1.add(&one),
                    3 => ct.c2 = ct.c2.add(&one),
                    _ => ct.c3 = ct.c3.add(&one),
                }
                p.ciphertexts.set(k, ct);
            }
        }
        assert_eq!(
            err(r.pool.try_bridge_in(&p, &ext, &Address::generate(e))),
            Error::InvalidProof,
            "signal {i}"
        );
    }
    r.pool.bridge_in(
        &real_in(e, &fixtures::IN_PROOF, &fixtures::IN_SIGNALS),
        &in_ext(e),
        &Address::generate(e),
    );
}
