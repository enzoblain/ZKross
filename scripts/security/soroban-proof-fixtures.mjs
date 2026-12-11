#!/usr/bin/env node
// Real Groth16 proofs for the adversarial Soroban tests (roadmap task 2.2):
// writes spp/contracts/pool-gvk/src/test_adversarial_fixtures.rs.
//
// 1. Runs the `real_proof_fixture_inputs` test of spp/contracts/pool-gvk, which
//    prints the test pool's empty note root, its bridge ext-data hashes and
//    the current hour.
// 2. Builds a zero-value bridge_out and a bridge_in for those values with
//    zkross-prover, each twice: for the pool's view key D (private key
//    0x5eed) and for another key D' (0xbeef). Also a zero-value transact.
// 3. Proves each with the committed proving keys and witness graphs, and the
//    R1CS files of the circuit build (`$ZKROSS_BUILD/circuits`).
//
// Proofs are deterministic only in their public signals: rerunning changes
// the proof points, not the tests' outcome.
//
// Needs: `zkross-prover` built in `$ZKROSS_BUILD/prover-target/release`
// (cargo build --release --manifest-path prover/Cargo.toml) and the circuit
// R1CS files (`scripts/build/collect-circuits.sh`).
//
// Usage: node scripts/security/soroban-proof-fixtures.mjs
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const spp = join(root, 'spp');
const build = process.env.ZKROSS_BUILD ?? join(homedir(), 'zkross-build');
const prover = join(build, 'prover-target/release/zkross-prover');
const work = mkdtempSync(join(tmpdir(), 'zkross-fixtures-'));
const out = join(spp, 'contracts/pool-gvk/src/test_adversarial_fixtures.rs');

// docs/spec.md B2.
const STELLAR_TESTNET = '33353711811639397682';
const SEPOLIA = '11155111';

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, ...opts });
  if (r.status !== 0) {
    process.stderr.write(`${r.stdout ?? ''}${r.stderr ?? ''}`);
    throw new Error(`${cmd} ${args.join(' ')} failed (${r.status})`);
  }
  return r.stdout;
}

