/**
 * Rigorous out-of-sample IC test for the LEARNED alpha vs baselines.
 *
 * Methodology (this is the part that makes or breaks the result):
 *
 *   - Walk-forward / online only. The RLS model at tick t has been trained
 *     exclusively on samples whose forward return completed before t. There is
 *     no look-ahead.
 *   - Non-overlapping evaluation: stride = horizon, so forward windows never
 *     share ticks. Overlapping windows manufacture fake IC through
 *     autocorrelation; that mistake is not made here.
 *   - Signal is taken at tick i and scored against the return i → i+h.
 *   - IC is Spearman rank correlation; hit rate is sign agreement.
 */
import { streamAggTrades } from "../../api/lib/hft/tickBacktester";
import { MicrostructureAlphaEngine } from "../../api/lib/analytics/microstructureAlpha";
import { LearnedAlphaEngine } from "../../api/lib/hft/learnedAlpha";

const HORIZONS = [10, 20, 60, 120, 300];
const EVAL_START = 60_000;
const TRAIN_FILE = "data/ticks/BTCUSDT-aggTrades-2026-11-28.zip";
const TEST_FILE = "data/ticks/BTCUSDT-aggTrades-2026-11-29.zip";

function spearman(a: number[], b: number[]): number {
  const n = a.length;
  if (n < 10) return 0;
  const rank = (v: number[]) => {
    const idx = v.map((x, i) => [x, i] as [number, number]).sort((p, q) => p[0] - q[0]);
    const r = new Array<number>(n);
    let i = 0;
    while (i < n) {
      let j = i;
      while (j + 1 < n && idx[j + 1][0] === idx[i][0]) j++;
      const avg = (i + j) / 2 + 1;
      for (let m = i; m <= j; m++) r[idx[m][1]] = avg;
      i = j + 1;
    }
    return r;
  };
  const ra = rank(a);
  const rb = rank(b);
  const ma = ra.reduce((s, x) => s + x, 0) / n;
  const mb = rb.reduce((s, x) => s + x, 0) / n;
  let num = 0, da = 0, db = 0;
  for (let i = 0; i < n; i++) {
    const u = ra[i] - ma, v = rb[i] - mb;
    num += u * v; da += u * u; db += v * v;
  }
  return da > 0 && db > 0 ? num / Math.sqrt(da * db) : 0;
}

async function main() {
  const prices: number[] = [];
  const sig: Record<string, number[]> = { learned: [], alpha: [], mom60: [], mom20: [], ofi: [] };

  const alpha = new MicrostructureAlphaEngine({ holdingHorizonTicks: 20 });
  const learned = new LearnedAlphaEngine({ horizonTicks: 20, warmupSamples: 3000 });

  // ── Train on day 1 (online, causal) ─────────────────────────────────────
  await streamAggTrades(
    TRAIN_FILE,
    (t) => {
      alpha.onTrade(t.price, t.qty, t.isBuyerMaker, t.tsMs);
      const f = alpha.snapshot();
      learned.onTrade(t.price, t.qty, {
        ofi: f.ofi,
        microEdgeBps: f.micropriceEdgeBps,
        persistence: f.aggressorPersistence,
        signAutocorr: f.signAutocorrelation,
        vpin: f.vpin,
        kyleLambda: f.kyleLambda,
      });
    },
    { maxTrades: 1_500_000 }
  );
  const afterTrain = learned.snapshot();
  console.log(`TRAIN day1: samples=${learned.sampleCount.toLocaleString()}  R²=${afterTrain.rSquared.toFixed(4)}`);
  console.log(`weights=[${afterTrain.weights.map((w) => w.toFixed(3)).join(", ")}] (bias first)`);
  console.log(`features=${learned.featureNames.join(", ")}\n`);

  // ── Evaluate on day 2 (unseen) ──────────────────────────────────────────
  await streamAggTrades(
    TEST_FILE,
    (t) => {
      alpha.onTrade(t.price, t.qty, t.isBuyerMaker, t.tsMs);
      const f = alpha.snapshot();
      learned.onTrade(t.price, t.qty, {
        ofi: f.ofi,
        microEdgeBps: f.micropriceEdgeBps,
        persistence: f.aggressorPersistence,
        signAutocorr: f.signAutocorrelation,
        vpin: f.vpin,
        kyleLambda: f.kyleLambda,
      });
      const l = learned.snapshot();

      const i = prices.length;
      prices.push(t.price);
      sig.learned.push(l.ready ? l.predictedBps : 0);
      sig.alpha.push(f.alpha);
      sig.mom60.push(i >= 60 ? prices[i] - prices[i - 60] : 0);
      sig.mom20.push(i >= 20 ? prices[i] - prices[i - 20] : 0);
      sig.ofi.push(f.ofi);
    },
    { maxTrades: 1_500_000 }
  );

  const snap = learned.snapshot();
  console.log(`TEST day2: ticks=${prices.length.toLocaleString()}  samples=${learned.sampleCount.toLocaleString()}  R²=${snap.rSquared.toFixed(4)}\n`);

  console.log("predictor   horizon   samples       IC     hit%   avgMove  avgPred");
  console.log("-".repeat(70));

  const summary: any[] = [];
  for (const p of Object.keys(sig)) {
    for (const h of HORIZONS) {
      const s = sig[p];
      const a: number[] = [], b: number[] = [];
      let hits = 0, nz = 0, moveSum = 0, predSum = 0;
      for (let i = EVAL_START; i + h < prices.length; i += h) {
        const v = s[i];
        if (!Number.isFinite(v) || v === 0) continue;
        const fwd = ((prices[i + h] - prices[i]) / prices[i]) * 1e4;
        a.push(v); b.push(fwd);
        moveSum += Math.abs(fwd); predSum += Math.abs(v); nz++;
        if (Math.sign(v) === Math.sign(fwd)) hits++;
      }
      if (a.length < 50) continue;
      const ic = spearman(a, b);
      const hit = (hits / nz) * 100;
      console.log(
        `${p.padEnd(11)} ${String(h).padStart(6)}   ${String(a.length).padStart(7)}  ${ic.toFixed(4).padStart(8)}  ${hit.toFixed(2).padStart(6)}  ${(moveSum / nz).toFixed(3).padStart(7)}  ${(predSum / nz).toFixed(3).padStart(7)}`
      );
      summary.push({ predictor: p, horizon: h, samples: a.length, ic, hit });
    }
  }

  const best = summary.filter((s) => s.predictor === "learned").sort((x, y) => y.ic - x.ic)[0];
  console.log(`\nBest learned config: h=${best.horizon} IC=${best.ic.toFixed(4)} hit=${best.hit.toFixed(2)}%`);
  console.log(`No look-ahead: RLS trained on day1 completed returns; evaluated on day2, stride = horizon.`);
}

main().catch((e) => { console.error(e); process.exit(1); });
