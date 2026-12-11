#!/usr/bin/env node
// Real bridge_out and bridge_in proofs for the adversarial Solidity tests
// (roadmap task 2.3, contracts/ethereum/test/ShieldedPoolAdversarial.t.sol).
//
// The tests that need the real verifiers (threat model P-8 and P-9) run
// against a pool the test deploys at a fixed address, at a fixed time, with
// two notes it inserts itself. This script builds the same context, proves
// with the committed ZKross keys, and writes
// contracts/ethereum/test/fixtures/adversarial/*.json:
//
//   context.json          addresses (pool, usdc), time, view keys, note leaves,
//                         remote root
//   bridge_out_ok.json    bridge_out for the pool's view key D
//   bridge_out_other_d.json  the same spend, encrypted to another key D'
//   bridge_in_ok.json     bridge_in of a message in the posted remote outbox
//   bridge_in_other_d.json   the same claim, encrypted to D'
//
// Every value here is a public test constant: none is a real key.
// Groth16 proofs are randomised, so each run writes different proofs that
// verify against the same keys.
//
// Prerequisites: zkross-prover built and the circuits collected (see
// services/bridge/src/lib/prover.ts for ZKROSS_PROVER / ZKROSS_CIRCUITS), and
// Foundry's `cast` on PATH.
//
// Usage: node scripts/security/eth-adversarial-fixtures.mjs
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const out = join(root, 'contracts/ethereum/test/fixtures/adversarial');
const build = process.env.ZKROSS_BUILD ?? join(homedir(), 'zkross-build');
const prover = process.env.ZKROSS_PROVER ?? join(build, 'prover-target/release/zkross-prover');
const circuits = process.env.ZKROSS_CIRCUITS ?? join(build, 'circuits');

const R = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
const hex32 = (v) => `0x${BigInt(v).toString(16).padStart(64, '0')}`;

// Must match ShieldedPoolAdversarial.t.sol.
const CHAIN_ID = 31337n; // Foundry's default test chain
const STELLAR_TESTNET = 33353711811639397682n;
const NOW = 1_760_000_000n;
const DEADLINE = NOW / 3600n + 24n;
const DEPLOYER = '0x00000000000000000000000000000000000AD7E5';
const D_PRIV = '0x5eed'; // SPP's own test scalar, as in scripts/e2e
const D_OTHER_PRIV = '0x5eee';
const SK_ALICE = hex32(0xa11ce);
const SK_BOB = hex32(0xb0b);
const OUT_EXT = ['0xc0', '0xc1', '0xf0', '0xb0b0'];
const IN_EXT = ['0xd0', '0xd1'];
const USDC = 1_000_000n;

