// Browser flow: snarkjs proof → Soroban encoding → simulation of `verify`
// (read-only) → `record` signed by Freighter and sent to testnet.
import * as snarkjs from 'snarkjs';
import {
  Account,
  BASE_FEE,
  Contract,
  Keypair,
  Networks,
  TransactionBuilder,
  rpc,
  scValToNative,
  nativeToScVal,
} from '@stellar/stellar-sdk';
import {
  getNetworkDetails,
  isConnected,
  requestAccess,
  signTransaction,
} from '@stellar/freighter-api';
import { encodeProof, encodePublicSignals } from '../src/encode.mjs';
import { proofToScVal, publicInputsToScVal } from '../src/scval.mjs';

const RPC_URL = 'https://soroban-testnet.stellar.org';
const server = new rpc.Server(RPC_URL);
const $ = (selector) => document.querySelector(selector);
const contractInput = $('input[name=contract]');
const log = (line) => {
  $('#log').textContent += `\n${line}`;
};

contractInput.value =
  new URLSearchParams(location.search).get('contract') ??
  localStorage.getItem('groth16-contract') ??
  '';
contractInput.addEventListener('change', () =>
  localStorage.setItem('groth16-contract', contractInput.value.trim()),
);

let encoded;

$('#prove').addEventListener('click', () =>
  run(async () => {
    const input = Object.fromEntries(
      ['a', 'b', 'tag'].map((name) => [name, $(`input[name=${name}]`).value.trim()]),
    );
    // Forget the previous proof first, so a failed prove never leaves an old
    // proof behind the buttons while the form shows new values.
    encoded = undefined;
    $('#verify').disabled = true;
    $('#record').disabled = true;
    $('#log').textContent = 'Proving...';
    const started = performance.now();
    const { proof, publicSignals } = await snarkjs.groth16.fullProve(
      input,
      'multiplier.wasm',
      'multiplier_final.zkey',
    );
    encoded = { proof: encodeProof(proof), inputs: encodePublicSignals(publicSignals) };
    log(`Proved in ${Math.round(performance.now() - started)} ms.`);
    log(`Public inputs [c, tag]: ${encoded.inputs.join(', ')}`);
    log(`Proof (Soroban encoding): ${JSON.stringify(encoded.proof, null, 2)}`);
    $('#verify').disabled = false;
    $('#record').disabled = false;
  }),
);

$('#verify').addEventListener('click', () =>
  run(async () => {
    // A read-only call needs no signature: simulate it from a throwaway
    // source account that never has to exist on chain.
    const source = new Account(Keypair.random().publicKey(), '0');
    const tx = buildCall(source, 'verify', [
      proofToScVal(encoded.proof),
      publicInputsToScVal(encoded.inputs),
    ]);
    const sim = await server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) throw new Error(sim.error);
    log(`verify → ${scValToNative(sim.result.retval)}`);
    log(`Minimum resource fee if sent: ${sim.minResourceFee} stroops.`);
  }),
);

$('#record').addEventListener('click', () =>
  run(async () => {
    if (!(await isConnected()).isConnected) {
      throw new Error('Freighter is not installed in this browser: https://freighter.app');
    }
    const access = await requestAccess();
    if (access.error) throw new Error(`Freighter: ${access.error.message}`);
    const network = await getNetworkDetails();
    if (network.networkPassphrase !== Networks.TESTNET) {
      throw new Error('Switch Freighter to Testnet.');
    }
    const account = await server.getAccount(access.address);
    const tx = buildCall(account, 'record', [
      nativeToScVal(access.address, { type: 'address' }),
      proofToScVal(encoded.proof),
      publicInputsToScVal(encoded.inputs),
    ]);
    // Simulation fills in the footprint, resource fee and auth entries; the
    // sender authorises with the transaction signature itself.
    const prepared = await server.prepareTransaction(tx);
    const signed = await signTransaction(prepared.toXDR(), {
      networkPassphrase: Networks.TESTNET,
      address: access.address,
    });
    if (signed.error) throw new Error(`Freighter: ${signed.error.message}`);
    const sent = await server.sendTransaction(
      TransactionBuilder.fromXDR(signed.signedTxXdr, Networks.TESTNET),
    );
    // Anything but PENDING (ERROR, DUPLICATE, TRY_AGAIN_LATER) means the
    // transaction is not in the ledger queue: polling would only time out.
    if (sent.status !== 'PENDING') {
      const detail = sent.errorResult?.toXDR?.('base64');
      const reason = detail ? ` (error result XDR ${detail})` : '';
      throw new Error(`send returned ${sent.status}${reason}`);
    }
    log(`Sent ${sent.hash}, waiting...`);
    const result = await server.pollTransaction(sent.hash);
    log(`record → ${result.status}: https://stellar.expert/explorer/testnet/tx/${sent.hash}`);
  }),
);

function buildCall(source, method, args) {
  const contractId = contractInput.value.trim();
  if (!contractId) throw new Error('Enter the contract ID first.');
  return new TransactionBuilder(source, { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
    .addOperation(new Contract(contractId).call(method, ...args))
    .setTimeout(60)
    .build();
}

async function run(task) {
  try {
    await task();
  } catch (error) {
    log(`Error: ${error.message ?? error}`);
  }
}
