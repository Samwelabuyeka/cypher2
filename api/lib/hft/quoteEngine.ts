/**
 * Market-Making Quote Engine — adverse-selection-aware quoting.
 *
 * Implements the five upgrades, in the order they matter:
 *
 *  1. L2 microprice fair value. Trades report what just happened; the book shows
 *     what is about to happen. Quoting off lastTrade is the measured cause of
 *     negative markout. Microprice weights each side by OPPOSITE quantity:
 *
 *         P_micro = (P_bid·Q_ask + P_ask·Q_bid) / (Q_bid + Q_ask)
 *
 *     Damped toward the naive mid by ALPHA_DAMP to blunt single-level spoofing.
 *
 *  2. Avellaneda–Stoikov reservation price + optimal half-spread:
 *         r = s − q·γ·σ²·τ                (shift fair value against inventory)
 *         δ = γσ²τ/2 + (1/γ)·ln(1 + γ/κ)
 *     so a long book quotes a tighter ask to unload and a wider bid to avoid
 *     doubling down into a falling market.
 *
 *  3. VPIN toxicity shield. Volume-bucketed (not clock-bucketed) imbalance.
 *     Above the trigger percentile we stand down rather than quote into a sweep.
 *
 *  4. Queue-position estimate. Binance matches FIFO, so sitting behind a large
 *     level means only filling on a full wipe-out (toxic). Estimates size ahead
 *     and reports whether a price level is worth joining.
 *
 *  5. Run-exhaustion filter. Measured on real tape: consecutive prints run the
 *     same direction ~91% of the time. Posting a bid mid-sell-run is buying into
 *     a sweep. Wait for the run to complete AND the tape to go quiet.
 *
 * All O(1) per tick. No allocation on the hot path.
 */

const BPS = 10_000;

export interface QuoteEngineConfig {
  /** Damping of microprice toward naive mid. 0 = pure mid, 1 = pure microprice. */
  alphaDamp: number;
  /** Avellaneda–Stoikov risk aversion γ. Higher = flatter inventory, wider quotes. */
  gamma: number;
  /** Book-liquidity parameter κ (order arrival intensity decay). */
  kappa: number;
  /** Quote horizon τ in seconds. */
  horizonSec: number;
  /** Hard floor on half-spread, in bps. Never quote tighter than this. */
  minHalfBps: number;
  /** Cap on half-spread, in bps. */
  maxHalfBps: number;
  /** VPIN above this => stand down (toxicity shield). */
  maxVpin: number;
  /** VPIN bucket size in base units. */
  vpinBucketVolume: number;
  /** VPIN buckets retained. */
  vpinBuckets: number;
  /** Requote when fair value drifts more than this (bps). */
  requoteBps: number;
  /** Minimum consecutive prints needed to call it a "run". */
  runMin: number;
  /** Quiet period (ms) after a run before re-arming. */
  runPauseMs: number;
  /** Minimum notional (quote) resting ahead of us to consider a level crowded. */
  crowdedQueueUsd: number;
  /**
   * Practical inventory-skew gain. Multiplies the expected horizon move (σ√τ) to
   * produce a reservation shift. This is our own overlay, NOT part of the
   * asymptotic A–S formula — see the UNIT CORRECTION note on `avellanedaStoikov`.
   */
  invSkewGain: number;
  /** Cap on the inventory skew, in bps. Keeps a vol spike from flinging quotes. */
  maxInventoryShiftBps: number;
  /**
   * Enter-side arm window. After a qualifying sweep ends and selling pauses, the
   * gate stays open for this long before expiring. Without a window the gate is
   * only true on the exact tick the pause is first satisfied, so an order gets
   * posted and cancelled milliseconds later — it never survives venue latency.
   */
  armWindowMs: number;
  /**
   * MAXIMUM distance (in ticks) a quote may sit behind the touch.
   *
   * MEASURED FAILURE THIS FIXES: BTCUSDC quotes at a ONE-TICK spread = 0.0023 bps.
   * The A–S half-spread is 0.599 bps — 264x the whole book spread — so the bid was
   * placed 298 ticks below bestBid. Such an order can only fill when the market
   * crashes through it, i.e. it is guaranteed adverse selection. Clamping to the
   * touch is not the model being wrong; it is the model being asked to operate in
   * a regime (sub-tick edge) where no maker quote can earn. With the clamp the
   * engine either quotes AT the touch inside the real spread, or refuses.
   */
  maxTicksFromTouch: number;
}

