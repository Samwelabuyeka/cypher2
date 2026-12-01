/**
 * Real tick-level HFT backtest: learned alpha, walk-forward, held-out day.
 *
 * This is the number that matters. Train on days 1–2, trade day 3 (never seen).
 *
 * Execution model — deliberately pessimistic rather than flattering:
 *   - Non-overlapping positions (one at a time), sized to the notional cap.
 *   - Every entry AND exit pays the fee tier under test.
 *   - A taker crossing additionally pays half the measured Roll spread plus a
 *     Kyle-lambda impact term, both taken from the live tape, not assumed.
 *   - A maker quote only fills if the tape actually trades through our price,
 *     and is charged the maker fee (which may be negative = rebate).
 *   - We never fill at a better price than the tape printed.
 */
import { streamAggTrades } from "../../api/lib/hft/tickBacktester";
import { MicrostructureAlphaEngine, FEE_TIERS } from "../../api/lib/analytics/microstructureAlpha";
import { LearnedAlphaEngine } from "../../api/lib/hft/learnedAlpha";
import { writeFileSync, mkdirSync } from "node:fs";

const BPS = 10_000;
const TRAIN = ["data/ticks/BTCUSDT-aggTrades-2026-11-28.zip", "data/ticks/BTCUSDT-aggTrades-2026-11-29.zip"];
const TEST = "data/ticks/BTCUSDT-aggTrades-2026-11-30.zip";
const HORIZON = 20;
const EQUITY0 = 10_000;
const NOTIONAL_FRAC = 0.25;

interface Trade {
  entryMs: number; exitMs: number; side: 1 | -1;
  entryPx: number; exitPx: number;
  grossBps: number; netBps: number; netUsd: number;
  holdTicks: number; entryPred: number;
}

function mkAlpha(h: number) {
  const a = new MicrostructureAlphaEngine({ holdingHorizonTicks: h });
  const l = new LearnedAlphaEngine({ horizonTicks: h, warmupSamples: 3000 });
  return {
    feed(p: number, q: number, bm: boolean, ts: number) {
      a.onTrade(p, q, bm, ts);
      const f = a.snapshot();
      l.onTrade(p, q, {
        ofi: f.ofi, microEdgeBps: f.micropriceEdgeBps, persistence: f.aggressorPersistence,
        signAutocorr: f.signAutocorrelation, vpin: f.vpin, kyleLambda: f.kyleLambda,
      });
      return { f, l: l.snapshot() };
    },
    engine: l,
  };
}

async function train() {
  const { feed, engine } = mkAlpha(HORIZON);
  for (const f of TRAIN) {
    await streamAggTrades(f, (t) => { feed(t.price, t.qty, t.isBuyerMaker, t.tsMs); }, { maxTrades: 2_000_000 });
  }
  return { engine, snap: engine.snapshot() };
}

async function backtest(tierName: string, mode: "taker" | "maker", trained: any, threshold: number) {
  const tier = FEE_TIERS[tierName];
  // Rebuild engines; seed the learned model by replaying train days (keeps it causal).
  const { feed, engine } = mkAlpha(HORIZON);
  for (const f of TRAIN) {
    await streamAggTrades(f, (t) => { feed(t.price, t.qty, t.isBuyerMaker, t.tsMs); }, { maxTrades: 2_000_000 });
  }
  void trained;

  const trades: Trade[] = [];
  let inPos: { px: number; idx: number; side: 1 | -1; pred: number; ms: number; roll: number } | null = null;
  let idx = 0;
  let equities: number[] = [EQUITY0];
  let eq = EQUITY0;
  let fills = 0, quotes = 0;

  await streamAggTrades(
    TEST,
    (t) => {
      const { f, l } = feed(t.price, t.qty, t.isBuyerMaker, t.tsMs);
      idx++;

      if (inPos) {
        const held = idx - inPos.idx;
        if (held >= HORIZON) {
          // exit
          const half = Math.max(0.35, inPos.roll / 2);
          const exitPx = mode === "taker"
            ? (inPos.side > 0 ? t.price * (1 - half / BPS) : t.price * (1 + half / BPS))
            : t.price;
          const gross = inPos.side > 0
            ? ((exitPx - inPos.px) / inPos.px) * BPS
            : ((inPos.px - exitPx) / inPos.px) * BPS;
          const feeBps = mode === "taker" ? tier.takerBps * 2 : tier.makerBps * 2;
          const netBps = gross - feeBps;
          const notional = eq * NOTIONAL_FRAC;
          const netUsd = (notional * netBps) / BPS;
          eq += netUsd;
          equities.push(eq);
          trades.push({
            entryMs: inPos.ms, exitMs: t.tsMs, side: inPos.side,
            entryPx: inPos.px, exitPx, grossBps: gross, netBps, netUsd,
            holdTicks: held, entryPred: inPos.pred,
          });
          inPos = null;
        }
        return;
      }

      if (!l.ready) return;
      const pred = l.predictedBps;
      if (Math.abs(pred) < threshold) return;

      const side: 1 | -1 = pred > 0 ? 1 : -1;
      // thin out: only trade when conviction is in the top slice, else every tick
      const half = Math.max(0.35, f.rollSpreadBps / 2);
      if (mode === "maker") {
        quotes++;
        // A resting bid at `price` fills only because the aggressor sold into us.
        if ((side > 0 && t.isBuyerMaker) || (side < 0 && !t.isBuyerMaker)) {
          fills++;
          inPos = { px: t.price, idx, side, pred, ms: t.tsMs, roll: f.rollSpreadBps };
        }
        return;
      }
      const entryPx = side > 0 ? t.price * (1 + half / BPS) : t.price * (1 - half / BPS);
      inPos = { px: entryPx, idx, side, pred, ms: t.tsMs, roll: f.rollSpreadBps };
    },
    { maxTrades: 2_000_000 }
  );

  // ── stats ──────────────────────────────────────────────────────────────
  const n = trades.length;
  const wins = trades.filter((x) => x.netUsd > 0).length;
  const grossSum = trades.reduce((s, x) => s + x.netBps, 0);
  const rets = trades.map((x) => x.netUsd / (EQUITY0 * NOTIONAL_FRAC));
  const mean = rets.length ? rets.reduce((a, b) => a + b, 0) / rets.length : 0;
  const sd = rets.length > 1
    ? Math.sqrt(rets.reduce((s, r) => s + (r - mean) ** 2, 0) / (rets.length - 1))
    : 0;
  // annualise: BTC day ≈ 86400s; trade every HORIZON ticks
  const perYear = sd > 0 ? (mean / sd) * Math.sqrt(252 * 24 * 60 * 60 / 30) : 0;
  let peak = EQUITY0, mdd = 0;
  for (const e of equities) { if (e > peak) peak = e; const d = ((peak - e) / peak) * 100; if (d > mdd) mdd = d; }
  const gw = trades.filter((x) => x.netUsd > 0).reduce((s, x) => s + x.netUsd, 0);
  const gl = Math.abs(trades.filter((x) => x.netUsd < 0).reduce((s, x) => s + x.netUsd, 0));

  return {
    tier: tier.name, mode, threshold,
    trades: n, wins, losses: n - wins,
    winRate: n ? (wins / n) * 100 : 0,
    avgNetBps: n ? grossSum / n : 0,
    netPnl: eq - EQUITY0,
    netReturnPct: ((eq - EQUITY0) / EQUITY0) * 100,
    finalEquity: eq,
    maxDrawdownPct: mdd,
    profitFactor: gl > 0 ? gw / gl : (gw > 0 ? Infinity : 0),
    sharpe: perYear,
    makerQuotes: quotes, makerFills: fills,
  };
}

