/**
 * Honest expected-value grid.
 *
 * For each (predictor, horizon, fee tier) this computes the ACTUAL net PnL you
 * would have earned by taking every non-overlapping signal — no compounding,
 * no equity curve, just: sum(sign(pred) * forwardReturn - roundTripCost).
 *
 * This is the number that decides whether a strategy is real. If it is negative
 * everywhere at retail fees, that is the answer, and no amount of execution
 * engineering changes it.
 */
import { streamAggTrades } from "../../api/lib/hft/tickBacktester";
import { MicrostructureAlphaEngine, FEE_TIERS } from "../../api/lib/analytics/microstructureAlpha";

const HORIZONS = [5, 10, 20, 40, 60, 120, 300];

async function main() {
  const file = "data/ticks/BTCUSDT-aggTrades-2026-11-28.zip";
  const prices: number[] = [];
  const f = { alpha: 0 as number, ofi: 0 as number };
  const featAlpha: number[] = [];
  const featOfi: number[] = [];
  const alpha = new MicrostructureAlphaEngine();

  await streamAggTrades(
    file,
    (t) => {
      alpha.onTrade(t.price, t.qty, t.isBuyerMaker, t.tsMs);
      prices.push(t.price);
      const s = alpha.snapshot();
      featAlpha.push(s.alpha);
      featOfi.push(s.ofi);
    },
    { maxTrades: 1_500_000 }
  );

  console.log(`ticks=${prices.length.toLocaleString()}\n`);

  const signals: Array<{ name: string; get: (i: number) => number }> = [
    { name: "momentum60", get: (i) => (i >= 60 ? prices[i] - prices[i - 60] : 0) },
    { name: "momentum20", get: (i) => (i >= 20 ? prices[i] - prices[i - 20] : 0) },
    { name: "ofi-alpha", get: (i) => featAlpha[i] },
    { name: "ofi-raw", get: (i) => featOfi[i] },
  ];

  const tiers = ["VIP0_RETAIL", "VIP4", "VIP7", "VIP9_MM", "INSTITUTIONAL_REBATE"];

  for (const sig of signals) {
    console.log(`\n=== ${sig.name} ===`);
    console.log("horizon  trades    gross(bps)  perTrade | " + tiers.map((t) => FEE_TIERS[t].name.slice(0, 10).padEnd(11)).join(" "));
    console.log("-".repeat(110));

    for (const h of HORIZONS) {
      // Collect non-overlapping directional trades.
      const grossPerTrade: number[] = [];
      for (let i = 60; i + h < prices.length; i += h) {
        const sgn = Math.sign(sig.get(i));
        if (sgn === 0) continue;
        const fwd = ((prices[i + h] - prices[i]) / prices[i]) * 1e4;
        grossPerTrade.push(sgn * fwd);
      }
      if (grossPerTrade.length < 20) continue;

      const grossTotal = grossPerTrade.reduce((a, b) => a + b, 0);
      const perTrade = grossTotal / grossPerTrade.length;

      const cols = tiers.map((t) => {
        // Round trip: entry + exit at the tier's cost on the relevant side.
        const rt = FEE_TIERS[t].makerBps * 2;
        const net = perTrade - rt;
        return `${net >= 0 ? "+" : ""}${net.toFixed(2)}(${(net * grossPerTrade.length).toFixed(0)})`.padEnd(11);
      });

      console.log(
        `${String(h).padStart(7)} ${String(grossPerTrade.length).padStart(7)} ${grossTotal.toFixed(1).padStart(11)} ${perTrade.toFixed(3).padStart(9)} | ${cols.join(" ")}`
      );
    }
  }

  console.log(`\n\nLEGEND: perTrade = mean gross bps per trade. Columns show NET bps/trade (and total bps if > 25 trades).`);
  console.log(`Round-trip cost: VIP0=20bps  VIP4=8bps  VIP7=4bps  VIP9=3.2bps  Institutional=-2bps (rebate)`);
}

main().catch((e) => { console.error(e); process.exit(1); });