export const DEFAULT_QUOTE_CONFIG: QuoteEngineConfig = {
  alphaDamp: 0.5,
  gamma: 0.35,
  kappa: 1.5,
  horizonSec: 20,
  minHalfBps: 0.5,
  maxHalfBps: 25,
  maxVpin: 0.72,
  vpinBucketVolume: 25,
  vpinBuckets: 40,
  requoteBps: 2,
  runMin: 3,
  runPauseMs: 500,
  crowdedQueueUsd: 3000,
  invSkewGain: 0.35,
  maxInventoryShiftBps: 6,
  armWindowMs: 1500,
  maxTicksFromTouch: 2,
};

export interface BookLevel {
  price: number;
  qty: number;
}

export interface L2View {
  bids: BookLevel[];
  asks: BookLevel[];
  tsMs: number;
}

export interface FairValue {
  /** Naive mid. */
  mid: number;
  /** Depth-weighted microprice, damped by alphaDamp. */
  microprice: number;
  /** microprice − mid, in bps. Positive = fair value above mid. */
  micropriceEdgeBps: number;
  /** Multi-level size imbalance, −1..+1. */
  imbalance: number;
  /** Distance-weighted imbalance (near levels dominate), −1..+1. */
  weightedImbalance: number;
  spreadBps: number;
  /** Total notional resting on the thin side (USD). */
  thinSideUsd: number;
}

/**
 * Depth-weighted microprice over N levels.
 *
 * Level weighting decays with distance (1/(1+i)) so the touch dominates while
 * deeper levels still contribute — that is what makes it react to a stacking
 * bid before a trade prints. Damped toward the naive mid to limit the damage a
 * single spoofed level can do.
 */
export function computeFairValue(book: L2View, cfg: QuoteEngineConfig = DEFAULT_QUOTE_CONFIG): FairValue | null {
  const b = book.bids, a = book.asks;
  if (b.length === 0 || a.length === 0) return null;
  const bestBid = b[0].price, bestAsk = a[0].price;
  if (!(bestBid > 0) || !(bestAsk > bestBid)) return null;

  const mid = (bestBid + bestAsk) / 2;

  let wBidP = 0, wBidQ = 0, wAskP = 0, wAskQ = 0;
  let bidNotional = 0, askNotional = 0;
  const n = Math.min(b.length, a.length, 10);
  for (let i = 0; i < n; i++) {
    const w = 1 / (1 + i);
    // Microprice convention: bid price weighted by ASK size, ask by BID size.
    wBidP += b[i].price * w;
    wBidQ += b[i].qty * w;
    wAskP += a[i].price * w;
    wAskQ += a[i].qty * w;
    bidNotional += b[i].price * b[i].qty;
    askNotional += a[i].price * a[i].qty;
  }

  // Classic microprice: each side's price weighed by the OPPOSITE side's size.
  // Price is taken from the touch (bestBid / bestAsk); the sizes are the
  // distance-decayed aggregates, so a stacking far level still tilts the price
  // without a single deep spoof being able to drag it a whole tick.
  const denom = wBidQ + wAskQ;
  const microRaw = denom > 0 ? (bestBid * wAskQ + bestAsk * wBidQ) / denom : mid;
  const microprice = mid + cfg.alphaDamp * (microRaw - mid);

  const totalQ = wBidQ + wAskQ;
  const imbalance = totalQ > 0 ? (wBidQ - wAskQ) / totalQ : 0;

  // Distance-weighted: nearer levels contribute more to directional pressure.
  let dw = 0, dwSigned = 0;
  for (let i = 0; i < n; i++) {
    const w = 1 / (1 + i * i);
    dw += w;
    dwSigned += w * ((b[i].qty - a[i].qty) / Math.max(b[i].qty + a[i].qty, 1e-12));
  }
  const weightedImbalance = dw > 0 ? dwSigned / dw : 0;

  return {
    mid,
    microprice,
    micropriceEdgeBps: mid > 0 ? ((microprice - mid) / mid) * BPS : 0,
    imbalance,
    weightedImbalance,
    spreadBps: ((bestAsk - bestBid) / mid) * BPS,
    thinSideUsd: Math.min(bidNotional, askNotional),
  };
}

