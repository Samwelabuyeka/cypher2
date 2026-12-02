/**
 * Decisive test: can the learned alpha flip adverse selection in our favour?
 *
 * Symmetric quoting lost because markout is negative — we get filled right as
 * the price continues against us. But if the alpha genuinely predicts direction
 * (measured IC 0.44 out-of-sample), then being filled on a dip when we expect a
 * rally is ADVANTAGEOUS, not adverse.
 *
 * This compares, on the same tape:
 *   A. symmetric quotes (no alpha)          — baseline, expect negative
 *   B. alpha-gated quotes (only the side the alpha predicts)
 *   C. alpha-gated + magnitude threshold    — only strong signals
 *
 * Reports conditional markout split by signal direction, which is the honest
 * diagnostic: if markout flips positive when alpha is confident, the signal is
 * real and exploitable at 0% fees.
 */
import { streamAggTrades } from "../../api/lib/hft/tickBacktester";
import { MicrostructureAlphaEngine } from "../../api/lib/analytics/microstructureAlpha";
import { LearnedAlphaEngine } from "../../api/lib/hft/learnedAlpha";

const BPS = 10_000, CAPITAL = 100;

async function buildSignals(sym: string, trainDays: string[], testDay: string) {
  const mk = () => {
    const a = new MicrostructureAlphaEngine({ holdingHorizonTicks: 10 });
    const l = new LearnedAlphaEngine({ horizonTicks: 10, warmupSamples: 1500 });
    return (p: number, q: number, bm: boolean, t: number) => {
      a.onTrade(p, q, bm, t);
      const f = a.snapshot();
      l.onTrade(p, q, { ofi: f.ofi, microEdgeBps: f.micropriceEdgeBps, persistence: f.aggressorPersistence,
        signAutocorr: f.signAutocorrelation, vpin: f.vpin, kyleLambda: f.kyleLambda });
      return { f, l: l.snapshot() };
    };
  };
  let feed = mk();
  for (const d of trainDays) {
    await streamAggTrades(`data/ticks/${sym}-aggTrades-${d}.zip`, t => { feed(t.price, t.qty, t.isBuyerMaker, t.tsMs); }, { maxTrades: 3e6 });
  }
  const px: number[] = [], ts: number[] = [], pred: number[] = [], spr: number[] = [];
  await streamAggTrades(`data/ticks/${sym}-aggTrades-${testDay}.zip`, t => {
    const { f, l } = feed(t.price, t.qty, t.isBuyerMaker, t.tsMs);
    px.push(t.price); ts.push(t.tsMs); pred.push(l.ready ? l.prediction : 0); spr.push(Math.max(f.rollSpreadBps, 0));
  }, { maxTrades: 3e6 });
  return { px, ts, pred, spr };
}

function simulate(px: number[], ts: number[], pred: number[], spr: number[], mode: "sym" | "alpha", thresh: number) {
  const mid0 = px[100];
  let cash = CAPITAL / 2, base = (CAPITAL / 2) / mid0;
  let bidPx = 0, askPx = 0, bidAt = -1e18, askAt = -1e18, lastMid = 0;
  let bidFills = 0, askFills = 0;
  let bidMO = 0, askMO = 0;

  for (let i = 101; i < px.length; i++) {
    const mid = px[i], t = ts[i];
    const half = Math.max(spr[i] / 2, 1) / BPS;
    const s = pred[i];
    const allowBid = mode === "sym" || s > thresh;
    const allowAsk = mode === "sym" || s < -thresh;

    if (allowBid && bidAt > 0 && t >= bidAt + 50 && mid < bidPx && cash >= 5) {
      base += 20 / bidPx; cash -= 20; bidFills++;
      const j = Math.min(i + 50, px.length - 1);
      bidMO += (px[j] - bidPx) / bidPx * BPS;
      bidAt = -1e18;
    }
    if (allowAsk && askAt > 0 && t >= askAt + 50 && mid > askPx) {
      const q = Math.min(20, base * askPx) / askPx;
      if (q * askPx >= 5) {
        base -= q; cash += q * askPx; askFills++;
        const j = Math.min(i + 50, px.length - 1);
        askMO += (askPx - px[j]) / askPx * BPS;
        askAt = -1e18;
      }
    }

    const drift = lastMid > 0 ? Math.abs(mid - lastMid) / lastMid * BPS : 1e9;
    if (bidAt < 0 || askAt < 0 || drift > 3) {
      bidPx = mid * (1 - half); askPx = mid * (1 + half);
      bidAt = t; askAt = t; lastMid = mid;
    }
  }
  const finalEq = cash + base * px[px.length - 1];
  return { bidFills, askFills, finalEq, retPct: (finalEq / CAPITAL - 1) * 100,
    bidMO: bidFills ? bidMO / bidFills : 0, askMO: askFills ? askMO / askFills : 0 };
}

async function main() {
  for (const sym of ["SOLUSDC", "ETHUSDC", "BTCUSDC"]) {
    const d = await buildSignals(sym, ["2026-11-30"], "2026-12-01");
    console.log(`\n${sym} — test day 12-01, trained on 11-30 (${d.px.length.toLocaleString()} ticks)`);
    console.log("  mode                     bidFills askFills  bidMarkout askMarkout  final$    ret%");
    const a = simulate(d.px, d.ts, d.pred, d.spr, "sym", 0);
    console.log(`  A symmetric              ${String(a.bidFills).padStart(8)} ${String(a.askFills).padStart(8)}  ${a.bidMO.toFixed(3).padStart(10)} ${a.askMO.toFixed(3).padStart(10)}  ${a.finalEq.toFixed(2).padStart(7)} ${((a.retPct>=0?"+":"")+a.retPct.toFixed(2)).padStart(7)}`);
    for (const th of [0, 0.1, 0.3, 0.6]) {
      const r = simulate(d.px, d.ts, d.pred, d.spr, "alpha", th);
      console.log(`  B alpha-gated |pred|>${th.toFixed(1)} ${String(r.bidFills).padStart(5)} ${String(r.askFills).padStart(8)}  ${r.bidMO.toFixed(3).padStart(10)} ${r.askMO.toFixed(3).padStart(10)}  ${r.finalEq.toFixed(2).padStart(7)} ${((r.retPct>=0?"+":"")+r.retPct.toFixed(2)).padStart(7)}`);
    }
  }
}
main().catch(e => { console.error(e); process.exit(1); });
