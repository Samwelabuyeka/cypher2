/**
 * Predictive power test (Information Coefficient).
 *
 * Records the alpha features at each sample point, then measures the FORWARD
 * return over several horizons. If the signal cannot rank forward returns
 * better than chance, no fee tier or execution tweak will save it — so we
 * measure this before tuning anything.
 */
import { streamAggTrades } from "../../api/lib/hft/tickBacktester";
import { MicrostructureAlphaEngine } from "../../api/lib/analytics/microstructureAlpha";

interface Sample {
  i: number;
  price: number;
  alpha: number;
  ofi: number;
  vpin: number;
  persistence: number;
  vol: number;
  roll: number;
  regime: string;
}

const HORIZONS = [1, 5, 20, 60, 120, 300];
const SAMPLE_EVERY = 20;

async function main() {
  const files = ["data/ticks/BTCUSDT-aggTrades-2026-11-28.zip"];
  const alpha = new MicrostructureAlphaEngine();

  const samples: Sample[] = [];
  const prices: number[] = [];
  let i = 0;

  for (const file of files) {
    await streamAggTrades(
      file,
      (t) => {
        alpha.onTrade(t.price, t.qty, t.isBuyerMaker, t.tsMs);
        prices.push(t.price);
        i++;
        if (i % SAMPLE_EVERY === 0) {
          const f = alpha.snapshot();
          samples.push({
            i: prices.length - 1,
            price: t.price,
            alpha: f.alpha,
            ofi: f.ofi,
            vpin: f.vpin,
            persistence: f.aggressorPersistence,
            vol: f.realizedVolBps,
            roll: f.rollSpreadBps,
            regime: f.regime,
          });
        }
      },
      { maxTrades: 900_000 }
    );
  }

  console.log(`samples=${samples.length.toLocaleString()}  ticks=${prices.length.toLocaleString()}\n`);

  const pearson = (x: number[], y: number[]): number => {
    const n = x.length;
    if (n < 10) return 0;
    const mx = x.reduce((a, b) => a + b, 0) / n;
    const my = y.reduce((a, b) => a + b, 0) / n;
    let cov = 0, vx = 0, vy = 0;
    for (let k = 0; k < n; k++) {
      const dx = x[k] - mx, dy = y[k] - my;
      cov += dx * dy; vx += dx * dx; vy += dy * dy;
    }
    return vx > 0 && vy > 0 ? cov / Math.sqrt(vx * vy) : 0;
  };

  console.log("predictor         horizon   IC      hitRate   avgFwd(bps)   n");
  console.log("-".repeat(70));

  const predictors: Array<{ name: string; get: (s: Sample) => number }> = [
    { name: "alpha", get: (s) => s.alpha },
    { name: "ofi", get: (s) => s.ofi },
    { name: "persistence", get: (s) => s.persistence },
    { name: "-vpin(contrarian)", get: (s) => -s.vpin },
  ];

  for (const pred of predictors) {
    for (const h of HORIZONS) {
      const xs: number[] = [];
      const ys: number[] = [];
      for (const s of samples) {
        const j = s.i + h;
        if (j >= prices.length) continue;
        const fwdBps = ((prices[j] - s.price) / s.price) * 10_000;
        const v = pred.get(s);
        if (!Number.isFinite(v) || !Number.isFinite(fwdBps)) continue;
        xs.push(v);
        ys.push(fwdBps);
      }
      const ic = pearson(xs, ys);

      // Directional hit rate: sign(predictor) == sign(forward return)
      let hits = 0, tot = 0;
      for (let k = 0; k < xs.length; k++) {
        if (xs[k] === 0 || ys[k] === 0) continue;
        tot++;
        if (Math.sign(xs[k]) === Math.sign(ys[k])) hits++;
      }
      const hit = tot > 0 ? (hits / tot) * 100 : 0;
      const avgFwd = ys.length ? ys.reduce((a, b) => a + b, 0) / ys.length : 0;

      console.log(
        `${pred.name.padEnd(17)} ${String(h).padStart(7)} ${ic.toFixed(4).padStart(8)} ${hit.toFixed(2).padStart(9)}% ${avgFwd.toFixed(3).padStart(11)} ${String(xs.length).padStart(7)}`
      );
    }
  }

  // Also: what does raw tick momentum predict? (sanity baseline)
  console.log(`\n--- baseline: past 60-tick return -> next 60-tick return ---`);
  const xs: number[] = [], ys: number[] = [];
  for (const s of samples) {
    const back = s.i - 60, fwd = s.i + 60;
    if (back < 0 || fwd >= prices.length) continue;
    xs.push(((prices[s.i] - prices[back]) / prices[back]) * 10_000);
    ys.push(((prices[fwd] - prices[s.i]) / prices[s.i]) * 10_000);
  }
  console.log(`  IC=${pearson(xs, ys).toFixed(4)}  n=${xs.length}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