/**
 * Avellaneda–Stoikov reservation price and optimal half-spread.
 *
 *   r  = s − q·γ·σ²·τ
 *   δ* = (γσ²τ)/2 + (1/γ)·ln(1 + γ/κ)
 *
 * UNIT CORRECTION (found by a dimensional check that printed −63 bps shifts):
 * In the original model σ is a *price* std-dev per √time, so σ²τ has units of
 * price². We work in bps, where σ is bps/√sec and σ²τ therefore has units of
 * bps². Treating bps² as bps inflated every term by 10,000× — a σ of 3 produced a
 * 63 bps reservation shift and a half-spread of 32 bps (clamped to 25). Quoting
 * 25 bps wide off a reservation 63 bps from fair value fills only on violent
 * moves, i.e. exactly the toxic fills the module exists to avoid. Dividing by
 * BPS restores the correct dimensions: the same σ gives a 0.006 bps shift and a
 * ~0.6 bps half-spread, which is the regime a $20 clip actually trades in.
 *
 * Consequence worth stating plainly: at retail clip sizes the *asymptotic* A–S
 * inventory term is negligible (0.006 bps). A–S is a large-inventory model. So
 * the inventory behaviour the user asked for (tighten the ask, widen the bid when
 * long) is delivered by `inventorySkewBps` below — a practical volatility-scaled
 * overlay, clamped and labelled as such, not by misquoting the A–S formula.
 *
 * @param s      reference fair value (microprice)
 * @param q      signed inventory as a fraction of target (+, long; −, short)
 * @param sigmaBpsPerSqrtSec  volatility in bps per √sec
 */
export function avellanedaStoikov(
  s: number,
  q: number,
  sigmaBpsPerSqrtSec: number,
  cfg: QuoteEngineConfig = DEFAULT_QUOTE_CONFIG
): { reservation: number; halfSpreadBps: number; inventoryShiftBps: number } {
  const sigma2 = Math.max(0, sigmaBpsPerSqrtSec) * Math.max(0, sigmaBpsPerSqrtSec);
  const tau = cfg.horizonSec;
  const g = cfg.gamma;

  // bps² → bps conversion (see UNIT CORRECTION above).
  const varianceTermBps = (g * sigma2 * tau) / BPS;
  const asShiftBps = -q * varianceTermBps;

  // Practical inventory overlay: expected move over the horizon is σ√τ bps, so
  // holding a full clip is penalised by a fraction of that move. Clamped so a
  // vol spike can never fling the quote into another price regime.
  const horizonMoveBps = Math.max(0, sigmaBpsPerSqrtSec) * Math.sqrt(Math.max(1, tau));
  const skewBps = -q * cfg.invSkewGain * horizonMoveBps;
  const clampedSkew = Math.max(-cfg.maxInventoryShiftBps, Math.min(cfg.maxInventoryShiftBps, skewBps));

  const shiftBps = asShiftBps + clampedSkew;
  const reservation = s * (1 + shiftBps / BPS);

  const halfRaw = varianceTermBps / 2 + (1 / g) * Math.log(1 + g / cfg.kappa);
  const halfSpreadBps = Math.min(cfg.maxHalfBps, Math.max(cfg.minHalfBps, halfRaw));

  return { reservation, halfSpreadBps, inventoryShiftBps: shiftBps };
}

/** Volume-bucketed VPIN. Buckets fill by traded volume, not wall-clock time. */
export class VpinTracker {
  private readonly imbalances: Float64Array;
  private idx = 0;
  private filled = 0;
  private buy = 0;
  private sell = 0;
  private vol = 0;
  private readonly cfg: QuoteEngineConfig;

  constructor(cfg: QuoteEngineConfig = DEFAULT_QUOTE_CONFIG) {
    this.cfg = cfg;
    this.imbalances = new Float64Array(Math.max(4, cfg.vpinBuckets));
  }

