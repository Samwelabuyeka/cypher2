/**
 * Live probe: does the L2 feed actually deliver a tradeable book?
 *
 * Prints real depth levels, real microprice, real perp lead-lag, and real
 * VPIN/run state. If any of this is empty, the paper engine must stand down
 * (NO_LIVE_BOOK) rather than invent a book.
 */
import { LiveBookFeed } from "../../api/lib/hft/liveBookFeed";

async function main() {
  const feed = new LiveBookFeed({ staleMs: 250 });
  feed.start();

  const deadline = Date.now() + 20_000;
  let lastReport = 0;

  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 250));
    if (Date.now() - lastReport < 3000) continue;
    lastReport = Date.now();

    const s = feed.stats();
    console.log(
      `\n[${new Date().toISOString().slice(11, 19)}] spot=${s.spotConnected ? "UP" : "DOWN"} futures=${s.futuresConnected ? "UP" : "DOWN"}`
    );
    for (const sym of s.symbols) {
      const st = feed.book(sym.symbol)!;
      const top = st.engine.top();
      const imb = st.engine.imbalance(5);
      console.log(
        `  ${sym.symbol.padEnd(8)} fresh=${String(sym.fresh).padEnd(5)} age=${String(sym.ageMs).padStart(4)}ms ` +
          `depth=${sym.depthLevels.bids}/${sym.depthLevels.asks} ` +
          `bid=${top ? top.bidPrice : "-"} ask=${top ? top.askPrice : "-"} ` +
          `spread=${sym.spreadBps.toFixed(2)}bps micro=${sym.micropriceEdgeBps.toFixed(3)}bps ` +
          `vpin=${st.vpin.value().toFixed(2)} run=${st.runs.currentRun} trades=${st.tradeMessages}`
      );
      void imb;
    }
    console.log(
      "  lead: " +
        s.lead.map((l) => `${l.symbol} n=${l.samples} 100ms=${l.return100ms.toFixed(2)}bps 500ms=${l.return500ms.toFixed(2)}bps`).join(" | ")
    );
  }

  feed.stop();
  const final = feed.stats();
  const anyFresh = final.symbols.filter((x) => x.fresh).length;
  console.log(`\n=== VERDICT ===`);
  console.log(`fresh books: ${anyFresh}/${final.symbols.length}`);
  console.log(`spot connected: ${final.spotConnected}, futures connected: ${final.futuresConnected}`);
  console.log(anyFresh > 0 ? "LIVE L2 AVAILABLE — paper engine can quote" : "NO_LIVE_BOOK — engine must stand down");
  process.exit(anyFresh > 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
