import { streamAggTrades } from "../../api/lib/hft/tickBacktester";
import { MicrostructureAlphaEngine } from "../../api/lib/analytics/microstructureAlpha";

async function main() {
  const file = "data/ticks/BTCUSDT-aggTrades-2026-11-28.zip";
  const alpha = new MicrostructureAlphaEngine();

  const edges: number[] = [];
  const vols: number[] = [];
  const alphas: number[] = [];
  let n = 0;

  await streamAggTrades(
    file,
    (t) => {
      alpha.onTrade(t.price, t.qty, t.isBuyerMaker, t.tsMs);
      n++;
      if (n % 50 === 0) {
        const f = alpha.snapshot();
        edges.push(f.edgeBps);
        vols.push(f.realizedVolBps);
        alphas.push(f.alpha);
      }
    },
    { maxTrades: 300_000 }
  );

  const pct = (arr: number[], p: number) => {
    const s = [...arr].sort((a, b) => a - b);
    return s[Math.floor(s.length * p)] ?? 0;
  };
  const mean = (arr: number[]) => arr.reduce((a, b) => a + b, 0) / Math.max(arr.length, 1);

  const absEdge = edges.map(Math.abs);
  console.log(`samples=${edges.length}`);
  console.log(`\n--- realized vol per tick (bps) ---`);
  console.log(`  mean=${mean(vols).toFixed(3)} p50=${pct(vols, 0.5).toFixed(3)} p95=${pct(vols, 0.95).toFixed(3)} p99=${pct(vols, 0.99).toFixed(3)} max=${Math.max(...vols).toFixed(3)}`);

  console.log(`\n--- |edgeBps| ---`);
  console.log(`  mean=${mean(absEdge).toFixed(3)} p50=${pct(absEdge, 0.5).toFixed(3)} p90=${pct(absEdge, 0.9).toFixed(3)} p99=${pct(absEdge, 0.99).toFixed(3)} max=${Math.max(...absEdge).toFixed(3)}`);

  console.log(`\n--- |alpha| ---`);
  const absA = alphas.map(Math.abs);
  console.log(`  mean=${mean(absA).toFixed(3)} p50=${pct(absA, 0.5).toFixed(3)} p90=${pct(absA, 0.9).toFixed(3)} p99=${pct(absA, 0.99).toFixed(3)}`);

  console.log(`\n--- edge distribution vs fee hurdles ---`);
  for (const fee of [1, 2, 4, 7.5, 10]) {
    const pass = absEdge.filter((e) => e > fee).length / absEdge.length;
    console.log(`  edge > ${String(fee).padStart(4)}bps : ${(pass * 100).toFixed(2)}% of ticks`);
  }

  const fs = alpha.snapshot();
  console.log(`\n--- final features ---`);
  console.log(`  ticks=${fs.ticks} lastPrice=${fs.lastPrice} vpin=${fs.vpin.toFixed(3)} ofi=${fs.ofi.toFixed(3)} kyleLambda=${fs.kyleLambda.toFixed(4)} tickRate=${fs.tickRate.toFixed(0)}/s regime=${fs.regime}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
