import { runTickBacktest } from "../../api/lib/hft/tickBacktester";
import { FEE_TIERS } from "../../api/lib/analytics/microstructureAlpha";
import { readdirSync } from "node:fs";

const dir = "data/ticks";

async function main() {
  const files = readdirSync(dir).filter((f) => f.endsWith(".zip")).sort();
  const file = `${dir}/${files[0]}`;
  console.log(`Fee-tier sensitivity: ${file}\n`);
  console.log("mode      tier                    maker  taker | trades  ret%      win%   PF    DD%   fees$");
  console.log("-".repeat(100));

  for (const mode of ["maker", "adaptive"] as const) {
    for (const key of ["VIP0_RETAIL", "VIP4", "VIP7", "VIP9_MM", "INSTITUTIONAL_REBATE"]) {
      const tier = FEE_TIERS[key];
      const r = await runTickBacktest({
        file,
        config: {
          mode,
          makerFeeBps: tier.makerBps,
          takerFeeBps: tier.takerBps,
          initialEquity: 100_000,
          maxNotionalFraction: 0.4,
          holdingHorizonTicks: 120,
        },
        maxTrades: 400_000,
      });
      const s = r.stats;
      console.log(
        `${mode.padEnd(9)} ${tier.name.padEnd(23)} ${String(tier.makerBps).padStart(5)} ${String(tier.takerBps).padStart(5)} | ` +
          `${String(s.trades).padStart(6)}  ${s.netReturnPct.toFixed(3).padStart(8)}  ${s.winRate.toFixed(1).padStart(5)}  ${String(s.profitFactor).padStart(5)} ${s.maxDrawdownPct.toFixed(2).padStart(5)}  ${s.totalFees.toFixed(0).padStart(7)}`
      );
    }
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