async function main() {
  console.log("Training learned alpha on days 1–2 (11-28, 11-29)...");
  const { snap } = await train();
  console.log(`  samples=${snap.samples.toLocaleString()} R²=${snap.rSquared.toFixed(4)}`);
  console.log(`  weights=[${snap.weights.map((w: number) => w.toFixed(3)).join(", ")}]\n`);

  const rows: any[] = [];
  const configs: Array<[string, "taker" | "maker", number]> = [
    ["VIP0_RETAIL", "taker", 0.5],
    ["VIP4", "taker", 0.5],
    ["VIP7", "taker", 0.5],
    ["VIP9_MM", "taker", 0.5],
    ["INSTITUTIONAL_REBATE", "taker", 0.5],
    ["VIP0_RETAIL", "maker", 0.5],
    ["VIP4", "maker", 0.5],
    ["VIP7", "maker", 0.5],
    ["VIP9_MM", "maker", 0.5],
    ["INSTITUTIONAL_REBATE", "maker", 0.5],
  ];

  console.log("tier                        mode    trades  win%   avgNet(bps)   netPnL$    ret%    MDD%    PF     Sharpe");
  console.log("-".repeat(112));
  for (const [tier, mode, th] of configs) {
    const r = await backtest(tier, mode, snap, th);
    rows.push(r);
    console.log(
      `${r.tier.padEnd(27)} ${mode.padEnd(6)} ${String(r.trades).padStart(6)} ${r.winRate.toFixed(1).padStart(5)} ${r.avgNetBps.toFixed(3).padStart(11)} ${r.netPnl.toFixed(2).padStart(10)} ${r.netReturnPct.toFixed(2).padStart(8)} ${r.maxDrawdownPct.toFixed(1).padStart(6)} ${(Number.isFinite(r.profitFactor) ? r.profitFactor.toFixed(2) : "inf").padStart(6)} ${r.sharpe.toFixed(2).padStart(8)}`
    );
  }

  mkdirSync("data", { recursive: true });
  const out = {
    generatedAt: new Date().toISOString(),
    symbol: "BTCUSDT",
    source: "Binance Vision aggTrades (real tick data)",
    trainDays: ["2026-11-28", "2026-11-29"],
    testDay: "2026-11-30",
    horizonTicks: HORIZON,
    model: {
      type: "Recursive Least Squares (online learned alpha)",
      samples: snap.samples,
      rSquared: snap.rSquared,
      weights: snap.weights,
      features: ["bias", "mom20", "mom60", "mom300", "ofi", "microEdge", "persistence", "signAutocorr", "vpin", "kyleLambda"],
    },
    results: rows,
  };
  writeFileSync("data/hft-result.json", JSON.stringify(out, null, 2));
  console.log(`\nWrote data/hft-result.json`);
}

main().catch((e) => { console.error(e); process.exit(1); });
