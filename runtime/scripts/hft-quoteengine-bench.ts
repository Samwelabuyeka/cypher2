/**
 * Benchmark: does the new quote engine flip markout positive?
 *
 * Replays real Binance aggTrades through four quoting policies on identical tape,
 * at 50 ms decision latency, and reports markout per fill (bps). Markout is the
 * truth metric: (price_{t+k} − fillPx)/fillPx × 1e4. Positive = the fill was on
 * the right side of the move. Negative = we were picked off.
 *
 * Policies
 *   lastTrade   control — quote off the last trade price (what cypherHftModule did)
 *   A           microprice fair value + run-exhaustion entry filter
 *   A+          A + VPIN toxicity shield + Avellaneda–Stoikov inventory skew
 *               + queue/penny-jump placement
 *   B           A+ + real BTCUSDT-perp lead-lag (100–500 ms) from futures aggTrades
 *
 * ── Honesty note on the book ──────────────────────────────────────────────
 * Binance publishes NO historical L2 (bookTicker/depth archives 404 for spot AND
 * futures — verified). So the L2 view here is RECONSTRUCTED FROM THE TAPE:
 * a seller-aggressor print consumed a bid, so the max recent sell price bounds the
 * best bid; a buyer-aggressor print bounds the best ask. Sizes are a rolling
 * aggressor-flow proxy, not resting depth. This tests the *logic* of microprice +
 * A–S skew + toxicity gating; it cannot test true queue position. Numbers derived
 * from this harness are therefore a lower bound on what live L2 would give, and
 * the microprice component specifically must be re-measured live before funding.
 */
import { streamAggTrades } from "../../api/lib/hft/tickBacktester";
import {
  computeFairValue,
  avellanedaStoikov,
  VpinTracker,
  RunTracker,
  estimateQueue,
  LeadLagTracker,
  type L2View,
  type QuoteEngineConfig,
} from "../../api/lib/hft/quoteEngine";

const BPS = 10_000;
const MO_TICKS = 50;      // markout horizon, in trade prints
const LAT_MS = 50;        // decision → live latency
const CLIP_NOTIONAL = 20; // USD per clip (respects $5-10 minNotional)
const TICK_TICKS = 3;     // prints retained for the reconstructed book

type Policy = "lastTrade" | "A" | "A+" | "B";

interface Tape {
  px: Float64Array;
  qty: Float64Array;
  ts: Float64Array;
  bm: Uint8Array; // 1 = buyer was maker (seller aggressed)
}

async function loadTape(file: string, maxTrades = 3e6): Promise<Tape> {
  const px: number[] = [], qty: number[] = [], ts: number[] = [], bm: number[] = [];
  await streamAggTrades(file, (t) => {
    px.push(t.price); qty.push(t.qty); ts.push(t.tsMs); bm.push(t.isBuyerMaker ? 1 : 0);
  }, { maxTrades });
  return {
    px: Float64Array.from(px), qty: Float64Array.from(qty),
    ts: Float64Array.from(ts), bm: Uint8Array.from(bm),
  };
}

/**
 * Load the BTCUSDT perpetual tape, down-sampled to ≥25 ms.
 *
 * UNIT BUG (found by comparing raw files): Binance FUTURES aggTrades publish
 * `transact_time` in MILLISECONDS, while SPOT aggTrades publish MICROSECONDS.
 * Feeding futures rows through the spot parser (~/1000) collapsed the clock to
 * seconds: 24 h of perp trades reduced to 3,454 "samples" and the lead-lag test
 * was measuring a 1-second-stale series. Parsed explicitly here so the units are
 * right, and normalised to microseconds to match the spot path.
 */
async function loadPerp(file: string): Promise<{ ts: Float64Array; px: Float64Array }> {
  const { spawn } = await import("node:child_process");
  const { createInterface } = await import("node:readline");

  const child = spawn("unzip", ["-p", file], { stdio: ["ignore", "pipe", "ignore"] });
  const rl = createInterface({ input: child.stdout as any, crlfDelay: Infinity });

  const ts: number[] = [];
  const px: number[] = [];
  let lastPushed = -1e18;

  for await (const line of rl) {
    if (!line) continue;
    const parts = line.split(",");
    if (parts.length < 7) continue; // header row
    const price = Number(parts[1]);
    const rawTs = Number(parts[5]);
    if (!(price > 0) || !(rawTs > 0)) continue;

    // Futures = ms (13 digits); spot = µs (16 digits). Normalise to µs.
    const tsUs = rawTs < 1e15 ? rawTs * 1000 : rawTs;
    if (tsUs - lastPushed < 25_000) continue; // ≥25 ms
    ts.push(tsUs); px.push(price); lastPushed = tsUs;
  }

  return { ts: Float64Array.from(ts), px: Float64Array.from(px) };
}