function cli(cmd, req, extra = []) {
  const file = join(work, `${cmd}-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(file, JSON.stringify(req));
  return JSON.parse(run(prover, [cmd, file, ...extra]));
}

function prove(built, stem, keysDir) {
  const keys = join(spp, keysDir);
  return cli('prove', built, [
    '--pk', join(keys, `${stem}_proving_key.bin`),
    '--graph', join(keys, `${stem}.graph.bin`),
    '--r1cs', join(build, 'circuits', `${stem}.r1cs`),
  ]);
}

// 1. The pool's values.
const vk = join(spp, 'deployments/testnet/circuit_keys/policy_tx_2_2_gvk_T_vk.json');
const line = run(
  'cargo',
  ['test', '--manifest-path', join(spp, 'Cargo.toml'), '-p', 'pool-gvk', '--locked',
    'real_proof_fixture_inputs', '--', '--ignored', '--nocapture'],
  { env: { ...process.env, VERIFIER_VK_JSON: vk } },
).split('\n').find((l) => l.startsWith('FIXTURE|'));
if (!line) throw new Error('real_proof_fixture_inputs printed no FIXTURE line');
const [, noteRoot, outExt, inExt, hour] = line.split('|');
const deadline = String(BigInt(hour) + 24n);

const viewKey = (priv) => {
  const d = JSON.parse(run(prover, ['admin-key', priv]));
  return [d.x, d.y];
};
const D = viewKey('0x5eed');
const D_OTHER = viewKey('0xbeef');

const dummies = (base) => [
  { leaf_index: null, sk: `${base + 1}`, amount: '0', blinding: `${base + 2}` },
  { leaf_index: null, sk: `${base + 3}`, amount: '0', blinding: `${base + 4}` },
];

// 2. bridge_out: two zero-value dummy inputs, so the root is unconstrained
// and set to the pool's own empty root.
function bridgeOut(d) {
  const built = cli('build-bridge-out', {
    levels: 20, leaves: [], d, ext_data_hash: outExt,
    inputs: dummies(10),
    outputs: [{ pk: '21', amount: '0', blinding: '22' }, { pk: '23', amount: '0', blinding: '24' }],
    in_salts: ['31', '32'], out_salts: ['33', '34'],
    amount: '0', scale: '10', asset_id: '1', src_chain: STELLAR_TESTNET, dst_chain: SEPOLIA,
    deadline_bucket: deadline, recipient_pk: '41', claim_secret: '42',
    refund_pk: '43', refund_blinding: '44', refund_salt: '45', bridge_salt: '46',
  });
  built.inputs.root = BigInt(noteRoot).toString();
  return prove(built, 'bridge_out', 'deployments/zkross/circuit_keys');
}

// bridge_in: 2 bridge units from Sepolia, claimed as 20 000 000 stroops,
// against the root of an outbox holding (C, 0).
function bridgeInProof(d) {
  const pk = JSON.parse(run(prover, ['pubkey', '51'])).pk;
  const c = cli('bridge-message', {
    amount: '2000000', asset_id: '1', src_chain: SEPOLIA, dst_chain: STELLAR_TESTNET,
    recipient_pk: pk, claim_secret: '52', deadline_bucket: deadline,
  }).bridge_message;
  const built = cli('build-bridge-in', {
    levels: 20, outbox_leaves: [c, '0'], index: 0, d, ext_data_hash: inExt,
    amount: '2000000', scale: '10', asset_id: '1', src_chain: SEPOLIA, dst_chain: STELLAR_TESTNET,
    deadline_bucket: deadline, recipient_sk: '51', claim_secret: '52',
    outputs: [{ amount: '20000000', blinding: '53' }, { amount: '0', blinding: '54' }],
    out_salts: ['55', '56'],
  });
  return prove(built, 'bridge_in', 'deployments/zkross/circuit_keys');
}

function transact() {
  const built = cli('build-transact', {
    levels: 20, leaves: [], d: D, ext_data_hash: '77', public_amount: '0',
    inputs: dummies(60),
    outputs: [{ pk: '71', amount: '0', blinding: '72' }, { pk: '73', amount: '0', blinding: '74' }],
    in_salts: ['75', '76'], out_salts: ['78', '79'],
  });
  return prove(built, 'policy_tx_2_2_gvk_T', 'deployments/testnet/circuit_keys');
}

// 3. The Rust file.
const bytes = (hex) => {
  const h = hex.replace(/^0x/, '');
  const b = [];
  for (let i = 0; i < h.length; i += 2) b.push(`0x${h.slice(i, i + 2)}`);
  if (b.length !== 256) throw new Error(`expected a 256-byte proof, got ${b.length}`);
  return `[${b.join(', ')}]`;
};
const strs = (v) => `[\n${v.map((s) => `    "${s}",`).join('\n')}\n]`;

const o = bridgeOut(D);
const o2 = bridgeOut(D_OTHER);
const i = bridgeInProof(D);
const i2 = bridgeInProof(D_OTHER);
const t = transact();

const rust = `//! Generated by scripts/security/soroban-proof-fixtures.mjs: real Groth16
//! proofs of the committed bridge_out, bridge_in and policy_tx_2_2_gvk_T
//! circuits for the pool of \`test_adversarial::real_ctx\`. Do not edit.

/// The pool's view key D (private key 0x5eed).
pub(crate) const D: [&str; 2] = ["${D[0]}", "${D[1]}"];

pub(crate) const OUT_PROOF: [u8; 256] = ${bytes(o.proof)};
pub(crate) const OUT_SIGNALS: [&str; 46] = ${strs(o.public_signals)};

/// The same bridge_out, encrypted to D' (private key 0xbeef).
pub(crate) const OUT_OTHER_D_PROOF: [u8; 256] = ${bytes(o2.proof)};
pub(crate) const OUT_OTHER_D_SIGNALS: [&str; 46] = ${strs(o2.public_signals)};

pub(crate) const IN_PROOF: [u8; 256] = ${bytes(i.proof)};
pub(crate) const IN_SIGNALS: [&str; 23] = ${strs(i.public_signals)};

/// The same bridge_in, encrypted to D'.
pub(crate) const IN_OTHER_D_PROOF: [u8; 256] = ${bytes(i2.proof)};
pub(crate) const IN_OTHER_D_SIGNALS: [&str; 23] = ${strs(i2.public_signals)};

/// A zero-value transact.
pub(crate) const TX_PROOF: [u8; 256] = ${bytes(t.proof)};
pub(crate) const TX_SIGNALS: [&str; ${t.public_signals.length}] = ${strs(t.public_signals)};
`;
writeFileSync(out, rust);
process.stdout.write(`wrote ${out}\n`);
