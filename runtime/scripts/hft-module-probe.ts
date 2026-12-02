/**
 * Live probe of the Cypher HFT module against real Binance endpoints.
 * Proves: depth guard rejects thin books, post-only guard prevents taker fees,
 * and multi-symbol discovery picks only symbols with real depth.
 */
import { CypherHftModule, assessSymbol, assertVenue, DEFAULT_HFT_CONFIG } from "../../api/lib/hft/cypherHftModule";
import { SpotMakerAdapter, roundToTick, roundToStep } from "../../api/lib/hft/spotMakerAdapter";

async function main() {
  console.log("=== 1. venue routing guard ===");
  const cases: [string, "binance" | "headway"][] = [
    ["hft", "binance"], ["hft", "headway"], ["core", "headway"], ["core", "binance"],
  ];
  for (const [cls, venue] of cases) {
    try { assertVenue(cls, venue); console.log(`  ${cls} -> ${venue}: ALLOWED`); }
    catch (e: any) { console.log(`  ${cls} -> ${venue}: BLOCKED (${e.message.slice(0, 60)}...)`); }
  }

  console.log("\n=== 2. tick/step rounding ===");
  console.log(`  BUY 59951.667 @ tick 0.01 -> ${roundToTick(59951.667, 0.01, "BUY")} (floors)`);
  console.log(`  SELL 59951.661 @ tick 0.01 -> ${roundToTick(59951.661, 0.01, "SELL")} (ceils)`);
  console.log(`  qty 0.00034789 @ step 0.00001 -> ${roundToStep(0.00034789, 0.00001)} (floors)`);

  console.log("\n=== 3. depth guard on real books ===");
  const probe = new SpotMakerAdapter();
  for (const sym of ["BTCFDUSD", "ETHFDUSD", "BTCUSDC", "SOLUSDC", "ETHUSDC"]) {
    try {
      const [f, d] = await Promise.all([
        probe.loadFilters(sym),
        fetch(`https://data-api.binance.vision/api/v3/depth?symbol=${sym}&limit=1`).then(r => r.json()),
      ]);
      const b = (d as any).bids[0], a = (d as any).asks[0];
      const v = assessSymbol({ bestBid: +b[0], bestAsk: +a[0], bidQty: +b[1], askQty: +a[1], zeroMakerFee: f.zeroMakerFee }, DEFAULT_HFT_CONFIG);
      console.log(`  ${sym.padEnd(9)} zeroMaker=${String(f.zeroMakerFee).padEnd(5)} topDepth=$${v.topDepthUsd.toFixed(0).padStart(6)} spread=${v.spreadBps.toFixed(3)}bps -> ${v.ok ? "QUOTE" : "SKIP: " + v.reason?.slice(0, 55)}`);
    } catch (e: any) { console.log(`  ${sym}: ${e.message.slice(0, 60)}`); }
  }

  console.log("\n=== 4. module discovery (paper mode) ===");
  const mod = new CypherHftModule({ symbols: ["BTCFDUSD", "SOLUSDC", "ETHUSDC", "BTCUSDC"], totalCapital: 100 });
  console.log(`  paper=${mod.isPaper} venue=${mod.venue}`);
  await mod.discover();
  const snap = mod.snapshot();
  console.log(`  active: ${snap.activeSymbols.join(", ") || "(none)"}`);
  for (const d of snap.disabledSymbols) console.log(`  skipped ${d.symbol}: ${d.reason?.slice(0, 70)}`);

  console.log("\n=== 5. post-only guard on a live symbol ===");
  const tgt = snap.activeSymbols[0];
  if (tgt) {
    // Deliberately try to cross the spread — must be refused, never a taker fill.
    const book = await probe.bookTicker(tgt);
    const cross = await probe.buildQuote(tgt, "BUY", book.ask * 1.001, 20, book);
    console.log(`  crossing BUY: ok=${cross.ok} reason="${cross.reason?.slice(0, 75)}"`);
    const passive = await probe.buildQuote(tgt, "BUY", book.bid * 0.999, 20, book);
    console.log(`  passive BUY : ok=${passive.ok} px=${passive.quote?.price} qty=${passive.quote?.qty} notional=$${passive.quote?.notional.toFixed(2)}`);
    // below minNotional must be rejected
    const tiny = await probe.buildQuote(tgt, "BUY", book.bid * 0.999, 1, book);
    console.log(`  $1 notional : ok=${tiny.ok} reason="${tiny.reason?.slice(0, 60)}"`);
    const r = await mod.quoteSymbol(tgt, { vpin: 0.3, alphaTilt: 0.2 });
    console.log(`  quoteSymbol : ok=${r.ok} ${r.quote ? `px=${r.quote.price} ${r.quote.side}` : r.reason?.slice(0, 60)}`);
  }
}
main().catch(e => { console.error(e); process.exit(1); });