/**
 * Tape-reconstructed L2 proxy. See the honesty note at the top of the file.
 *
 * A seller-aggressed print consumed a bid, so sell prints cluster at/below the
 * true best bid; a buyer-aggressed print lifted an ask, so buy prints cluster
 * at/above the true best ask. Aggregating recent prints per side by price and
 * sorting gives a price/size view that moves with the book. It is a proxy for
 * *direction and relative pressure*, not for resting depth, and the microprice it
 * feeds is therefore indicative only.
 */
class TapeBook {
  private readonly px: Float64Array;
  private readonly q: Float64Array;
  private readonly sell: Uint8Array;
  private head = 0;
  private n = 0;
  /** Rebuilt in place every tick so nothing allocates on the hot path. */
  private bidBuf: { price: number; qty: number }[] = [];
  private askBuf: { price: number; qty: number }[] = [];
  readonly view: L2View = { bids: this.bidBuf, asks: this.askBuf, tsMs: 0 };

  constructor(private readonly cap: number) {
    this.px = new Float64Array(cap);
    this.q = new Float64Array(cap);
    this.sell = new Uint8Array(cap);
  }

  onTrade(price: number, qty: number, sellerAggressed: boolean, tsMs: number): void {
    this.px[this.head] = price;
    this.q[this.head] = qty;
    this.sell[this.head] = sellerAggressed ? 1 : 0;
    this.head = (this.head + 1) % this.cap;
    if (this.n < this.cap) this.n++;
    this.view.tsMs = tsMs;

    // Aggregate the retained window per side, keyed by price.
    const bidMap = new Map<number, number>();
    const askMap = new Map<number, number>();
    for (let k = 0; k < this.n; k++) {
      const p = this.px[k];
      if (!(p > 0)) continue;
      const m = this.sell[k] ? bidMap : askMap;
      m.set(p, (m.get(p) ?? 0) + this.q[k]);
    }

    this.bidBuf = Array.from(bidMap, ([price, qty]) => ({ price, qty })).sort((a, b) => b.price - a.price);
    this.askBuf = Array.from(askMap, ([price, qty]) => ({ price, qty })).sort((a, b) => a.price - b.price);

    // A proxy book can be empty on one side (a one-directional burst). Seed the
    // missing side just behind the other so computeFairValue still has a touch.
    if (this.bidBuf.length === 0 && this.askBuf.length > 0) {
      const a = this.askBuf[0];
      this.bidBuf = [{ price: a.price * (1 - 1 / BPS), qty: a.qty }];
    } else if (this.askBuf.length === 0 && this.bidBuf.length > 0) {
      const b = this.bidBuf[0];
      this.askBuf = [{ price: b.price * (1 + 1 / BPS), qty: b.qty }];
    }
    // Never present a crossed proxy book: pull the bid a hair under the ask.
    if (this.bidBuf[0] && this.askBuf[0] && this.bidBuf[0].price >= this.askBuf[0].price) {
      this.bidBuf[0] = { price: this.askBuf[0].price * (1 - 0.5 / BPS), qty: this.bidBuf[0].qty };
    }

    this.view.bids = this.bidBuf;
    this.view.asks = this.askBuf;
  }
}

// ── simulation ──────────────────────────────────────────────────────────────

interface SimResult {
  fills: number;
  markoutBps: number;
  winRate: number;
  blockedToxic: number;
  blockedRun: number;
  pennyJumps: number;
  avgQueueUsd: number;
}

interface SimCtx {
  book: TapeBook;
  vpin: VpinTracker;
  runs: RunTracker;
  lead: LeadLagTracker;
  cfg: QuoteEngineConfig;
}

/**
 * One policy replay. Positions: flat → post bid; long → post ask. Spot semantics
 * (no shorting), max one clip held, exactly like cypherHftModule.
 */
