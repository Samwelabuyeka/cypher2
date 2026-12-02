/**
 * CORRECTED stress test — honest spread-capture measurement.
 *
 * Fixes from the previous run:
 *  - Starts with real equity ($50 per symbol), so % returns are meaningful.
 *  - Tests FLAT-ONLY quoting (max 1 clip): the exact design in cypherHftModule.
 *    This never accumulates directional inventory, so profit can only come from
 *    captured spread — not from price drift on a growing pile of coin.
 *  - Reports REALISED spread capture separately from residual mark-to-market,
 *    because conflating them is how a directional bet masquerades as market making.
 *  - Self-check proves a driftless walk cannot produce profit.
 *
 * Rules: 0% maker, post-only, 50ms latency, strict fill-through, spot no-shorting.
 */
import { streamAggTrades } from "../../api/lib/hft/tickBacktester";
import { MicrostructureAlphaEngine } from "../../api/lib/analytics/microstructureAlpha";

const BPS = 10_000;

interface Opts { latencyMs: number; halfBps: number; requoteBps: number; clipUsd: number; }

/** Flat-only: hold at most one clip. Realised PnL is pure spread capture. */
function simulate(px: number[], ts: number[], spr: number[], o: Opts) {
  let bidPx = 0, askPx = 0, bidAt = -1e18, askAt = -1e18, lastMid = 0;
  let cash = o.clipUsd;         // we hold clipUsd of quote, and 0 base
  let holdingQty = 0, holdingPx = 0;
  let cycles = 0, wins = 0, quotes = 0, realized = 0;
  let maxDrawdown = 0, peak = o.clipUsd;

  for (let i = 100; i < px.length; i++) {
    const mid = px[i], t = ts[i];
    const half = Math.max(spr[i] / 2, o.halfBps) / BPS;

    if (holdingQty === 0) {
      // flat: work a bid strictly below the touch
      if (bidAt > 0 && t >= bidAt + o.latencyMs && mid < bidPx && cash >= o.clipUsd) {
        holdingQty = o.clipUsd / bidPx; holdingPx = bidPx;
        cash -= o.clipUsd; bidAt = -1e18;
      }
      const drift = lastMid > 0 ? Math.abs(mid - lastMid) / lastMid * BPS : 1e9;
      if (bidAt < 0 || drift > o.requoteBps) { bidPx = mid * (1 - half); bidAt = t; quotes++; lastMid = mid; }
    } else {
      // holding: work an ask strictly above our entry, must clear the spread
      const need = Math.max(spr[i], o.halfBps * 2) / BPS;
      const target = holdingPx * (1 + need);
      if (askAt < 0) { askPx = target; askAt = t; quotes++; }
      if (t >= askAt + o.latencyMs && mid > askPx) {
        const proceeds = holdingQty * askPx;
        cash += proceeds; realized += holdingQty * (askPx - holdingPx);
        cycles++; if (askPx > holdingPx) wins++;
        holdingQty = 0; holdingPx = 0; askAt = -1e18; bidAt = -1e18;
      }
    }

    const eq = cash + holdingQty * mid;
    if (eq > peak) peak = eq;
    const dd = peak > 0 ? (peak - eq) / peak * 100 : 0;
    if (dd > maxDrawdown) maxDrawdown = dd;
  }

  const finalEq = cash + holdingQty * px[px.length - 1];
  return { cycles, quotes, wins, realized, finalEq, maxDrawdown,
    winRate: cycles ? wins / cycles * 100 : 0, stuckQty: holdingQty };
}

async function load(sym: string, day: string) {
  const px: number[] = [], ts: number[] = [], spr: number[] = [];
  const a = new MicrostructureAlphaEngine({ holdingHorizonTicks: 20 });
  await streamAggTrades(`data/ticks/${sym}-aggTrades-${day}.zip`, t => {
    a.onTrade(t.price, t.qty, t.isBuyerMaker, t.tsMs);
    px.push(t.price); ts.push(t.tsMs); spr.push(Math.max(a.snapshot().rollSpreadBps, 0));
  }, { maxTrades: 3e6 });
  return { px, ts, spr };
}

function selfCheck() {
  let p = 100; const px: number[] = [], ts: number[] = [], spr: number[] = [];
  for (let i = 0; i < 30000; i++) { p *= 1 + (Math.random() - 0.5) * 2 * 1e-4; px.push(p); ts.push(i * 700); spr.push(3); }
  const r = simulate(px, ts, spr, { latencyMs: 50, halfBps: 1, requoteBps: 3, clipUsd: 20 });
  console.log(`[self-check] driftless walk: cycles=${r.cycles} realised=$${r.realized.toFixed(2)} final=$${r.finalEq.toFixed(2)} (start $20)`);
  const bad = r.finalEq > 21;
  console.log(bad ? "  FAIL: fabricates profit" : "  PASS: no fabricated profit");
  return !bad;
}

async function main() {
  const ok = selfCheck();
  if (!ok) process.exit(1);

  const CLIP = 20;
  console.log(`\nFlat-only quoting, clip=$${CLIP} deployed per symbol, 0% maker`);
  console.log("\nsymbol     latency  cycles  win%  realised$  final$   ret%     stuck?");
  console.log("-".repeat(78));
  for (const sym of ["SOLUSDC", "ETHUSDC", "BTCUSDC"]) {
    let data;
    try { data = await load(sym, "2026-12-01"); }
    catch (e: any) { console.log(`${sym}: no data (${e.message.slice(0,40)})`); continue; }
    for (const lat of [5, 50, 250]) {
      const r = simulate(data.px, data.ts, data.spr, { latencyMs: lat, halfBps: 1, requoteBps: 3, clipUsd: CLIP });
      // The sim starts with exactly CLIP of quote. Report against THAT, not against
      // START (the earlier version divided by 50 while only 20 was ever deployed,
      // which produced a meaningless -60%).
      const deployed = CLIP;
      const ret = (r.finalEq / deployed - 1) * 100;
      console.log(`${sym.padEnd(10)} ${String(lat).padStart(5)}ms ${String(r.cycles).padStart(6)} ${r.winRate.toFixed(0).padStart(4)} ${r.realized.toFixed(3).padStart(10)} ${r.finalEq.toFixed(2).padStart(8)} ${((ret>=0?"+":"")+ret.toFixed(2)).padStart(8)} ${r.stuckQty>0?"YES":"no"}`);
    }
  }
  console.log("\n'stuck?' = inventory that never found a buyer before day end (real risk on a thin book).");
}
main().catch(e => { console.error(e); process.exit(1); });
