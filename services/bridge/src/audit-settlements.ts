// Settlement audit (threat model F-8): flags every refunded message whose
// claim nullifier was spent on the other chain, the one sign that the refund
// attester (TA-4) refunded a message that was also claimed. A claim nullifier
// is derived from the message's GVK ciphertext, so only the holder of the
// Global View Key admin scalar (ZKROSS_GVK_PRIV) can run it; it reads the
// indexer (ZKROSS_INDEXER_URL) and nothing else, and writes nothing.
//
//   tsx src/audit-settlements.ts         exits 1 when a refund is flagged
import { Indexer, type IndexerChain } from "./lib/indexer.ts";
import { hex32 } from "./lib/prover.ts";
import { type Chain, type Message, claimNullifierOf, indexerChain, messageOf } from "./refund-attester.ts";

export type Flagged = { chain: Chain; c: string; claimNullifier: string } | { chain: Chain; c: string; unauditable: string };

/** The chain where a message from `c` is claimed. */
const destination = (c: Chain): IndexerChain => (c === "stellar" ? "ethereum" : "stellar");

/** The refunded messages among `refunded` whose claim nullifier is in `spent` (0x-hex, lowercase), and
 * those whose ciphertext cannot give one (does not decrypt or rebuild C): unauditable, also flagged. */
export function refundsOfClaimedMessages(refunded: Message[], spent: Set<string>, claimNullifier: (m: Message) => bigint): Flagged[] {
  const out: Flagged[] = [];
  for (const m of refunded) {
    let cn: string;
    try {
      cn = hex32(claimNullifier(m));
    } catch (e) {
      out.push({ chain: m.chain, c: m.c.toString(), unauditable: (e as Error).message.split("\n")[0] });
      continue;
    }
    if (spent.has(cn)) out.push({ chain: m.chain, c: m.c.toString(), claimNullifier: cn });
  }
  return out;
}

/** Audits both directions through the indexer. */
export async function audit(indexer: Pick<Indexer, "bridgeOuts" | "claimNullifiers"> = new Indexer(), claimNullifier = claimNullifierOf): Promise<{ refunds: number; flagged: Flagged[] }> {
  let refunds = 0;
  const flagged: Flagged[] = [];
  for (const chain of ["stellar", "sepolia"] as Chain[]) {
    const refunded = (await indexer.bridgeOuts(indexerChain(chain)))
      .filter((b) => b.settlement === "refunded")
      .map((b) => messageOf(chain, b))
      .filter((m): m is Message => m !== null);
    refunds += refunded.length;
    flagged.push(...refundsOfClaimedMessages(refunded, await indexer.claimNullifiers(destination(chain)), claimNullifier));
  }
  return { refunds, flagged };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { refunds, flagged } = await audit();
  for (const f of flagged)
    console.error(
      "unauditable" in f
        ? `[audit] ${f.chain} message ${f.c} was refunded, but its claim nullifier cannot be derived: ${f.unauditable}`
        : `[audit] ${f.chain} message ${f.c} was refunded, but its claim nullifier ${f.claimNullifier} is spent on the other chain`,
    );
  console.log(`[audit] ${refunds} refunds checked, ${flagged.length} flagged`);
  process.exitCode = flagged.length > 0 ? 1 : 0;
}
