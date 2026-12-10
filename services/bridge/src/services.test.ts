// Offline checks of the refund attester, the root poster, the settlement
// audit and the Stellar reads (threat model F-2 to F-4, F-7 to F-9, F-11).
//   node --import tsx --test src/services.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";

process.env.SEPOLIA_ATTESTER_KEY = `0x${"11".repeat(32)}`;
process.env.SEPOLIA_POSTER_KEY = `0x${"22".repeat(32)}`;
const { Indexer } = await import("./lib/indexer.ts");
const { GRACE, due, round, sepoliaClaimed, sepoliaSubmitter } = await import("./refund-attester.ts");
type Message = import("./refund-attester.ts").Message;
const { confirmRoot } = await import("./root-poster.ts");
const { audit, refundsOfClaimedMessages } = await import("./audit-settlements.ts");
const stellar = await import("./lib/stellar.ts");
const { privateKeyToAccount } = await import("viem/accounts");

const HOUR = 3600n;
const NOW = 1_800_000_000n;
const ct = { rx: "0x01", ry: "0x02", c1: "0x03", c2: "0x04", c3: "0x05" };
const out = (c: number, deadlineBucket: bigint, settlement: "finalized" | "refunded" | null = null) => ({
  bridgeMessage: `0x${c.toString(16).padStart(64, "0")}`,
  outboxIndex: 2 * c,
  deadlineBucket: deadlineBucket.toString(),
  bridgeCiphertext: ct,
  settlement,
});

/** An indexer API over fixed lists, paged as the real one. */
function fakeIndexer(lists: Record<string, any[]>, extra: Record<string, any> = {}) {
  const seen: string[] = [];
  const fetchImpl = async (url: string) => {
    const u = new URL(url);
    seen.push(u.pathname + u.search);
    if (u.pathname in extra) return { status: extra[u.pathname] === null ? 404 : 200, json: async () => extra[u.pathname] };
    const items = (lists[u.pathname] ?? []).map((x, i) => ({ seq: i + 1, ...x }));
    const after = Number(u.searchParams.get("after") ?? 0);
    const limit = 2;
    const rest = items.filter((x) => x.seq > after);
    const page = rest.slice(0, limit);
    return { status: 200, json: async () => ({ items: page, next: rest.length > limit ? page[page.length - 1].seq : null }) };
  };
  return { indexer: new Indexer("http://indexer", fetchImpl), seen };
}

test("lists pending messages from the indexer past the RPC window", async () => {
  // Deadlines 30 days old: far outside the RPC's ~7-day event window.
  const old = (NOW - 30n * 24n * HOUR) / HOUR;
  const { indexer, seen } = fakeIndexer({
    "/v1/stellar/bridge-outs": [out(1, old), out(2, old, "refunded"), out(3, old), out(4, NOW / HOUR + 5n)],
    "/v1/ethereum/bridge-outs": [out(5, old), out(6, old, "finalized")],
  });
  const msgs = await due({ indexer, now: () => NOW }, ["stellar", "sepolia"]);
  assert.deepEqual(
    msgs.map((m) => [m.chain, m.c]),
    [["stellar", 1n], ["stellar", 3n], ["sepolia", 5n]],
  );
  assert.ok(seen.some((p) => p.includes("after=2")), "pages through the list");
  // The grace hour: due only from deadline + 1 h.
  const edge = NOW / HOUR - 1n;
  const at = (now: bigint) => due({ indexer: fakeIndexer({ "/v1/stellar/bridge-outs": [out(7, edge)] }).indexer, now: () => now }, ["stellar"]);
  assert.equal((await at(edge * HOUR + GRACE - 1n)).length, 0);
  assert.equal((await at(edge * HOUR + GRACE)).length, 1);
});

test("one failing message does not stop the others", async () => {
  const old = NOW / HOUR - 10n;
  const { indexer } = fakeIndexer({ "/v1/stellar/bridge-outs": [out(1, old), out(2, old), out(3, old), out(4, old)] });
  const settledOn: bigint[] = [];
  const r = await round({
    indexer,
    now: () => NOW,
    claimNullifierOf: (m) => {
      if (m.c === 2n) throw new Error("decrypted fields do not rebuild C 2");
      return m.c + 100n;
    },
    chains: {
      isPending: async (m) => m.c !== 4n,
      claimed: async (m) => {
        if (m.c === 3n) throw new Error("RPC timeout");
        return false;
      },
      settle: async (m, claimed) => {
        settledOn.push(m.c);
        return `tx-${m.c}-${claimed}`;
      },
    },
  });
  assert.deepEqual(settledOn, [1n]);
  assert.deepEqual(r.settled, [{ chain: "stellar", c: "1", status: "refunded", tx: "tx-1-false" }]);
  assert.deepEqual(
    r.failed.map((f) => [f.c, f.error]),
    [["2", "decrypted fields do not rebuild C 2"], ["3", "RPC timeout"]],
  );
});

