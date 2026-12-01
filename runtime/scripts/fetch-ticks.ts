import { fetchAggTradesDay, recentDates } from "../../api/lib/hft/tickBacktester";

const days = Number(process.argv[2] ?? 3);
const symbol = process.argv[3] ?? "BTCUSDT";
const dir = "data/ticks";

async function main() {
  const dates = recentDates(days);
  console.log(`Fetching ${symbol} aggTrades for ${dates.length} day(s) -> ${dir}`);
  const got: string[] = [];
  for (const d of dates) {
    const p = await fetchAggTradesDay(symbol, d, dir);
    console.log(`  ${d} -> ${p ?? "MISSING"}`);
    if (p) got.push(d);
  }
  console.log(`\nReady: ${got.length}/${dates.length} days (${got.join(", ") || "none"})`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
