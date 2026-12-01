import { streamAggTrades } from "../../api/lib/hft/tickBacktester";

async function main() {
  for (const d of ["2026-11-28", "2026-11-29", "2026-11-30"]) {
    const f = `data/ticks/BTCUSDT-aggTrades-${d}.zip`;
    const prices: number[] = [];
    let prev = 0, dup = 0, up = 0, dn = 0, firstTs = 0, lastTs = 0, vol = 0, n = 0;
    await streamAggTrades(f, (t) => {
      if (n === 0) firstTs = t.tsMs;
      lastTs = t.tsMs;
      if (t.price === prev) dup++;
      else if (t.price > prev) up++;
      else dn++;
      prev = t.price; vol += t.qty; n++;
      if (prices.length < 3) prices.push(t.price);
    }, { maxTrades: 5_000_000 });
    const hrs = (lastTs - firstTs) / 3_600_000;
    console.log(`${d}: trades=${n.toLocaleString()} dur=${hrs.toFixed(2)}h rate=${(n/hrs/3600).toFixed(0)}/s`);
    console.log(`   dup=${(dup/n*100).toFixed(1)}% up=${(up/n*100).toFixed(1)}% dn=${(dn/n*100).toFixed(1)}%`);
    console.log(`   first=${prices[0]} last=${prev} vol=${vol.toFixed(0)} BTC`);
  }
}
main().catch(e => { console.error(e); process.exit(1); });