function simulate(t: Tape, policy: Policy, ctx: SimCtx, perp?: { ts: Float64Array; px: Float64Array }): SimResult {
  const { book, vpin, runs, lead, cfg } = ctx;

  let cash = 0, base = 0;
  let bidPx = 0, askPx = 0, bidAt = -1e18, askAt = -1e18;
  let lastMid = 0;

  let fills = 0, moSum = 0, wins = 0;
  let blockedToxic = 0, blockedRun = 0, pennyJumps = 0, queueSum = 0, queueN = 0;

  // perp pointer for lead-lag
  let pI = 0;

  for (let i = 1; i < t.px.length; i++) {
    const price = t.px[i], ts = t.ts[i], sellerAggressed = t.bm[i] === 1;

    book.onTrade(price, t.qty[i], sellerAggressed, ts);
    vpin.onTrade(t.qty[i], sellerAggressed);
    runs.onTrade(sellerAggressed, ts);

    // Advance the perp feed to this instant, then sample its lagged return.
    let leadBps: number | undefined;
    if (perp) {
      while (pI < perp.ts.length && perp.ts[pI] <= ts) {
        lead.onPrice(perp.px[pI], perp.ts[pI]);
        pI++;
      }
      if (pI > 0) leadBps = lead.returnBps(200, ts);
    }

    const reconstructed = book.view;
    const fair = computeFairValue(reconstructed, cfg);
    const mid = fair ? fair.mid : price;

    // ── fills (strict fill-through: price must go strictly through our level) ─
    // Only a resting order can fill, and a fill consumes that side's order.
    if (bidPx > 0 && ts >= bidAt + LAT_MS && price < bidPx) {
      fills++;
      const j = Math.min(i + MO_TICKS, t.px.length - 1);
      const mo = ((t.px[j] - bidPx) / bidPx) * BPS;
      moSum += mo; if (mo > 0) wins++;
      base += CLIP_NOTIONAL / bidPx; cash -= CLIP_NOTIONAL;
      bidPx = 0; bidAt = -1e18;
    }
    if (askPx > 0 && ts >= askAt + LAT_MS && price > askPx) {
      fills++;
      const j = Math.min(i + MO_TICKS, t.px.length - 1);
      const mo = ((askPx - t.px[j]) / askPx) * BPS;
      moSum += mo; if (mo > 0) wins++;
      const q = Math.min(CLIP_NOTIONAL, base * askPx) / askPx;
      base -= q; cash += q * askPx;
      askPx = 0; askAt = -1e18;
    }

    // ── decide whether/what to post ─────────────────────────────────────────
    const wantsBid = base <= 1e-12;
    const side: "bid" | "ask" = wantsBid ? "bid" : "ask";

    if (policy === "lastTrade") {
      // Control: quote 1 bps off the LAST TRADE price, reprice every tick.
      // This is exactly what cypherHftModule did before this work.
      const half = 1 / BPS;
      if (wantsBid) { bidPx = price * (1 - half); bidAt = ts; askPx = 0; }
      else { askPx = price * (1 + half); askAt = ts; bidPx = 0; }
      lastMid = price;
      continue;
    }

    if (!fair) continue;

    // VPIN toxicity shield — stand down entirely, pull both sides.
    // This is the ONE guard that cancels resting orders (per spec: cancel on
    // toxic flow, stand aside 500ms–2s).
    if (vpin.isToxic()) {
      blockedToxic++;
      if (wantsBid) { bidPx = 0; bidAt = -1e18; } else { askPx = 0; askAt = -1e18; }
      continue;
    }

    // Run-exhaustion is an ENTRY filter, not a cancel filter.
    // A resting order has already passed the gate; tearing it down on the next
    // tick means it never survives 50 ms of venue latency, so it can never fill.
    // Gate the *placement*, then leave the order alone until it fills or drifts.
    const rested = side === "bid" ? bidPx > 0 : askPx > 0;
    const armed = wantsBid ? runs.canBuy(ts) : runs.canSell(ts);
    if (!rested && !armed) {
      blockedRun++;
      continue;
    }
    if (!rested) {
      // Fresh entry approved. Fall through to size and post it.
    }

    const invFrac = wantsBid ? 0 : 1; // 0 = flat, 1 = one clip long
    const sigma = Math.max(0.05, Math.abs(fair.spreadBps) / 2);
    const as = avellanedaStoikov(fair.microprice, invFrac, sigma, cfg);
    let half = as.halfSpreadBps;

    // Lead-lag: widen the endangered side only.
    if (policy === "B" && leadBps !== undefined) {
      const bias = Math.max(-1, Math.min(1, leadBps / 5));
      const endangered = side === "ask" ? bias > 0 : bias < 0;
      if (endangered) half += Math.abs(bias) * 2;
    }

    let target = side === "bid"
      ? as.reservation * (1 - half / BPS)
      : as.reservation * (1 + half / BPS);

    // Queue intelligence / penny-jump: if the spread is wider than 1 tick and the
    // microprice favours us, step INSIDE the touch for first queue priority
    // instead of queueing behind a wall.
    if (policy === "A+" || policy === "B") {
      const bestBid = reconstructed.bids[0].price, bestAsk = reconstructed.asks[0].price;
      const tick = Math.max(bestAsk - bestBid, 1e-8) / 2;
      const spreadTicks = (bestAsk - bestBid) / tick;
      if (spreadTicks > 1.5) {
        if (side === "bid" && fair.micropriceEdgeBps > 0) {
          const stepped = Math.max(target, bestBid + tick);
          if (stepped > target && stepped < bestAsk) { target = stepped; pennyJumps++; }
        } else if (side === "ask" && fair.micropriceEdgeBps < 0) {
          const stepped = Math.min(target, bestAsk - tick);
          if (stepped < target && stepped > bestBid) { target = stepped; pennyJumps++; }
        }
      }
    }

    target = Number(target.toFixed(10));

    if (policy === "A+") {
      const q = estimateQueue(reconstructed, side, target, cfg);
      queueSum += q.aheadUsd; queueN++;
      if (q.crowded) {
        if (side === "bid") { bidPx = 0; bidAt = -1e18; } else { askPx = 0; askAt = -1e18; }
        continue;
      }
    }

    // Repost on drift or when nothing is resting on the desired side.
    const idle = side === "bid" ? bidPx <= 0 : askPx <= 0;
    const drift = lastMid > 0 ? (Math.abs(mid - lastMid) / lastMid) * BPS : 1e9;
    if (idle || drift > cfg.requoteBps) {
      if (side === "bid") { bidPx = target; bidAt = ts; askPx = 0; }
      else { askPx = target; askAt = ts; bidPx = 0; }
      lastMid = mid;
    }
  }

  return {
    fills,
    markoutBps: fills ? moSum / fills : 0,
    winRate: fills ? (wins / fills) * 100 : 0,
    blockedToxic, blockedRun, pennyJumps,
    avgQueueUsd: queueN ? queueSum / queueN : 0,
  };
}

