// Offline checks of the loop heartbeat and its health server.
//   node --import tsx --test src/lib/health.test.ts
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { heartbeat, registered, runRounds, serveHealth, untilNextRound } from "./health.ts";

test("a heartbeat is healthy while rounds finish and stale after three intervals", () => {
  let now = 1_000_000;
  const hb = heartbeat("t-stale", 60_000, () => now);
  assert.equal(hb.report().status, 200, "healthy at start-up");
  now += 179_000;
  assert.equal(hb.report().status, 200);
  now += 2_000;
  const stale = hb.report();
  assert.equal(stale.status, 503);
  assert.equal(stale.body.ok, false);
  hb.beat();
  assert.equal(hb.report().status, 200);
  assert.equal(hb.report().body.lastSuccessAgoSeconds, 0);
});

test("a failed round keeps the loop alive but is reported, without the error text", () => {
  let now = 0;
  const hb = heartbeat("t-fail", 1_000, () => now);
  hb.beat(new Error("https://rpc.example/key123 refused"));
  now += 1_000;
  const r = hb.report();
  assert.equal(r.status, 200);
  assert.equal(r.body.lastRoundFailed, true);
  assert.equal(r.body.lastSuccessAgoSeconds, null);
  assert.ok(!JSON.stringify(r.body).includes("key123"));
  assert.ok(registered().some((h) => h.name === "t-fail"));
});

test("serveHealth answers GET /health only", async () => {
  const hb = heartbeat("t-http", 60_000);
  const server = serveHealth(hb, 0);
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const ok = await fetch(`${base}/health`);
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).service, "t-http");
  assert.equal((await fetch(`${base}/other`)).status, 404);
  assert.equal((await fetch(`${base}/health`, { method: "POST" })).status, 404);
  server.close();
});

test("a loop whose every round fails turns unhealthy after three intervals", () => {
  let now = 0;
  const hb = heartbeat("t-allfail", 1_000, () => now);
  for (let i = 0; i < 5; i++) {
    now += 1_000;
    hb.beat(new Error("rpc down"));
  }
  const r = hb.report();
  assert.equal(r.status, 503);
  assert.equal(r.body.lastRoundFailed, true);
});

test("serveHealth survives a taken port", async () => {
  const first = serveHealth(heartbeat("t-port-a", 1_000), 0);
  await new Promise((r) => first.once("listening", r));
  const port = (first.address() as AddressInfo).port;
  const second = serveHealth(heartbeat("t-port-b", 1_000), port);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(second.listening, false);
  first.close();
});

test("rounds start every interval from the previous round's start", () => {
  assert.equal(untilNextRound(0, 60_000, 10_000), 50_000, "a short round waits the rest of the interval");
  assert.equal(untilNextRound(0, 60_000, 90_000), 0, "a round longer than the interval starts the next at once");
});

test("runRounds reports each round: items that failed or a throw mark it failed", async () => {
  let now = 0;
  const run = (round: () => Promise<number>) => runRounds({ name: `t-rounds-${Math.random()}`, intervalMs: 1_000, once: true, round, clock: () => now });
  assert.equal((await run(async () => 0)).report().body.lastRoundFailed, false);
  assert.equal((await run(async () => 2)).report().body.lastRoundFailed, true);
  const originalError = console.error;
  console.error = () => {};
  try {
    const thrown = await run(async () => {
      throw new Error("rpc down");
    });
    assert.equal(thrown.report().body.lastRoundFailed, true);
    assert.equal(thrown.report().body.lastSuccessAgoSeconds, null);
  } finally {
    console.error = originalError;
  }
});

test("runRounds keeps rounds an interval apart from their starts", async () => {
  let now = 0;
  const waits: number[] = [];
  let rounds = 0;
  await assert.rejects(
    runRounds({
      name: "t-rounds-loop",
      intervalMs: 60_000,
      clock: () => now,
      round: async () => {
        now += 10_000;
        if (++rounds === 3) throw new Error("stop");
        return 0;
      },
      sleep: async (ms) => {
        waits.push(ms);
        now += ms;
        if (waits.length === 2) throw new Error("stop");
      },
    }),
    /stop/,
  );
  assert.deepEqual(waits, [50_000, 50_000]);
});
