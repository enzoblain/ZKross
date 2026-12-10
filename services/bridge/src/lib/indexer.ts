// The persistent indexer (services/indexer, docs/indexer.md) from the bridge
// services: the RPC only serves about 7 days of Stellar events, so the
// services read the pools' history here. The indexer only tells them what to
// look at: every decision is confirmed against the pool itself (pending
// status, roots), so a wrong or stale indexer can delay a settlement or a
// root, never make one wrong.
import { env } from "./config.ts";

/** Base URL of the indexer's HTTP API (default: the local indexer). */
export const INDEXER_URL = (env.ZKROSS_INDEXER_URL ?? "http://127.0.0.1:8790").replace(/\/+$/, "");

export type IndexerChain = "stellar" | "ethereum";
export type Fetch = (url: string) => Promise<{ status: number; json(): Promise<any> }>;

export type IndexedBridgeOut = {
  bridgeMessage: string;
  outboxIndex: number;
  deadlineBucket: string;
  bridgeCiphertext: { rx: string; ry: string; c1: string; c2: string; c3: string } | null;
  settlement: "finalized" | "refunded" | null;
};

export class Indexer {
  constructor(
    private readonly base = INDEXER_URL,
    private readonly fetchImpl: Fetch = fetch,
  ) {}

  /** A JSON body, or null on 404 (not indexed yet). */
  async get(path: string): Promise<any | null> {
    const r = await this.fetchImpl(`${this.base}${path}`);
    if (r.status === 404) return null;
    if (r.status === 429) throw new Error(`indexer ${path}: rate-limited (HTTP 429); raise ZKROSS_INDEXER_RATE or retry later`);
    if (r.status !== 200) throw new Error(`indexer ${path}: HTTP ${r.status}`);
    return r.json();
  }

  /** Every item of a paged list (`bridge-outs`, `events`, ...). */
  async list<T>(chain: IndexerChain, name: string): Promise<T[]> {
    const out: T[] = [];
    let after = 0;
    for (;;) {
      const page = await this.get(`/v1/${chain}/${name}?after=${after}&limit=1000`);
      if (!page) throw new Error(`indexer: ${chain} is not indexed`);
      out.push(...page.items);
      if (page.next === null) return out;
      after = page.next;
    }
  }

  bridgeOuts(chain: IndexerChain): Promise<IndexedBridgeOut[]> {
    return this.list<IndexedBridgeOut>(chain, "bridge-outs");
  }

  /** Claim nullifiers spent by `bridge_in` on `chain`, as 0x-hex. */
  async claimNullifiers(chain: IndexerChain): Promise<Set<string>> {
    const events = await this.list<{ name: string; data: { claim_nullifier?: string } }>(chain, "events");
    return new Set(events.filter((e) => e.name === "bridge_in").map((e) => String(e.data.claim_nullifier).toLowerCase()));
  }

  /** The outbox root after its first `count` leaves, rebuilt from the indexed events, or null when fewer are indexed. */
  async outboxRoot(chain: IndexerChain, count: number): Promise<bigint | null> {
    const r = await this.get(`/v1/${chain}/trees/outbox?count=${count}`);
    return r ? BigInt(r.root) : null;
  }

  /** The chain's root-check result: true, false (a mismatch), or null (not checked yet). */
  async verified(chain: IndexerChain): Promise<boolean | null> {
    const s = await this.get("/v1/status");
    return s?.[chain]?.verified ?? null;
  }
}