test("attester checks claims at a finalized block", async () => {
  const m: Message = { chain: "stellar", c: 1n, deadline: 500_000n, ct: {} as any };
  const reads: any[] = [];
  const client = (finalizedTime: bigint) => ({
    getBlock: async (a: { blockTag: string }) => {
      assert.equal(a.blockTag, "finalized");
      return { number: 77n, timestamp: finalizedTime };
    },
    readContract: async (a: any) => {
      reads.push(a);
      return true;
    },
  });
  // The finalized block is still before the deadline: a claim may land above it, so no answer yet.
  assert.equal(await sepoliaClaimed(client(m.deadline * HOUR - 1n), "0x0000000000000000000000000000000000000001", m, 9n), null);
  assert.equal(reads.length, 0);
  assert.equal(await sepoliaClaimed(client(m.deadline * HOUR), "0x0000000000000000000000000000000000000001", m, 9n), true);
  assert.equal(reads[0].blockNumber, 77n);
  assert.deepEqual(reads[0].args, [9n]);
  // A round waits on a null answer rather than refunding.
  const settled: bigint[] = [];
  const { indexer } = fakeIndexer({ "/v1/stellar/bridge-outs": [out(1, NOW / HOUR - 10n)] });
  const r = await round({
    indexer,
    now: () => NOW,
    claimNullifierOf: () => 1n,
    chains: { isPending: async () => true, claimed: async () => null, settle: async (x) => (settled.push(x.c), "tx") },
  });
  assert.deepEqual([settled, r.settled, r.failed], [[], [], []]);
});

test("attester submits with its own Sepolia key", () => {
  const submitter = sepoliaSubmitter().address;
  assert.equal(submitter, privateKeyToAccount(process.env.SEPOLIA_ATTESTER_KEY as `0x${string}`).address);
  assert.notEqual(submitter, privateKeyToAccount(process.env.SEPOLIA_POSTER_KEY as `0x${string}`).address);
});

test("refuses to post a root the indexer has not verified", async () => {
  const fake = (verified: boolean | null, root: bigint | null) => ({
    verified: async () => verified,
    outboxRoot: async (_c: string, count: number) => (count === 4 ? root : null),
  });
  await assert.doesNotReject(confirmRoot(fake(true, 42n), "stellar", 4, 42n));
  await assert.doesNotReject(confirmRoot(fake(null, 42n), "ethereum", 4, 42n));
  await assert.rejects(confirmRoot(fake(true, 41n), "stellar", 4, 42n), /disagrees/);
  await assert.rejects(confirmRoot(fake(true, 42n), "stellar", 6, 42n), /fewer than 6/);
  await assert.rejects(confirmRoot(fake(false, 42n), "ethereum", 4, 42n), /mismatch/);
  // Through the real client: the indexer's outbox tree endpoint and status.
  const { indexer, seen } = fakeIndexer({}, { "/v1/status": { stellar: { verified: true } }, "/v1/stellar/trees/outbox": { root: "0x2a", count: 4 } });
  await assert.doesNotReject(confirmRoot(indexer, "stellar", 4, 42n));
  assert.ok(seen.includes("/v1/stellar/trees/outbox?count=4"));
});

test("flags a refund whose claim nullifier is spent on the other chain", async () => {
  const msg = (chain: "stellar" | "sepolia", c: bigint): Message => ({ chain, c, deadline: 1n, ct: {} as any });
  const hex = (v: bigint) => `0x${v.toString(16).padStart(64, "0")}`;
  assert.deepEqual(
    refundsOfClaimedMessages([msg("stellar", 1n), msg("stellar", 2n)], new Set([hex(102n)]), (m) => m.c + 100n),
    [{ chain: "stellar", c: "2", claimNullifier: hex(102n) }],
  );
  // A ciphertext that does not decrypt is reported, not fatal.
  assert.deepEqual(
    refundsOfClaimedMessages([msg("sepolia", 3n), msg("sepolia", 2n)], new Set([hex(102n)]), (m) => {
      if (m.c === 3n) throw new Error("decrypted fields do not rebuild C 3");
      return m.c + 100n;
    }),
    [
      { chain: "sepolia", c: "3", unauditable: "decrypted fields do not rebuild C 3" },
      { chain: "sepolia", c: "2", claimNullifier: hex(102n) },
    ],
  );
  // Both directions through the indexer: refunded Stellar message 2 was claimed on Sepolia.
  const { indexer } = fakeIndexer({
    "/v1/stellar/bridge-outs": [out(1, 1n, "refunded"), out(2, 1n, "refunded"), out(3, 1n, "finalized")],
    "/v1/ethereum/bridge-outs": [out(4, 1n, "refunded")],
    "/v1/ethereum/events": [{ name: "bridge_in", data: { claim_nullifier: hex(102n) } }, { name: "bridge_in", data: { claim_nullifier: hex(103n) } }],
    "/v1/stellar/events": [{ name: "new_commitment", data: {} }],
  });
  const r = await audit(indexer, (m) => m.c + 100n);
  assert.equal(r.refunds, 3);
  assert.deepEqual(r.flagged, [{ chain: "stellar", c: "2", claimNullifier: hex(102n) }]);
});

test("reads go through a read-only identity, not the admin", () => {
  const argv = stellar.viewArgv("CPOOL", "is_claimed", { claim_nullifier: "1" });
  const source = argv[argv.indexOf("--source") + 1];
  assert.equal(source, stellar.READER_IDENTITY);
  assert.notEqual(source, "zkross-deployer");
  assert.ok(argv.includes("--send=no"));
});

test("an empty .env value counts as unset", async () => {
  process.env.ZKROSS_EMPTY_FOR_TEST = "";
  const { loadEnv } = await import("./lib/config.ts");
  assert.equal(loadEnv().ZKROSS_EMPTY_FOR_TEST, undefined);
});
