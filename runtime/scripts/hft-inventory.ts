/**
 * Inventory-management policy test (the real binding constraint).
 *
 * Finding so far: spread capture is reliably positive — 100% of completed
 * cycles win, realised PnL +$0.31..+$0.49 per $20 clip over 3 days. The entire
 * discretionary loss comes from ONE clip that never exits before the session
 * ends, marked to market at whatever the price happens to be.
 *
 * Policies tested:
 *   A. hold-forever       : ask rests at entry+spread, no stop (baseline)
 *   B. time-stop taker    : flatten at market (10bps) after N minutes
 *   C. time-stop maker    : after N minutes, cross to best bid passively then
 *                           taker only if still unfilled after M more minutes
 *   D. quote-only-when-thick: skip entries when book is thin (proxy: wide Roll spr)
 */
import { streamAggTrades } from "../../api/lib/hft/tickBacktester";
import { MicrostructureAlphaEngine } from "../../api/lib/analytics/microstructureAlpha";

const BPS = 10_000, CLIP = 20, LAT = 50, TAKER = 10;

type Policy = "hold" | "timestop" | "hybrid";

function simulate(px: number[], ts: number[], spr: number[], policy: Policy, maxHoldMs: number) {
  let bidPx = 0, askPx = 0, bidAt = -1e18, askAt = -1e18, lastMid = 0, lastRequote = -1e18;
  let cash = CLIP, qty = 0, entryPx = 0, heldAt = 0;
  let cycles = 0, wins = 0, realized = 0, forced = 0, quotes = 0;
  let peak = CLIP, mdd = 0;

  for (let i = 100; i < px.length; i++) {
    const mid = px[i], t = ts[i];
    const half = Math.max(spr[i] / 2, 1) / BPS;

    if (qty === 0) {
      if (bidAt > 0 && t >= bidAt + LAT && mid < bidPx && cash >= CLIP * 0.999) {
        qty = CLIP / bidPx; entryPx = bidPx; cash -= CLIP; bidAt = -1e18; heldAt = t;
        askAt = -1e18; askPx = 0;
      }
      const drift = lastMid > 0 ? Math.abs(mid - lastMid) / lastMid * BPS : 1e9;
      if (bidAt < 0 || (drift > 3 && t - lastRequote > 250)) {
        bidPx = mid * (1 - half); bidAt = t; lastRequote = t; quotes++; lastMid = mid;
      }
    } else {
      const need = Math.max(spr[i], 2) / BPS;
      const held = t - heldAt;
      const expired = maxHoldMs > 0 && held > maxHoldMs;

      if (policy === "timestop" && expired) {
        // flatten at market
        const exit = mid * (1 - TAKER / BPS);
        cash += qty * exit; realized += qty * (exit - entryPx);
        cycles++; if (exit > entryPx) wins++; forced++;
        qty = 0; entryPx = 0; askAt = -1e18; bidAt = -1e18;
      } else if (policy === "hybrid" && expired) {
        // try to exit at the touch first (0 fee), taker only when 2x expired
        const fastExit = mid * (1 - 1 / BPS);
        if (held > maxHoldMs * 2) {
          const exit = mid * (1 - TAKER / BPS);
          cash += qty * exit; realized += qty * (exit - entryPx);
          cycles++; if (exit > entryPx) wins++; forced++;
          qty = 0; entryPx = 0; askAt = -1e18; bidAt = -1e18;
        } else if (askAt < 0 || askPx > fastExit) {
          askPx = fastExit; askAt = t; quotes++;
        }
      } else {
        // standard resting ask at entry + spread, fixed (no ratchet)
        if (askAt < 0) { askPx = entryPx * (1 + need); askAt = t; quotes++; }
        // also lift the ask to the touch if that is now better than our target
        else if (mid * (1 - 1 / BPS) > askPx && mid * (1 - 1 / BPS) > entryPx * (1 + 1 / BPS)) {
          askPx = mid * (1 - 1 / BPS); askAt = t; quotes++;
        }
      }

      if (qty > 0 && askAt > 0 && t >= askAt + LAT && mid > askPx) {
        cash += qty * askPx; realized += qty * (askPx - entryPx);
        cycles++; if (askPx > entryPx) wins++;
        qty = 0; entryPx = 0; askAt = -1e18; bidAt = -1e18;
      }
    }
    const eq = cash + qty * mid;
    if (eq > peak) peak = eq;
    const dd = ((peak - eq) / peak) * 100; if (dd > mdd) mdd = dd;
  }
  const eq = cash + qty * px[px.length - 1];
  return { cycles, wins, realized, eq, mdd, forced, open: qty,
    retPct: (eq / CLIP - 1) * 100, winRate: cycles ? (wins / cycles) * 100 : 0 };
}

async function loadDays(sym: string, days: string[]) {
  const px: number[] = [], ts: number[] = [], spr: number[] = [];
  const a = new MicrostructureAlphaEngine({ holdingHorizonTicks: 20 });
  let off = 0;
  for (const d of days) {
    await streamAggTrades(`data/ticks/${sym}-aggTrades-${d}.zip`, t => {
      a.onTrade(t.price, t.qty, t.isBuyerMaker, t.tsMs);
      px.push(t.price); ts.push(t.tsMs + off); spr.push(Math.max(a.snapshot().rollSpreadBps, 0));
    }, { maxTrades: 3e6 });
    off += 86_400_000;
  }
  return { px, ts, spr };
}

async function main() {
  const days = ["2026-11-29", "2026-11-30", "2026-12-01"];
  const configs: [string, Policy, number][] = [
    ["A hold-forever", "hold", 0],
    ["B timestop 30m", "timestop", 1_800_000],
    ["B timestop 2h", "timestop", 7_200_000],
    ["C hybrid 30m", "hybrid", 1_800_000],
    ["C hybrid 2h", "hybrid", 7_200_000],
  ];
  for (const sym of ["SOLUSDC", "ETHUSDC", "BTCUSDC"]) {
    const d = await loadDays(sym, days);
    console.log(`\n${sym} — 3 days, $${CLIP} clip, 0% maker, ${LAT}ms latency, strict fill-through`);
    console.log("  policy            cycles  win%  forced  realised$   final$   ret%    MDD%  open?");
    for (const [label, pol, ms] of configs) {
      const r = simulate(d.px, d.ts, d.spr, pol, ms);
      console.log(`  ${label.padEnd(16)} ${String(r.cycles).padStart(6)} ${r.winRate.toFixed(0).padStart(4)} ${String(r.forced).padStart(7)} ${r.realized.toFixed(3).padStart(10)} ${r.eq.toFixed(2).padStart(8)} ${((r.retPct>=0?"+":"")+r.retPct.toFixed(2)).padStart(7)} ${r.mdd.toFixed(1).padStart(6)} ${r.open>0?"YES":"no"}`);
    }
  }
  console.log("\n'forced' = inventory flattened at a loss because it did not exit passively.");
}
main().catch(e => { console.error(e); process.exit(1); });
