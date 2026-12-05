/**
 * Live paper-trading session — quotes against the REAL Binance L2 book.
 *
 * No orders are ever sent. This is the first honest measurement of whether the
 * L2-microprice / A–S / VPIN / lead-lag stack produces positive markout, which is
 * the one number that decides if the strategy has an edge at all.
 *
 * Usage:
 *   npx tsx scripts/hft-paper-run.ts [minutes]
 */
import { LiveBookFeed } from "../../api/lib/hft/liveBookFeed";
import { PaperMarkoutEngine } from "../../api/lib/hft/paperEngine";
import { SpotMakerAdapter } from "../../api/lib/hft/spotMakerAdapter";

const minutes = Number(process.argv[2] ?? 5);

async function main() {
  console.log("=== Cypher HFT — LIVE paper mode (no orders) ===");
  console.log(`duration: ${minutes} min | venue: Binance Spot | order type: LIMIT_MAKER (paper)\n`);

  const feed = new LiveBookFeed({ staleMs: 250 });
  const paper = new PaperMarkoutEngine(feed, { totalCapitalUsdc: 100 });

  // Fee guard: must be answered before live keys are ever considered.
  const adapter = new SpotMakerAdapter(); // paper: no credentials
  const feeChecks = [];
  for (const s of ["SOLUSDC", "ETHUSDC", "BTCUSDC"]) {
    feeChecks.push(await adapter.verifyMakerFee(s));
  }
  paper.setFeeChecks(feeChecks);
  console.log("FEE GUARD (live orders blocked until verified):");
  for (const c of feeChecks) {
    console.log(`  ${c.symbol.padEnd(8)} source=${c.source.padEnd(10)} ok=${c.ok} — ${c.reason ?? "confirmed"}`);
  }
  console.log();

  feed.start();

  // Wait for books to sync before quoting.
  const syncDeadline = Date.now() + 30_000;
  while (Date.now() < syncDeadline) {
    await new Promise((r) => setTimeout(r, 500));
    const fresh = feed.symbols().filter((s) => feed.isFresh(s)).length;
    if (fresh === feed.symbols().length) break;
  }
  const freshNow = feed.symbols().filter((s) => feed.isFresh(s)).length;
  console.log(`BOOKS SYNCED: ${freshNow}/${feed.symbols().length} fresh\n`);
  if (freshNow === 0) {
    console.log("NO_LIVE_BOOK — refusing to quote. Exiting.");
    feed.stop();
    process.exit(1);
  }

  paper.start();

  const deadline = Date.now() + minutes * 60_000;
  let lastPrint = 0;

  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 1000));
    if (Date.now() - lastPrint < 10_000) continue;
    lastPrint = Date.now();

    const s = paper.snapshot();
    const mo = s.markout.byHorizon;
    const fmt = (k: string) => {
      const h = mo[k];
      return h && h.n > 0 ? `${h.meanBps >= 0 ? "+" : ""}${h.meanBps.toFixed(2)}bps(n=${h.n},win=${h.winRate}%)` : "—";
    };
    console.log(
      `[${new Date().toISOString().slice(11, 19)}] equity=$${s.pool.equityUsdc.toFixed(2)} (${s.pool.pnlPct >= 0 ? "+" : ""}${s.pool.pnlPct.toFixed(3)}%) ` +
        `pool=$${s.pool.availableUsdc.toFixed(2)} quotes=${s.quotes.posted} fills=${s.fills.strict}s/${s.fills.touch}t`
    );
    console.log(`            markout +100ms=${fmt("100")} +500ms=${fmt("500")} +2s=${fmt("2000")}`);
    for (const sym of s.symbols) {
      const age = s.bookFreshness.find((b) => b.symbol === sym.symbol)?.lastAgeMs ?? -1;
      console.log(
        `            ${sym.symbol.padEnd(8)} ${sym.lastReason.padEnd(34)} bid=${sym.lastBid} ask=${sym.lastAsk} ` +
          `inv=${sym.inventoryBase.toFixed(6)} age=${age}ms`
      );
    }
  }

  const final = paper.snapshot();
  paper.stop();
  feed.stop();

  console.log("\n=== FINAL ===");
  console.log(JSON.stringify(final, null, 2));

  console.log("\n=== VERDICT ===");
  const strictFills = final.fills.strict;
  if (strictFills === 0) {
    console.log(`No strict fills in ${minutes} min. Quotes posted: ${final.quotes.posted}.`);
    console.log("This is a REAL result, not a bug: quoting 1 tick inside a 1–2 bps spread on");
    console.log("liquid USDC pairs means most resting orders never get run through.");
  } else {
    for (const [k, v] of Object.entries(final.markout.byHorizon)) {
      if (v.n > 0) console.log(`markout +${k}ms: ${v.meanBps.toFixed(3)} bps over ${v.n} fills (win ${v.winRate}%)`);
    }
  }
  process.exit(0);
}

main().catch((e) => { console.error(e); process.exit(1); });
