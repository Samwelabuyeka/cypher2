/**
 * EXPERIMENT A (fixed): run-exhaustion entry filter + requote-policy isolation.
 *
 * Two bugs in the first version:
 *   1. `sellRun === 0 && !isSellAggressor` were the same test, so "armed" just
 *      meant "last print was a buy" — momentum chasing, not exhaustion. Every
 *      parameter collapsed to identical output. That is the tell.
 *   2. It conflated two variables: requote policy and the entry filter.
 *
 * This version isolates both:
 *   - requote policy:  fresh (reprice every tick) vs drift (reprice on 3bps move)
 *   - entry filter:    always post vs post only after a completed sell sweep
 *                      (sellRun >= N) plus a quiet gap (>= pauseMs)
 *
 * Markout is the truth metric: positive means the fill was on the right side.
 */
import { streamAggTrades } from "../../api/lib/hft/tickBacktester";

const BPS = 10_000;
const MO_TICKS = 50;
const HALF = 1 / BPS;

interface Cfg { requote: "fresh" | "drift"; runMin: number; pauseMs: number; latMs: number; }

function simulate(px: number[], ts: number[], bm: boolean[], c: Cfg) {
  let bidPx = 0, bidAt = -1e18, lastRepost = -1e18, lastMid = 0;
  let fills = 0, mo = 0;
  let sellRun = 0, lastSellAt = -1e18, lastBuyAt = -1e18;

  for (let i = 1; i < px.length; i++) {
    const mid = px[i], t = ts[i];
    const isSell = bm[i];

    if (isSell) { sellRun++; lastSellAt = t; }
    else { if (sellRun > 0) lastBuyAt = t; sellRun = 0; }

    // ── fill against the resting bid ──────────────────────────────────────
    if (bidAt > 0 && t >= bidAt + c.latMs && mid < bidPx) {
      fills++;
      const j = Math.min(i + MO_TICKS, px.length - 1);
      mo += ((px[j] - bidPx) / bidPx) * BPS;
      bidAt = -1e18;
      sellRun = 0;
    }

    // ── should a bid be resting right now? ────────────────────────────────
    let allow: boolean;
    if (c.runMin === 0) {
      allow = true;                                  // no filter (control)
    } else {
      // A real sell sweep must have happened, it must be OVER (a buy print
      // followed it), and the tape must have been quiet for pauseMs since.
      const swept = lastSellAt > -1e18 && lastBuyAt > lastSellAt;
      const quiet = t - lastSellAt >= c.pauseMs;
      const buyAfter = lastBuyAt > -1e18 && t - lastBuyAt >= c.pauseMs;
      allow = swept && quiet && buyAfter && sellRun < c.runMin;
    }

    if (bidAt < 0) {
      if (!allow) continue;
      const drift = lastMid > 0 ? Math.abs(mid - lastMid) / lastMid * BPS : 1e9;
      const fresh = c.requote === "fresh" || drift > 3 || bidPx === 0;
      if (fresh) { bidPx = mid * (1 - HALF); bidAt = t; lastRepost = t; lastMid = mid; }
    } else if (c.requote === "drift") {
      const drift = Math.abs(mid - lastMid) / lastMid * BPS;
      if (drift > 3) { bidPx = mid * (1 - HALF); bidAt = lastRepost = t; lastMid = mid; }
    } else {
      // fresh: reprice every tick
      bidPx = mid * (1 - HALF); bidAt = t; lastRepost = t; lastMid = mid;
    }
  }
  return { fills, markout: fills ? mo / fills : 0 };
}

async function load(sym: string, day: string) {
  const px: number[] = [], ts: number[] = [], bm: boolean[] = [];
  await streamAggTrades(`data/ticks/${sym}-aggTrades-${day}.zip`, t => {
    px.push(t.price); ts.push(t.tsMs); bm.push(t.isBuyerMaker);
  }, { maxTrades: 3e6 });
  return { px, ts, bm };
}

async function main() {
  console.log("Markout per buy fill (bps) — positive = real edge, negative = picked off\n");
  for (const sym of ["SOLUSDC", "ETHUSDC", "BTCUSDC"]) {
    const d = await load(sym, "2026-12-01");
    console.log(`${sym} (${d.px.length.toLocaleString()} ticks)`);
    console.log("  requote  filter                      fills   markout");
    for (const rq of ["fresh", "drift"] as const) {
      for (const [rm, pause, label] of [[0, 0, "none (control)"], [2, 300, "sweep>=2 + 300ms quiet"], [3, 500, "sweep>=3 + 500ms quiet"], [3, 1500, "sweep>=3 + 1500ms quiet"]] as [number, number, string][]) {
        const r = simulate(d.px, d.ts, d.bm, { requote: rq, runMin: rm, pauseMs: pause, latMs: 50 });
        console.log(`  ${rq.padEnd(8)} ${label.padEnd(28)} ${String(r.fills).padStart(5)}  ${r.markout.toFixed(3).padStart(8)}`);
      }
    }
    console.log();
  }
}
main().catch(e => { console.error(e); process.exit(1); });
