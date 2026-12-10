// Simulates `verify` on testnet and prints the resources the network meters.
//
// Usage: node scripts/cost.mjs <contract id> [proof.json]
// The proof file defaults to contract/fixtures/proof.json (snarkjs-encoded, as
// written by `npm run fixtures`). Read-only: nothing is signed or sent.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Account, BASE_FEE, Contract, Keypair, Networks, rpc, scValToNative, TransactionBuilder } from '@stellar/stellar-sdk';
import { proofToScVal, publicInputsToScVal } from '../src/scval.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const [contractId, file = `${root}contract/fixtures/proof.json`] = process.argv.slice(2);
if (!contractId) {
  console.error('usage: node scripts/cost.mjs <contract id> [proof.json]');
  process.exit(1);
}
const fixture = JSON.parse(readFileSync(file, 'utf8'));

const server = new rpc.Server('https://soroban-testnet.stellar.org');
const tx = new TransactionBuilder(new Account(Keypair.random().publicKey(), '0'), {
  fee: BASE_FEE,
  networkPassphrase: Networks.TESTNET,
})
  .addOperation(
    new Contract(contractId).call(
      'verify',
      proofToScVal(fixture.proof),
      publicInputsToScVal(fixture.public_inputs),
    ),
  )
  .setTimeout(30)
  .build();

const sim = await server.simulateTransaction(tx);
if (rpc.Api.isSimulationError(sim)) throw new Error(sim.error);
const data = sim.transactionData.build();
const res = data.resources;
console.log('result:', scValToNative(sim.result.retval));
console.log('CPU instructions:', res.instructions);
console.log('ledger bytes read:', res.diskReadBytes);
console.log('ledger bytes written:', res.writeBytes);
console.log('minimum resource fee (stroops):', sim.minResourceFee);