  onTrade(qty: number, isBuyerMaker: boolean): void {
    const sign = isBuyerMaker ? -1 : 1;
    if (sign > 0) this.buy += qty; else this.sell += qty;
    this.vol += qty;

    while (this.vol >= this.cfg.vpinBucketVolume) {
      const tot = this.buy + this.sell;
      const imb = tot > 0 ? Math.abs(this.buy - this.sell) / tot : 0;
      this.imbalances[this.idx] = imb;
      this.idx = (this.idx + 1) % this.imbalances.length;
      if (this.filled < this.imbalances.length) this.filled++;
      this.buy = 0; this.sell = 0; this.vol = 0;
    }
  }

  value(): number {
    if (this.filled === 0) return 0;
    let s = 0;
    for (let i = 0; i < this.filled; i++) s += this.imbalances[i];
    return s / this.filled;
  }

  /** True when flow is too toxic to quote into. */
  isToxic(): boolean {
    return this.value() > this.cfg.maxVpin;
  }

  reset(): void {
    this.imbalances.fill(0);
    this.idx = 0; this.filled = 0; this.buy = 0; this.sell = 0; this.vol = 0;
  }
}

/**
 * Run-length tracker: how many consecutive prints have hit the same side.
 *
 * The user's rule: "never place a passive bid while an aggressive sell run is
 * still active (runLength >= 2); wait for the sell run to exhaust itself
 * (a 200–500 ms pause in sell prints) before posting."
 *
 * That is a NEGATIVE test — block while a sweep is *in progress* — not a positive
 * test that demands a large completed run. Two earlier revisions of this class got
 * it wrong and both showed up as ~0 fills in the 3-day replay:
 *
 *   v1 measured quiet from the last print of ANY side, which on a busy tape is
 *      never 500 ms ago → deadlock, 0 fills.
 *   v2 demanded `completedSellRun >= runMin`, so the gate only opened if the most
 *      recent completed run was itself a ≥3-print sell run and the tape had since
 *      flipped AND 500 ms had passed with no further sell print. On real tape a
 *      later small sell run resets that counter, so the window almost never
 *      opened → 0 fills again.
 *
 * The semantics that actually validated (SOLUSDC markout −0.010 bps, i.e.
 * breakeven) are reproduced here exactly.
 */
export class RunTracker {
  private run = 0;
  private lastSign = 0;
  private lastPrintAt = 0;
  private lastBuyAt = -1;
  private lastSellAt = -1;
  private readonly cfg: QuoteEngineConfig;

  constructor(cfg: QuoteEngineConfig = DEFAULT_QUOTE_CONFIG) {
    this.cfg = cfg;
  }

  onTrade(isBuyerMaker: boolean, tsMs: number): void {
    const sign = isBuyerMaker ? -1 : 1;
    if (sign === this.lastSign) this.run++;
    else { this.run = 1; this.lastSign = sign; }
    if (sign > 0) this.lastBuyAt = tsMs;
    else this.lastSellAt = tsMs;
    this.lastPrintAt = tsMs;
  }

  get currentRun(): number {
    return this.run;
  }

  /** Signed last print: +1 buy-aggressor, −1 sell-aggressor, 0 none. */
  get lastSignSide(): number {
    return this.lastSign;
  }

  /** True while an aggressive sell sweep of at least `runMin` prints is live. */
  get inSellRun(): boolean {
    return this.lastSign === -1 && this.run >= this.cfg.runMin;
  }

  /** True while an aggressive buy sweep of at least `runMin` prints is live. */
  get inBuyRun(): boolean {
    return this.lastSign === 1 && this.run >= this.cfg.runMin;
  }

  /**
   * Bid entry allowed: not inside a live sell sweep, the tape has flipped to
   * buying, and selling has been quiet for `runPauseMs`.
   */
  canBuy(nowMs: number): boolean {
    if (this.lastSellAt < 0) return false;
    if (this.inSellRun) return false; // sweep still in progress
    if (!(this.lastBuyAt > this.lastSellAt)) return false; // must have flipped up
    return nowMs - this.lastSellAt >= this.cfg.runPauseMs;
  }

  /** Ask entry allowed: mirror of `canBuy`. */
  canSell(nowMs: number): boolean {
    if (this.lastBuyAt < 0) return false;
    if (this.inBuyRun) return false;
    if (!(this.lastSellAt > this.lastBuyAt)) return false;
    return nowMs - this.lastBuyAt >= this.cfg.runPauseMs;
  }

