// Offline checks of the relayer's allowlist and HTTP protections.
//   node --import tsx --test src/relayer.test.ts
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";

// Before the config loads, so the relayer sees it.
process.env.ZKROSS_RELAYER_RATE = "5";
process.env.ZKROSS_RELAYER_TRUST_PROXY = "1";
const { deployments } = await import("./lib/config.ts");
const { clientIp, health, startRelayer, validate } = await import("./relayer.ts");

const S = deployments.stellarTestnet.zkross.pool;
const E = deployments.sepolia.zkross.pool;
const stellarArgs = (ext_amount: string) => ({ proof: {}, ext_data: { recipient: "G", ext_amount, encrypted_output0: "01", encrypted_output1: "02" } });
const ethArgs = (extAmount: string) => ({ proof: {}, extData: { recipient: "0x0", extAmount, encryptedOutput0: "0x01", encryptedOutput1: "0x02" } });

test("relays withdrawals, transfers and bridge calls to our pools only", () => {
  assert.doesNotThrow(() => validate({ chain: "stellar", pool: S, fn: "transact", args: stellarArgs("-5000000") }));
  assert.doesNotThrow(() => validate({ chain: "stellar", pool: S, fn: "transact", args: stellarArgs("0") }));
  assert.doesNotThrow(() => validate({ chain: "stellar", pool: S, fn: "bridge_out", args: { proof: {}, ext_data: {} } }));
  assert.doesNotThrow(() => validate({ chain: "sepolia", pool: E.toLowerCase(), fn: "transact", args: ethArgs("-500000") }));
  assert.doesNotThrow(() => validate({ chain: "sepolia", pool: E, fn: "bridgeIn", args: { proof: {}, extData: {} } }));
});

test("refuses deposits, other functions, other contracts and extra arguments", () => {
  const refused = (body: unknown, why: RegExp) => assert.throws(() => validate(body), why);
  refused({ chain: "stellar", pool: S, fn: "transact", args: stellarArgs("10") }, /deposits/);
  refused({ chain: "sepolia", pool: E, fn: "transact", args: ethArgs("1") }, /deposits/);
  refused({ chain: "stellar", pool: S, fn: "add_liquidity", args: stellarArgs("0") }, /not relayed/);
  refused({ chain: "sepolia", pool: E, fn: "postRemoteRoot", args: ethArgs("0") }, /not relayed/);
  refused({ chain: "stellar", pool: deployments.stellarTestnet.usdc.sac, fn: "transact", args: stellarArgs("0") }, /not a ZKross pool/);
  refused({ chain: "sepolia", pool: deployments.sepolia.usdc.address, fn: "bridgeIn", args: ethArgs("0") }, /not a ZKross pool/);
  refused({ chain: "stellar", pool: S, fn: "bridge_in", args: { proof: {}, ext_data: {}, sender: "G" } }, /expected args/);
  refused({ chain: "mainnet", pool: S, fn: "transact", args: stellarArgs("0") }, /chain/);
  refused({ chain: "stellar", pool: S, fn: "transact", args: stellarArgs("x") }, /bad external amount/);
});

test("refuses a proof or ext data that is not an object", () => {
  const refused = (body: unknown) => assert.throws(() => validate(body), /expected args/);
  // A string would reach the Stellar CLI as a raw argument.
  refused({ chain: "stellar", pool: S, fn: "bridge_in", args: { proof: "--help", ext_data: {} } });
  refused({ chain: "stellar", pool: S, fn: "bridge_in", args: { proof: {}, ext_data: "--source-account=zkross-deployer" } });
  refused({ chain: "stellar", pool: S, fn: "bridge_out", args: { proof: ["a"], ext_data: {} } });
  refused({ chain: "stellar", pool: S, fn: "bridge_out", args: { proof: null, ext_data: {} } });
  refused({ chain: "sepolia", pool: E, fn: "bridgeIn", args: { proof: "0x00", extData: {} } });
  refused({ chain: "sepolia", pool: E, fn: "bridgeIn", args: { proof: {}, extData: "0x00" } });
});

let base = "";
let server: ReturnType<typeof startRelayer>;
before(async () => {
  server = startRelayer(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());

test("CORS allows the site only, and the rate limit applies per IP", async () => {
  const bad = await fetch(`${base}/health`, { headers: { origin: "https://evil.example" } });
  assert.equal(bad.status, 403);
  const ok = await fetch(`${base}/health`, { headers: { origin: "http://127.0.0.1:5173" } });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("access-control-allow-origin"), "http://127.0.0.1:5173");
  const health = await ok.json();
  assert.equal(health.fee, "0");
  assert.match(health.accounts.stellar, /^G[A-Z2-7]{55}$/);
  assert.match(health.accounts.sepolia, /^0x[0-9a-fA-F]{40}$/);
  const refused = await fetch(`${base}/relay`, { method: "POST", body: JSON.stringify({ chain: "stellar", pool: S, fn: "add_liquidity", args: stellarArgs("0") }) });
  assert.equal(refused.status, 400);
  assert.match((await refused.json()).error, /not relayed/);
  const codes = [];
  for (let i = 0; i < 4; i++) codes.push((await fetch(`${base}/health`)).status);
  assert.ok(codes.includes(429), `expected a 429 after the limit, got ${codes}`);
});

test("rate-limits by the last X-Forwarded-For address behind a proxy", async () => {
  assert.equal(clientIp("1.1.1.1, 203.0.113.9"), "203.0.113.9");
  assert.equal(clientIp(["1.1.1.1", "203.0.113.9"]), "203.0.113.9");
  assert.equal(clientIp(undefined), "");
  // A client rotating the first entry it writes is still one client: the proxy's own last entry.
  const codes = [];
  for (let i = 0; i < 7; i++) codes.push((await fetch(`${base}/health`, { headers: { "x-forwarded-for": `10.0.0.${i}, 198.51.100.7` } })).status);
  assert.ok(codes.includes(429), `expected a 429 for one proxied client, got ${codes}`);
  // Another proxied client keeps its own budget.
  assert.equal((await fetch(`${base}/health`, { headers: { "x-forwarded-for": "198.51.100.8" } })).status, 200);
});

test("/health turns 503 when a root poster in the same process stops finishing rounds", async () => {
  const { heartbeat } = await import("./lib/health.ts");
  let now = 0;
  const hb = heartbeat("root-poster-test", 1_000, () => now);
  assert.equal(health().status, 200);
  now += 10_000;
  const stale = health();
  assert.equal(stale.status, 503);
  assert.equal((stale.body.loops as any)["root-poster-test"].ok, false);
  // Over HTTP (a fresh client address, under the rate limit): /health stays
  // the relayer's own "ok", only /health/loops carries the loops' state.
  const headers = { "x-forwarded-for": "198.51.100.42" };
  const plain = await fetch(`${base}/health`, { headers });
  assert.equal(plain.status, 200);
  const plainBody = await plain.json();
  assert.equal(plainBody.ok, true);
  assert.equal(plainBody.loops["root-poster-test"].ok, false);
  const loops = await fetch(`${base}/health/loops`, { headers });
  assert.equal(loops.status, 503);
  assert.equal((await loops.json()).ok, false);
  hb.beat(new Error("round failed"));
  now += 10_000;
  assert.equal(health().status, 503, "rounds that only fail do not count");
  hb.beat();
  assert.equal(health().status, 200);
});