const cast = (...args) => execFileSync('cast', args, { encoding: 'utf8' }).trim();
const run = (args) => JSON.parse(execFileSync(prover, args, { encoding: 'utf8', maxBuffer: 64 << 20 }));
function withFile(obj, f) {
  const dir = mkdtempSync(join(tmpdir(), 'zkadv-'));
  const p = join(dir, 'req.json');
  writeFileSync(p, JSON.stringify(obj));
  try {
    return f(p);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const prove = (built) =>
  withFile(built, (p) =>
    run([
      'prove', p,
      '--pk', join(circuits, `${built.circuit}_proving_key.bin`),
      '--graph', join(circuits, `${built.circuit}.graph.bin`),
      '--r1cs', join(circuits, `${built.circuit}.r1cs`),
    ])
  );

// The test deploys the token, then the pool, from DEPLOYER's first nonces.
const token = cast('compute-address', '--nonce', '0', DEPLOYER).split(' ').pop();
const pool = cast('compute-address', '--nonce', '1', DEPLOYER).split(' ').pop();

/** ShieldedPool.hashBridgeOutExtData / hashBridgeInExtData (docs/spec.md B11). */
function extHash(tag, bytes) {
  const types = `f(string,uint256,address,address${',bytes'.repeat(bytes.length)})`;
  const enc = cast('abi-encode', types, tag, CHAIN_ID.toString(), pool, token, ...bytes);
  return hex32(BigInt(cast('keccak', enc)) % R);
}

const d = run(['admin-key', D_PRIV]);
const dOther = run(['admin-key', D_OTHER_PRIV]);
const pkAlice = run(['pubkey', SK_ALICE]).pk;
const pkBob = run(['pubkey', SK_BOB]).pk;

// Alice's two notes, inserted by the test with a mock-verified transact.
const notes = [
  { amount: 5n * USDC, blinding: hex32(0xb1) },
  { amount: 0n, blinding: hex32(0xb2) },
];
const leaves = notes.map((n) => run(['commitment', n.amount.toString(), pkAlice, n.blinding]).commitment);

const outReq = (key) => ({
  levels: 20,
  leaves,
  d: [key.x, key.y],
  ext_data_hash: extHash('zkross.bridge_out.v1', OUT_EXT),
  inputs: notes.map((n, i) => ({ leaf_index: i, sk: SK_ALICE, amount: n.amount.toString(), blinding: n.blinding })),
  outputs: [
    { pk: pkAlice, amount: (2n * USDC).toString(), blinding: hex32(0xc0) },
    { pk: pkAlice, amount: '0', blinding: hex32(0xc1) },
  ],
  in_salts: [hex32(0x51), hex32(0x52)],
  out_salts: [hex32(0x53), hex32(0x54)],
  amount: (3n * USDC).toString(),
  scale: '1',
  asset_id: '1',
  src_chain: CHAIN_ID.toString(),
  dst_chain: STELLAR_TESTNET.toString(),
  deadline_bucket: DEADLINE.toString(),
  recipient_pk: pkBob,
  claim_secret: hex32(0x5ec1),
  refund_pk: pkAlice,
  refund_blinding: hex32(0xf1),
  refund_salt: hex32(0x55),
  bridge_salt: hex32(0x56),
});

// A message from Stellar to Bob, alone in a simulated remote outbox.
const msg = {
  amount: (1_500_000n).toString(),
  asset_id: '1',
  src_chain: STELLAR_TESTNET.toString(),
  dst_chain: CHAIN_ID.toString(),
  recipient_pk: pkBob,
  claim_secret: hex32(0x5ec2),
  deadline_bucket: DEADLINE.toString(),
};
const { bridge_message: inMessage } = withFile(msg, (p) => run(['bridge-message', p]));
const remoteLeaves = [inMessage, hex32(0)];
const remoteRoot = withFile({ levels: 20, leaves: remoteLeaves }, (p) => run(['tree-root', p])).root;

const inReq = (key) => ({
  levels: 20,
  outbox_leaves: remoteLeaves,
  index: 0,
  d: [key.x, key.y],
  ext_data_hash: extHash('zkross.bridge_in.v1', IN_EXT),
  amount: msg.amount,
  scale: '1',
  asset_id: '1',
  src_chain: msg.src_chain,
  dst_chain: msg.dst_chain,
  deadline_bucket: msg.deadline_bucket,
  recipient_sk: SK_BOB,
  claim_secret: msg.claim_secret,
  outputs: [
    { amount: '1000000', blinding: hex32(0xe0) },
    { amount: '500000', blinding: hex32(0xe1) },
  ],
  out_salts: [hex32(0x57), hex32(0x58)],
});

function fixture(name, cmd, req) {
  const built = withFile(req, (p) => run([cmd, p]));
  const proved = prove(built);
  writeFileSync(
    join(out, `${name}.json`),
    JSON.stringify({ words: proved.words, public_signals: proved.public_signals }, null, 2) + '\n'
  );
  console.log(`wrote ${name}.json (${proved.public_signals.length} public signals)`);
}

mkdirSync(out, { recursive: true });
writeFileSync(
  join(out, 'context.json'),
  JSON.stringify(
    {
      chain_id: CHAIN_ID.toString(),
      now: NOW.toString(),
      deadline_bucket: DEADLINE.toString(),
      deployer: DEPLOYER,
      usdc: token,
      pool,
      d: [d.x, d.y],
      d_other: [dOther.x, dOther.y],
      note_leaves: leaves,
      remote_root: remoteRoot,
    },
    null,
    2
  ) + '\n'
);
fixture('bridge_out_ok', 'build-bridge-out', outReq(d));
fixture('bridge_out_other_d', 'build-bridge-out', outReq(dOther));
fixture('bridge_in_ok', 'build-bridge-in', inReq(d));
fixture('bridge_in_other_d', 'build-bridge-in', inReq(dOther));
