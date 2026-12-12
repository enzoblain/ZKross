#![no_std]

//! Minimal Groth16 verifier for Circom/snarkjs proofs on Soroban.
//!
//! The verification key is passed once to the constructor and can never be
//! replaced. `verify` checks a proof without touching state; `record` checks
//! it, requires the sender's signature and stores the proven statement once,
//! which is what a real application (a vote, a claim, a withdrawal) does.
//!
//! Byte layouts (Ethereum-compatible, all big-endian):
//! - G1 point: `x || y`, 64 bytes.
//! - G2 point: `x.c1 || x.c0 || y.c1 || y.c0`, 128 bytes (imaginary part first).
//! - Public input: `U256`, which must be below the scalar field size `r`.

use soroban_sdk::{
    Address, BytesN, Env, U256, Vec, contract, contracterror, contractevent, contractimpl,
    contracttype,
    crypto::bn254::{Bn254Fr, Bn254G1Affine, Bn254G2Affine},
    vec,
};

/// BN254 scalar field size `r`, big-endian.
const BN254_R: [u8; 32] = [
    0x30, 0x64, 0x4e, 0x72, 0xe1, 0x31, 0xa0, 0x29, 0xb8, 0x50, 0x45, 0xb6, 0x81, 0x81, 0x58, 0x5d,
    0x28, 0x33, 0xe8, 0x48, 0x79, 0xb9, 0x70, 0x91, 0x43, 0xe1, 0xf5, 0x93, 0xf0, 0x00, 0x00, 0x01,
];

/// About 30 days of ledgers at 5 s each: how long a recorded statement lives
/// before it must be extended. Storage on Stellar expires unless extended.
const RECORD_TTL_LEDGERS: u32 = 518_400;

/// A Groth16 verification key, as exported by `snarkjs zkey export
/// verificationkey` and encoded by `src/encode.mjs`.
#[contracttype]
#[derive(Clone)]
pub struct VerificationKey {
    pub alpha: BytesN<64>,
    pub beta: BytesN<128>,
    pub gamma: BytesN<128>,
    pub delta: BytesN<128>,
    /// One point per public input, plus the constant term first.
    pub ic: Vec<BytesN<64>>,
}

/// A Groth16 proof `(A, B, C)`.
#[contracttype]
#[derive(Clone)]
pub struct Proof {
    pub a: BytesN<64>,
    pub b: BytesN<128>,
    pub c: BytesN<64>,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    /// The key has no constant term, or the number of public inputs does not
    /// match the key.
    MalformedInputs = 1,
    /// A public input is ≥ r. Such a value would be silently reduced mod r,
    /// so two different inputs would verify with the same proof.
    InputNotInField = 2,
    /// The pairing check failed.
    InvalidProof = 3,
    /// `record` was already called for these public inputs.
    AlreadyRecorded = 4,
}

#[contracttype]
enum DataKey {
    Vk,
    Recorded(Vec<U256>),
}

/// Published by `record` once a proof is verified and stored.
#[contractevent]
pub struct Recorded {
    #[topic]
    pub sender: Address,
    pub public_inputs: Vec<U256>,
}

#[contract]
pub struct Groth16Verifier;

#[contractimpl]
impl Groth16Verifier {
    /// Stores the verification key. Runs once, at deployment.
    ///
    /// # Errors
    /// [`Error::MalformedInputs`] if the key has no constant term.
    pub fn __constructor(env: Env, vk: VerificationKey) -> Result<(), Error> {
        if vk.ic.is_empty() {
            return Err(Error::MalformedInputs);
        }
        env.storage().instance().set(&DataKey::Vk, &vk);
        Ok(())
    }

    /// Returns the stored verification key, so anyone can check which key a
    /// deployed contract verifies against.
    pub fn verification_key(env: Env) -> VerificationKey {
        load_vk(&env)
    }

    /// Verifies `proof` against `public_inputs`, in the order snarkjs writes
    /// them to `public.json` (outputs first, then public inputs).
    ///
    /// Reads no state besides the key: call it with a simulation, no signature
    /// or fee needed.
    ///
    /// # Errors
    /// [`Error::MalformedInputs`], [`Error::InputNotInField`] or
    /// [`Error::InvalidProof`]. Bytes that are not a valid curve point (or a
    /// coordinate ≥ p) make the BN254 host functions trap instead, so the
    /// caller sees a host error rather than `InvalidProof`.
    pub fn verify(env: Env, proof: Proof, public_inputs: Vec<U256>) -> Result<bool, Error> {
        verify_proof(&env, &load_vk(&env), &proof, &public_inputs)?;
        Ok(true)
    }

