import { streamAggTrades } from "../../api/lib/hft/tickBacktester";

async function main() {
  for (const s of ["BTCFDUSD", "ETHFDUSD"]) {
    for (const d of ["2026-11-29", "2026-11-30", "2026-12-01"]) {
      const f = `data/ticks/${s}-aggTrades-${d}.zip`;
      let n = 0, prev = 0, first = 0, last = 0, vol = 0, up = 0, dn = 0, dup = 0;
      let p0 = 0;
      await streamAggTrades(f, (t) => {
        if (n === 0) { first = t.tsMs; p0 = t.price; }
        last = t.tsMs;
        if (t.price === prev) dup++; else if (t.price > prev) up++; else dn++;
        prev = t.price; vol += t.qty; n++;
      }, { maxTrades: 5_000_000 });
      const hrs = (last - first) / 3_600_000;
      console.log(`${s} ${d}: n=${n.toLocaleString()} dur=${hrs.toFixed(1)}h rate=${(n/hrs/3600).toFixed(1)}/s px ${p0.toFixed(1)}→${prev.toFixed(1)} vol=${vol.toFixed(2)} up=${(up/n*100).toFixed(0)}% dn=${(dn/n*100).toFixed(0)}% dup=${(dup/n*100).toFixed(0)}%`);
    }
  }
}
main().catch(e => { console.error(e); process.exit(1); });