async function main() {
  const cfg: QuoteEngineConfig = {
    alphaDamp: 0.5, gamma: 0.35, kappa: 1.5, horizonSec: 20,
    minHalfBps: 0.5, maxHalfBps: 25, maxVpin: 0.72,
    vpinBucketVolume: 25, vpinBuckets: 40, requoteBps: 2,
    runMin: 3, runPauseMs: 500, crowdedQueueUsd: 3000,
  };

  const day = "2026-12-01";
  let perp: { ts: Float64Array; px: Float64Array } | undefined;
  try {
    perp = await loadPerp(`data/ticks/BTCUSDT-PERP-aggTrades-${day}.zip`);
    console.log(`BTCUSDT perp lead-lag feed: ${perp.ts.length.toLocaleString()} samples @≥25ms\n`);
  } catch (e: any) {
    console.log(`perp feed unavailable (${e.message}) — policy B falls back to A+\n`);
  }

  for (const sym of ["SOLUSDC", "ETHUSDC", "BTCUSDC"]) {
    const t = await loadTape(`data/ticks/${sym}-aggTrades-${day}.zip`);
    console.log(`${sym}  ${t.px.length.toLocaleString()} prints @ ${LAT_MS}ms latency, markout @ +${MO_TICKS} prints`);
    console.log("  policy       fills  markout(bps)  win%   toxicBlock  runBlock  pennyJump  avgQueue$");

    for (const policy of ["lastTrade", "A", "A+", "B"] as Policy[]) {
      const ctx: SimCtx = {
        book: new TapeBook(TICK_TICKS * 8),
        vpin: new VpinTracker(cfg),
        runs: new RunTracker(cfg),
        lead: new LeadLagTracker(2048),
        cfg,
      };
      const r = simulate(t, policy, ctx, policy === "B" ? perp : undefined);
      const label = policy === "lastTrade" ? "lastTrade" : policy === "A" ? "A micro+runs" : policy === "A+" ? "A+ vpin+A-S" : "B full+lead";
      console.log(
        `  ${label.padEnd(12)} ${String(r.fills).padStart(6)}  ${r.markoutBps.toFixed(3).padStart(11)}  ${r.winRate.toFixed(1).padStart(5)}  ${String(r.blockedToxic).padStart(10)}  ${String(r.blockedRun).padStart(8)}  ${String(r.pennyJumps).padStart(9)}  ${r.avgQueueUsd.toFixed(0).padStart(9)}`
      );
    }
    console.log();
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
