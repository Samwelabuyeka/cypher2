import { runTickBacktest } from "../../api/lib/hft/tickBacktester";
import { existsSync, readdirSync } from "node:fs";

const dir = "data/ticks";

async function main() {
  const files = readdirSync(dir).filter((f) => f.endsWith(".zip")).sort();
  if (files.length === 0) throw new Error("no tick files");

  const file = `${dir}/${files[0]}`;
  console.log(`Smoke test: ${file}\n`);

  for (const mode of ["taker", "maker", "adaptive"] as const) {
    const r = await runTickBacktest({
      file,
      config: { mode },
      maxTrades: 300_000,
    });
    const s = r.stats;
    console.log(
      `[${mode.padEnd(8)}] ticks=${r.ticksReplayed.toLocaleString().padStart(9)} ` +
        `rate=${r.ticksPerSecond.toLocaleString().padStart(8)}/s  ` +
        `trades=${String(s.trades).padStart(4)}  ` +
        `ret=${s.netReturnPct.toFixed(3).padStart(8)}%  ` +
        `win=${s.winRate.toFixed(1).padStart(5)}%  ` +
        `PF=${String(s.profitFactor).padStart(5)}  ` +
        `DD=${s.maxDrawdownPct.toFixed(2).padStart(5)}%  ` +
        `fees=$${s.totalFees.toFixed(2)}  ` +
        `avgWin=${s.avgWinBps}bps avgLoss=${s.avgLossBps}bps`
    );
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
