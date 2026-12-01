/**
 * Rigorous predictive-power test.
 *
 * Critical detail: forward-return windows MUST NOT overlap, or autocorrelation
 * manufactures fake IC. With stride s and horizon h, consecutive samples share
 * (h - s) ticks of shared price path. For h=60, stride=20, that is 40 shared
 * ticks — enough to triple the apparent IC.
 *
 * Here the stride is set to max(horizon, minimum) per horizon so every
 * observation is independent. This is the only honest way to read IC.
 */
import { streamAggTrades } from "../../api/lib/hft/tickBacktester";
import { MicrostructureAlphaEngine } from "../../api/lib/analytics/microstructureAlpha";

const HORIZONS = [1, 5, 20, 60, 120, 300, 900];

function pearson(x: number[], y: number[]): number {
  const n = x.length;
  if (n < 30) return 0;
  const mx = x.reduce((a, b) => a + b, 0) / n;
  const my = y.reduce((a, b) => a + b, 0) / n;
  let cov = 0, vx = 0, vy = 0;
  for (let k = 0; k < n; k++) {
    const dx = x[k] - mx, dy = y[k] - my;
    cov += dx * dy; vx += dx * dx; vy += dy * dy;
  }
  return vx > 0 && vy > 0 ? cov / Math.sqrt(vx * vy) : 0;
}

async function main() {
  const file = "data/ticks/BTCUSDT-aggTrades-2026-11-28.zip";

  // First pass: collect the full price path plus per-tick alpha features.
  const prices: number[] = [];
  const feat: Array<{ alpha: number; ofi: number; persistence: number; vpin: number }> = [];
  const alpha = new MicrostructureAlphaEngine();

  await streamAggTrades(
    file,
    (t) => {
      alpha.onTrade(t.price, t.qty, t.isBuyerMaker, t.tsMs);
      prices.push(t.price);
      const f = alpha.snapshot();
      feat.push({ alpha: f.alpha, ofi: f.ofi, persistence: f.aggressorPersistence, vpin: f.vpin });
    },
    { maxTrades: 1_500_000 }
  );

  console.log(`ticks=${prices.length.toLocaleString()}\n`);
  console.log("NON-OVERLAPPING samples (stride = horizon)\n");
  console.log("predictor        horizon    n      IC      hitRate   avgMove(bps)");
  console.log("-".repeat(72));

  const preds: Array<{ name: string; get: (i: number) => number }> = [
    { name: "alpha", get: (i) => feat[i].alpha },
    { name: "ofi", get: (i) => feat[i].ofi },
    { name: "persistence", get: (i) => feat[i].persistence },
    { name: "mom60(ret)", get: (i) => (i >= 60 ? prices[i] - prices[i - 60] : 0) },
  ];

  for (const p of preds) {
    for (const h of HORIZONS) {
      const stride = Math.max(h, 1);
      const xs: number[] = [], ys: number[] = [];
      for (let i = 60; i + h < prices.length; i += stride) {
        const fwd = ((prices[i + h] - prices[i]) / prices[i]) * 1e4;
        const v = p.get(i);
        if (!Number.isFinite(v) || !Number.isFinite(fwd) || v === 0) continue;
        xs.push(v); ys.push(fwd);
      }
      if (xs.length < 30) {
        console.log(`${p.name.padEnd(16)} ${String(h).padStart(7)} ${String(xs.length).padStart(6)}   (too few)`);
        continue;
      }
      const ic = pearson(xs, ys);
      const absY = ys.map(Math.abs);
      const avgMove = absY.reduce((a, b) => a + b, 0) / absY.length;
      let hits = 0;
      for (let k = 0; k < xs.length; k++) if (Math.sign(xs[k]) === Math.sign(ys[k])) hits++;
      const hit = (hits / xs.length) * 100;
      console.log(
        `${p.name.padEnd(16)} ${String(h).padStart(7)} ${String(xs.length).padStart(6)} ${ic.toFixed(4).padStart(8)} ${hit.toFixed(2).padStart(9)}% ${avgMove.toFixed(3).padStart(13)}`
      );
    }
    console.log("");
  }

  console.log("INTERPRETATION");
  console.log("-".repeat(72));
  console.log("avgMove = mean |forward return|. A trade can only be profitable when");
  console.log("avgMove > round-trip cost. Binance round-trip costs:");
  console.log("  VIP0 retail taker : 20 bps");
  console.log("  VIP9 maker       :  3.2 bps");
  console.log("  Institutional    : -2 bps (rebate, you are paid to provide liquidity)");
}

main().catch((e) => { console.error(e); process.exit(1); });