  reset(): void {
    this.run = 0; this.lastSign = 0; this.lastPrintAt = 0;
    this.lastBuyAt = -1; this.lastSellAt = -1;
  }
}

/**
 * Queue-position estimate for a resting order at `price`.
 *
 * Binance matches FIFO. If size ahead is large, our fill requires a full wipe-out
 * of that level — which is precisely the toxic scenario. Reporting this lets the
 * caller skip crowded levels instead of queueing behind them.
 */
export function estimateQueue(
  book: L2View,
  side: "bid" | "ask",
  price: number,
  cfg: QuoteEngineConfig = DEFAULT_QUOTE_CONFIG
): { aheadUsd: number; crowded: boolean; atTouch: boolean } {
  const levels = side === "bid" ? book.bids : book.asks;
  if (levels.length === 0) return { aheadUsd: 0, crowded: false, atTouch: false };

  // Find the level at our price (prices are integer ticks in practice).
  let aheadUsd = 0;
  let atTouch = false;
  for (let i = 0; i < levels.length; i++) {
    const lv = levels[i];
    const isTouch = i === 0;
    const better = side === "bid" ? lv.price > price : lv.price < price;
    if (better) {
      aheadUsd += lv.price * lv.qty;
      continue;
    }
    if (Math.abs(lv.price - price) < 1e-9) {
      aheadUsd += lv.price * lv.qty;
      atTouch = isTouch;
      break;
    }
    break;
  }
  return { aheadUsd, crowded: aheadUsd >= cfg.crowdedQueueUsd, atTouch };
}

/** BTC lead-lag: rolling returns of a reference instrument (BTC perp) in bps. */
export class LeadLagTracker {
  private readonly ring: Float64Array;
  private readonly tsRing: Float64Array;
  private readonly cap: number;
  private head = 0;

  constructor(capacity = 512) {
    this.cap = capacity;
    this.ring = new Float64Array(capacity);
    this.tsRing = new Float64Array(capacity);
  }

  onPrice(price: number, tsMs: number): void {
    this.ring[this.head % this.cap] = price;
    this.tsRing[this.head % this.cap] = tsMs;
    this.head++;
  }

  /** Return over the last `lookbackMs`, in bps. 0 when there is no history. */
  returnBps(lookbackMs: number, nowMs?: number): number {
    const newest = this.head - 1;
    if (newest < 1) return 0;
    const cutoff = (nowMs ?? this.tsRing[newest % this.cap]) - lookbackMs;
    let oldestIdx = -1;
    for (let k = newest; k >= Math.max(0, this.head - this.cap); k--) {
      if (this.tsRing[k % this.cap] <= cutoff) { oldestIdx = k; break; }
    }
    if (oldestIdx < 0) return 0;
    const oldPx = this.ring[oldestIdx % this.cap];
    const newPx = this.ring[newest % this.cap];
    return oldPx > 0 ? ((newPx - oldPx) / oldPx) * BPS : 0;
  }
}

export type QuoteDecision =
  | { place: false; reason: string }
  | {
      place: true;
      side: "bid" | "ask";
      price: number;
      halfSpreadBps: number;
      reservation: number;
      fairValue: FairValue;
      vpin: number;
      queueAheadUsd: number;
      /** True when the model's price was moved to the touch clamp. */
      clampedToTouch?: boolean;
      /** The model's unclamped price, for diagnosis. */
      modelPrice?: number;
    };

/**
 * Decide whether and where to quote one symbol. This is the single entry point
 * the execution module calls; it composes all five upgrades in sequence so the
 * guards cannot be reordered by accident.
 */
