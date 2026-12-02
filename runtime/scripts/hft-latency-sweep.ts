/**
 * Is adverse selection a latency problem or a structural one?
 *
 * The two-sided test lost 20-84% with bidFills ≈ askFills, which means each
 * round trip netted negative: spread captured < adverse move. If that is purely
 * a latency problem, driving latency to 0 should fix it. If it stays negative at
 * zero latency, the tape is simply toxic to passive quoting at that price.
 *
 * Also measures per-fill adverse selection directly:
 *   markout = (mid_{t+k} - fillPrice) * side, averaged over fills.
 * A maker with a real edge has POSITIVE markout. Negative markout = picked off.
 */
import { streamAggTrades } from "../../api/lib/hft/tickBacktester";
import { MicrostructureAlphaEngine } from "../../api/lib/analytics/microstructureAlpha";

const BPS = 10_000, CAPITAL = 100;

function simulate(px: number[], ts: number[], spr: number[], latMs: number, markoutTicks: number) {
  const mid0 = px[100];
  let cash = CAPITAL / 2, base = (CAPITAL / 2) / mid0;
  const baseMid = base;
  let bidPx = 0, askPx = 0, bidAt = -1e18, askAt = -1e18, lastMid = 0;
  let bidFills = 0, askFills = 0;
  let bidMarkout = 0, askMarkout = 0;
  const half = 1 / BPS;

  for (let i = 101; i < px.length; i++) {
    const mid = px[i], t = ts[i];

    if (bidAt > 0 && t >= bidAt + latMs && mid < bidPx) {
      if (cash >= 5) {
        base += 20 / bidPx; cash -= 20; bidFills++;
        const j = Math.min(i + markoutTicks, px.length - 1);
        bidMarkout += (px[j] - bidPx) / bidPx * BPS;   // +ve = price rose after we bought
      }
      bidAt = -1e18;
    }
    if (askAt > 0 && t >= askAt + latMs && mid > askPx) {
      const q = Math.min(20, base * askPx) / askPx;
      if (q * askPx >= 5) {
        base -= q; cash += q * askPx; askFills++;
        const j = Math.min(i + markoutTicks, px.length - 1);
        askMarkout += (askPx - px[j]) / askPx * BPS;   // +ve = price fell after we sold
      }
      askAt = -1e18;
    }

    const drift = lastMid > 0 ? Math.abs(mid - lastMid) / lastMid * BPS : 1e9;
    if (bidAt < 0 || askAt < 0 || drift > 3) {
      bidPx = mid * (1 - half); askPx = mid * (1 + half);
      bidAt = t; askAt = t; lastMid = mid;
    }
  }
  const finalEq = cash + base * px[px.length - 1];
  return { bidFills, askFills, finalEq,
    retPct: (finalEq / CAPITAL - 1) * 100,
    bidMarkoutBps: bidFills ? bidMarkout / bidFills : 0,
    askMarkoutBps: askFills ? askMarkout / askFills : 0 };
}

async function load(sym: string, day: string) {
  const px: number[] = [], ts: number[] = [], spr: number[] = [];
  const a = new MicrostructureAlphaEngine({ holdingHorizonTicks: 20 });
  await streamAggTrades(`data/ticks/${sym}-aggTrades-${day}.zip`, t => {
    a.onTrade(t.price, t.qty, t.isBuyerMaker, t.tsMs);
    px.push(t.price); ts.push(t.tsMs); spr.push(Math.max(a.snapshot().rollSpreadBps, 0));
  }, { maxTrades: 3e6 });
  return { px, ts, spr };
}

async function main() {
  console.log("Markout > 0 means the maker has a real edge; < 0 means it is being picked off.\n");
  for (const sym of ["SOLUSDC", "ETHUSDC", "BTCUSDC"]) {
    const d = await load(sym, "2026-12-01");
    console.log(`${sym}  (1 day, ${d.px.length.toLocaleString()} ticks)`);
    console.log("  latency  bidFills askFills  bidMarkout  askMarkout   final$    ret%");
    for (const lat of [0, 10, 50, 200, 1000]) {
      const r = simulate(d.px, d.ts, d.spr, lat, 50);
      console.log(`  ${String(lat).padStart(5)}ms ${String(r.bidFills).padStart(9)} ${String(r.askFills).padStart(8)} ${r.bidMarkoutBps.toFixed(3).padStart(11)} ${r.askMarkoutBps.toFixed(3).padStart(11)} ${r.finalEq.toFixed(2).padStart(8)} ${((r.retPct>=0?"+":"")+r.retPct.toFixed(2)).padStart(7)}`);
    }
    console.log();
  }
}
main().catch(e => { console.error(e); process.exit(1); });
