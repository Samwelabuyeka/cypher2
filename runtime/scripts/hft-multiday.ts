/**
 * Multi-day continuous maker test (the realistic operating mode).
 *
 * The single-day test looked negative because it forced a mark-to-market at
 * midnight while holding an unsold clip. A real bot does not flatten at 00:00 —
 * it carries inventory forward. This runs 3 consecutive days as ONE continuous
 * session, so a clip bought late on day 1 can exit early on day 2.
 *
 * Rules enforced: 0% maker, post-only, 50ms latency, strict fill-through,
 * spot no-shorting, $5 minNotional.
 */
import { streamAggTrades } from "../../api/lib/hft/tickBacktester";
import { MicrostructureAlphaEngine } from "../../api/lib/analytics/microstructureAlpha";

const BPS = 10_000;
const CLIP = 20, LAT = 50;

function simulate(px: number[], ts: number[], spr: number[]) {
  let bidPx = 0, askPx = 0, bidAt = -1e18, askAt = -1e18, lastMid = 0;
  let cash = CLIP, qty = 0, entryPx = 0;
  let cycles = 0, quotes = 0, wins = 0, realized = 0;
  let peak = CLIP, mdd = 0, maxHoldMs = 0, heldAt = 0;

  for (let i = 100; i < px.length; i++) {
    const mid = px[i], t = ts[i];
    const half = Math.max(spr[i] / 2, 1) / BPS;

    if (qty === 0) {
      if (bidAt > 0 && t >= bidAt + LAT && mid < bidPx && cash >= CLIP * 0.999) {
        qty = CLIP / bidPx; entryPx = bidPx; cash -= CLIP; bidAt = -1e18; heldAt = t;
      }
      const drift = lastMid > 0 ? Math.abs(mid - lastMid) / lastMid * BPS : 1e9;
      if (bidAt < 0 || drift > 3) { bidPx = mid * (1 - half); bidAt = t; quotes++; lastMid = mid; }
    } else {
      const need = Math.max(spr[i], 2) / BPS;
      // FIXED ask at entry + spread. The previous version "ratcheted" the ask up
      // whenever price rose, which chased a rising market forever and never
      // filled — that is what left a clip stuck for 79 hours. A maker wants the
      // ask to be HIT, so it must sit still and let the market come to it.
      if (askAt < 0) { askPx = entryPx * (1 + need); askAt = t; quotes++; }
      // Fill check FIRST: if the tape trades through our resting ask, we sold.
      if (t >= askAt + LAT && mid > askPx) {
        cash += qty * askPx; realized += qty * (askPx - entryPx);
        cycles++; if (askPx > entryPx) wins++;
        maxHoldMs = Math.max(maxHoldMs, t - heldAt);
        qty = 0; entryPx = 0; askAt = -1e18; bidAt = -1e18;
      }
    }
    const eq = cash + qty * mid;
    if (eq > peak) peak = eq;
    const dd = ((peak - eq) / peak) * 100; if (dd > mdd) mdd = dd;
  }
  const eq = cash + qty * px[px.length - 1];
  return { cycles, quotes, wins, realized, eq, mdd, maxHoldMin: maxHoldMs / 60000,
    retPct: (eq / CLIP - 1) * 100, winRate: cycles ? (wins / cycles) * 100 : 0, openQty: qty };
}

async function loadDays(sym: string, days: string[]) {
  const px: number[] = [], ts: number[] = [], spr: number[] = [];
  const a = new MicrostructureAlphaEngine({ holdingHorizonTicks: 20 });
  let offset = 0;
  for (const d of days) {
    await streamAggTrades(`data/ticks/${sym}-aggTrades-${d}.zip`, t => {
      a.onTrade(t.price, t.qty, t.isBuyerMaker, t.tsMs);
      px.push(t.price); ts.push(t.tsMs + offset); spr.push(Math.max(a.snapshot().rollSpreadBps, 0));
    }, { maxTrades: 3e6 });
    offset += 86_400_000;
  }
  return { px, ts, spr };
}

async function main() {
  const days = ["2026-11-29", "2026-11-30", "2026-12-01"];
  console.log(`Continuous 3-day session, clip $${CLIP} deployed, 0% maker, ${LAT}ms latency\n`);
  console.log("symbol     ticks    cycles  win%  realised$   final$   ret%    MDD%  maxHold");
  console.log("-".repeat(84));
  let tot = 0, n = 0;
  for (const sym of ["SOLUSDC", "ETHUSDC", "BTCUSDC"]) {
    try {
      const d = await loadDays(sym, days);
      const r = simulate(d.px, d.ts, d.spr);
      console.log(`${sym.padEnd(10)} ${String(d.px.length).padStart(7)} ${String(r.cycles).padStart(7)} ${r.winRate.toFixed(0).padStart(4)} ${r.realized.toFixed(3).padStart(10)} ${r.eq.toFixed(2).padStart(8)} ${((r.retPct>=0?"+":"")+r.retPct.toFixed(2)).padStart(7)} ${r.mdd.toFixed(1).padStart(6)} ${r.maxHoldMin.toFixed(0).padStart(5)}m`);
      tot += r.retPct; n++;
    } catch (e: any) { console.log(`${sym}: ${e.message.slice(0,50)}`); }
  }
  console.log(`\nMean return per symbol over 3 days: ${(tot / Math.max(1,n)).toFixed(2)}%`);
}
main().catch(e => { console.error(e); process.exit(1); });