    /// Verifies the proof, then records its public inputs as proven by
    /// `sender`. Each statement can be recorded once.
    ///
    /// The proof does not commit to `sender`: anyone who sees it can submit it
    /// first. A real application binds the caller inside the circuit, for
    /// example through a public input derived from the address.
    ///
    /// # Errors
    /// Those of [`Self::verify`], and [`Error::AlreadyRecorded`].
    pub fn record(
        env: Env,
        sender: Address,
        proof: Proof,
        public_inputs: Vec<U256>,
    ) -> Result<(), Error> {
        sender.require_auth();
        verify_proof(&env, &load_vk(&env), &proof, &public_inputs)?;

        let key = DataKey::Recorded(public_inputs.clone());
        let storage = env.storage().persistent();
        if storage.has(&key) {
            return Err(Error::AlreadyRecorded);
        }
        storage.set(&key, &sender);
        storage.extend_ttl(&key, RECORD_TTL_LEDGERS, RECORD_TTL_LEDGERS);
        env.storage()
            .instance()
            .extend_ttl(RECORD_TTL_LEDGERS, RECORD_TTL_LEDGERS);

        Recorded {
            sender,
            public_inputs,
        }
        .publish(&env);
        Ok(())
    }

    /// Returns who recorded these public inputs, if anyone did.
    pub fn recorded_by(env: Env, public_inputs: Vec<U256>) -> Option<Address> {
        env.storage()
            .persistent()
            .get(&DataKey::Recorded(public_inputs))
    }
}

/// Reads the verification key from instance storage.
fn load_vk(env: &Env) -> VerificationKey {
    // Set by the constructor, which always runs before any other call, so the
    // key is always there.
    env.storage().instance().get(&DataKey::Vk).unwrap()
}

/// Groth16 check: e(-A, B) · e(α, β) · e(vk_x, γ) · e(C, δ) = 1, with
/// vk_x = IC₀ + Σ inputᵢ · ICᵢ₊₁ computed by one multi-scalar multiplication.
fn verify_proof(
    env: &Env,
    vk: &VerificationKey,
    proof: &Proof,
    public_inputs: &Vec<U256>,
) -> Result<(), Error> {
    if public_inputs.len().checked_add(1) != Some(vk.ic.len()) {
        return Err(Error::MalformedInputs);
    }

    // Bn254Fr::from_u256 reduces mod r without telling, so the range check
    // must happen here, on the raw U256.
    let r = U256::from_be_bytes(env, &BytesN::from_array(env, &BN254_R).into());
    let mut scalars: Vec<Bn254Fr> = Vec::new(env);
    for input in public_inputs.iter() {
        if input >= r {
            return Err(Error::InputNotInField);
        }
        scalars.push_back(Bn254Fr::from_u256(input));
    }

    let bn = env.crypto().bn254();
    let mut ic: Vec<Bn254G1Affine> = Vec::new(env);
    for point in vk.ic.iter() {
        ic.push_back(Bn254G1Affine::from_bytes(point));
    }

    // One g1_msm instead of a g1_mul and g1_add per input: same result at a
    // fraction of the CPU cost, which matters with many public inputs.
    let mut vk_x = ic.get_unchecked(0);
    if !scalars.is_empty() {
        vk_x = bn.g1_add(&vk_x, &bn.g1_msm(ic.slice(1..), scalars));
    }

    let neg_a = -Bn254G1Affine::from_bytes(proof.a.clone());
    let g1 = vec![
        env,
        neg_a,
        Bn254G1Affine::from_bytes(vk.alpha.clone()),
        vk_x,
        Bn254G1Affine::from_bytes(proof.c.clone()),
    ];
    let g2 = vec![
        env,
        Bn254G2Affine::from_bytes(proof.b.clone()),
        Bn254G2Affine::from_bytes(vk.beta.clone()),
        Bn254G2Affine::from_bytes(vk.gamma.clone()),
        Bn254G2Affine::from_bytes(vk.delta.clone()),
    ];
    if bn.pairing_check(g1, g2) {
        Ok(())
    } else {
        Err(Error::InvalidProof)
    }
}

#[cfg(test)]
mod test;
