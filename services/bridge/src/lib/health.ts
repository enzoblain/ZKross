// Liveness of the looping services (root poster, refund attester). A loop
// reports each round here; /health answers 503 once no round has succeeded
// for three intervals, so a hung RPC call, a loop whose rounds all fail or a
// dead loop is noticed, not just a dead process. Error messages are not
// exposed: they may quote an RPC URL.
import http from "node:http";

export type Heartbeat = {
  name: string;
  /** Marks a round finished; `error` is set when it failed (the loop still lives). */
  beat(error?: unknown): void;
  /** The `/health` body and status code. */
  report(now?: number): { status: number; body: Record<string, unknown> };
};

const beats = new Map<string, Heartbeat>();

/** A heartbeat for a loop that runs a round every `intervalMs`; stale after three. */
export function heartbeat(name: string, intervalMs: number, clock: () => number = Date.now): Heartbeat {
  const startedAt = clock();
  let lastRound: number | null = null;
  let lastOk: number | null = null;
  let failing = false;
  const hb: Heartbeat = {
    name,
    beat(error) {
      lastRound = clock();
      failing = error !== undefined;
      if (!failing) lastOk = lastRound;
    },
    report(now = clock()) {
      // Healthy means rounds keep *succeeding*: a loop whose every round
      // fails (RPC down, account out of funds) must alert too. Before the
      // first success, allow three intervals from start-up.
      const stale = now - (lastOk ?? startedAt) > 3 * intervalMs;
      const body = {
        ok: !stale,
        service: name,
        intervalSeconds: intervalMs / 1000,
        lastRoundAgoSeconds: lastRound === null ? null : Math.round((now - lastRound) / 1000),
        lastSuccessAgoSeconds: lastOk === null ? null : Math.round((now - lastOk) / 1000),
        lastRoundFailed: failing,
        ...(stale ? { error: `no round succeeded in the last ${Math.round((3 * intervalMs) / 1000)} seconds` } : {}),
      };
      return { status: stale ? 503 : 200, body };
    },
  };
  beats.set(name, hb);
  return hb;
}

/**
 * How long a loop waits before its next round: rounds start every
 * `intervalMs` from the start of the previous one, not a full interval after
 * it ends, so a slow round (Stellar confirmation) does not stretch the gap
 * between beats past the three-interval threshold.
 */
export function untilNextRound(roundStart: number, intervalMs: number, now: number = Date.now()): number {
  return Math.max(0, roundStart + intervalMs - now);
}

/**
 * Runs `round` every `intervalMs` (or once), reporting each round to a
 * heartbeat named `name`; serves that heartbeat's `/health` on `healthPort`
 * (loopback) when one is given and the loop is not a single round. A round
 * returns how many of its items failed: any failure, or a throw, marks the
 * round failed, and the loop goes on.
 */
export async function runRounds(o: {
  name: string;
  intervalMs: number;
  round: () => Promise<number>;
  once?: boolean;
  healthPort?: number;
  sleep?: (ms: number) => Promise<void>;
  clock?: () => number;
}): Promise<Heartbeat> {
  const clock = o.clock ?? Date.now;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const hb = heartbeat(o.name, o.intervalMs, clock);
  if (!o.once && o.healthPort !== undefined) serveHealth(hb, o.healthPort);
  for (;;) {
    const roundStart = clock();
    try {
      const failed = await o.round();
      hb.beat(failed > 0 ? new Error(`${failed} item(s) failed`) : undefined);
    } catch (e) {
      console.error(`[${o.name}] ${(e as Error).message}`);
      hb.beat(e);
    }
    if (o.once) return hb;
    await sleep(untilNextRound(roundStart, o.intervalMs, clock()));
  }
}

/** Heartbeats registered in this process (the relayer folds them into its own /health). */
export function registered(): Heartbeat[] {
  return [...beats.values()];
}

/** Serves `GET /health` for one heartbeat on `host:port` (loopback by default). */
export function serveHealth(hb: Heartbeat, port: number, host = "127.0.0.1"): http.Server {
  const server = http.createServer((req, res) => {
    const { status, body } = req.method === "GET" && req.url === "/health" ? hb.report() : { status: 404, body: { error: "not found" } };
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  });
  // A taken port must not take the loop down with it: run without the route.
  server.on("error", (e) => console.error(`[${hb.name}] health route disabled: ${(e as Error).message}`));
  server.listen(port, host, () => console.log(`[${hb.name}] health on http://${host}:${port}/health`));
  return server;
}