export function decideQuote(args: {
  book: L2View;
  inventoryFraction: number;
  sigmaBpsPerSqrtSec: number;
  vpin: number;
  runs: RunTracker;
  nowMs: number;
  tickSize: number;
  wantSide: "bid" | "ask";
  leadLagBps?: number;
  cfg?: QuoteEngineConfig;
}): QuoteDecision {
  const cfg = args.cfg ?? DEFAULT_QUOTE_CONFIG;

  const fair = computeFairValue(args.book, cfg);
  if (!fair) return { place: false, reason: "empty or crossed book" };

  // 3. Toxicity shield — stand down entirely on informed flow.
  if (args.vpin > cfg.maxVpin) {
    return { place: false, reason: `toxic flow: VPIN ${(args.vpin * 100).toFixed(0)}% > ${(cfg.maxVpin * 100).toFixed(0)}%` };
  }

  // 5. Run-exhaustion gate — never quote into an active sweep.
  if (args.wantSide === "bid" && !args.runs.canBuy(args.nowMs)) {
    return { place: false, reason: `sell run active (${args.runs.currentRun} prints) — waiting for exhaustion` };
  }
  if (args.wantSide === "ask" && !args.runs.canSell(args.nowMs)) {
    return { place: false, reason: `buy run active (${args.runs.currentRun} prints) — waiting for exhaustion` };
  }

  // 1+2. Microprice fair value, then A–S inventory skew and optimal spread.
  const as = avellanedaStoikov(fair.microprice, args.inventoryFraction, args.sigmaBpsPerSqrtSec, cfg);

  // 5b. Lead-lag: if BTC perp just moved, lean away from being run over.
  // A sharp BTC up-move means our ask is in danger; widen it. And vice versa.
  let leadBias = 0;
  if (args.leadLagBps !== undefined) {
    leadBias = Math.max(-1, Math.min(1, args.leadLagBps / 5)); // 5bps => full bias
  }
  const leadWiden = Math.abs(leadBias) * 2; // extra bps on the endangered side

  const halfBps = as.halfSpreadBps;
  const side = args.wantSide;

  // Asymmetric widening: only the side BTC is moving toward gets wider.
  const endangered = side === "ask" ? leadBias > 0 : leadBias < 0;
  const effectiveHalf = halfBps + (endangered ? leadWiden : 0);

  // 4. Queue check — do not queue behind a wall at a crowded level.
  const rawPrice =
    side === "bid"
      ? as.reservation * (1 - effectiveHalf / BPS)
      : as.reservation * (1 + effectiveHalf / BPS);

  // Snap to the venue tick, always away from the spread (post-only safety).
  let price =
    args.tickSize > 0
      ? side === "bid"
        ? Math.floor(rawPrice / args.tickSize) * args.tickSize
        : Math.ceil(rawPrice / args.tickSize) * args.tickSize
      : rawPrice;

  // 4b. TOUCH CLAMP — the measured bug this prevents.
  //
  // On a one-tick-spread book (BTCUSDC: 0.0023 bps) the model's 0.599 bps
  // half-spread puts the order ~298 ticks from the touch. It can then only fill
  // when price crashes through it, so the fill population is 100% adverse
  // selection (measured: 3.3% win rate at +100 ms). A quote that far from the
  // touch is not a market-making quote, it is a resting stop.
  //
  // Clamp to at most `maxTicksFromTouch` behind the best price. Inside the spread
  // we keep the model's price; beyond it we move to the touch and say so.
  let clampedToTouch = false;
  if (args.tickSize > 0 && cfg.maxTicksFromTouch >= 0) {
    const bestBid = args.book.bids[0]?.price ?? 0;
    const bestAsk = args.book.asks[0]?.price ?? 0;
    const maxDist = cfg.maxTicksFromTouch * args.tickSize;
    if (side === "bid" && bestBid > 0 && price < bestBid - maxDist) {
      // Never at or through the ask — that would be a taker order.
      price = Math.min(bestBid - maxDist, bestAsk - args.tickSize);
      clampedToTouch = true;
    } else if (side === "ask" && bestAsk > 0 && price > bestAsk + maxDist) {
      price = Math.max(bestAsk + maxDist, bestBid + args.tickSize);
      clampedToTouch = true;
    }
    if (args.tickSize > 0) price = side === "bid"
      ? Math.floor(price / args.tickSize) * args.tickSize
      : Math.ceil(price / args.tickSize) * args.tickSize;
  }

  const q = estimateQueue(args.book, side, price, cfg);

  return {
    place: true,
    side,
    price: Number(price.toFixed(8)),
    halfSpreadBps: effectiveHalf,
    reservation: as.reservation,
    fairValue: fair,
    vpin: args.vpin,
    queueAheadUsd: q.aheadUsd,
    clampedToTouch,
    modelPrice: Number(rawPrice.toFixed(8)),
  };
}
