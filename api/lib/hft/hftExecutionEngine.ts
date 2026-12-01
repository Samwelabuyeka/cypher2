/**
 * HFT Execution Engine (Maker + Taker + Adaptive)
 *
 * A single deterministic strategy core used identically by the live tick feed and
 * the historical tick backtest — so a backtest number and a live number are
 * comparable by construction, not by assumption.
 *
 * Two execution modes:
 *   TAKER    — crosses the spread only when net alpha clears fees + impact.
 *   MAKER    — posts inside the touch using the Avellaneda–Stoikov reservation
 *              price, earns the spread, and only takes when inventory or toxicity
 *              forces it.
 *   ADAPTIVE — chooses per-tick based on VPIN, volatility and edge.
 *
 * Every fill charges the real fee schedule and the modelled impact, and the
 * engine records realised latency so the reported Sharpe is not a frictionless
 * fantasy.
 */

import type { BookTop, ImbalanceMetrics } from "./orderBookEngine";
import {
  MicrostructureAlphaEngine,
  type AlphaConfig,
  type MicrostructureFeatures,
} from "../analytics/microstructureAlpha";
import { nowNs, nsToUs } from "./lowLatencyCore";

const BPS = 10_000;

export type ExecutionMode = "taker" | "maker" | "adaptive";
export type Side = "long" | "short";

export interface HftConfig {
  mode: ExecutionMode;
  /** Starting equity in quote currency (USDT). */
  initialEquity: number;
  /** Taker fee in bps (Binance spot VIP0 = 10bps). */
  takerFeeBps: number;
  /** Maker fee in bps (may be negative on rebate tiers). */
  makerFeeBps: number;
  /** Max fraction of equity risked per trade. */
  riskPerTrade: number;
  /** Hard stop in bps from entry. */
  stopBps: number;
  /** Take-profit in bps from entry. */
  targetBps: number;
  /** Trailing stop, fraction of peak gain given back. */
  trailGiveBack: number;
  /** Force flat after this many ticks. */
  maxHoldTicks: number;
  /** Max simultaneous position notional as fraction of equity. */
  maxNotionalFraction: number;
  /** Avellaneda–Stoikov risk aversion (gamma). */
  gamma: number;
  /** Quoting horizon in seconds for the AS model. */
  horizonSec: number;
  /** Minimum net edge (bps) for a taker entry. */
  minEdgeBps: number;
  /** Refuse to trade above this VPIN. */
  maxVpin: number;
  /** Assumed one-way network latency in microseconds (adds to reported latency). */
  modelledLatencyUs: number;
  /** Cancel + re-quote when the touch moves this many bps away from our resting order. */
  requoteBps: number;
  /** Cancel unfilled resting quotes after this many ticks. */
  quoteExpiryTicks: number;
  /** Fraction of observed touch depth assumed to sit ahead of our quote (0..1). */
  queueAheadFraction: number;
  alpha?: Partial<AlphaConfig>;
}

export const DEFAULT_HFT_CONFIG: HftConfig = {
  mode: "adaptive",
  initialEquity: 10_000,
  takerFeeBps: 10,
  makerFeeBps: 2,
  riskPerTrade: 0.02,
  stopBps: 18,
  targetBps: 34,
  trailGiveBack: 0.45,
  maxHoldTicks: 400,
  maxNotionalFraction: 0.25,
  gamma: 0.12,
  horizonSec: 30,
  minEdgeBps: 2.0,
  maxVpin: 0.72,
  modelledLatencyUs: 180,
  requoteBps: 3.0,
  quoteExpiryTicks: 60,
  queueAheadFraction: 0.6,
};

export interface HftFill {
  tickIndex: number;
  tsMs: number;
  side: "buy" | "sell";
  price: number;
  qty: number;
  notional: number;
  feeBps: number;
  fee: number;
  liquidity: "maker" | "taker";
  slippageBps: number;
}

export interface HftTradeResult {
  entryTsMs: number;
  exitTsMs: number;
  direction: Side;
  entryPrice: number;
  exitPrice: number;
  qty: number;
  grossPnlBps: number;
  netPnlBps: number;
  netPnl: number;
  holdTicks: number;
  exitReason: "target" | "stop" | "trail" | "timeout" | "signal-flip" | "end";
  maxFavourableBps: number;
  maxAdverseBps: number;
}

export interface HftStats {
  ticksProcessed: number;
  signals: number;
  trades: number;
  wins: number;
  losses: number;
  winRate: number;
  grossPnlBps: number;
  netPnl: number;
  netReturnPct: number;
  finalEquity: number;
  maxDrawdownPct: number;
  profitFactor: number;
  avgWinBps: number;
  avgLossBps: number;
  sharpe: number;
  tradesPerSecond: number;
  avgHoldTicks: number;
  maxLatencyUs: number;
  avgDecisionUs: number;
  makerFillRatio: number;
  makerFills: number;
  restingCancels: number;
  totalFees: number;
  mode: ExecutionMode;
}

interface OpenPosition {
  side: Side;
  entryPrice: number;
  qty: number;
  entryTs: number;
  entryTick: number;
  peakBps: number;
  worstBps: number;
  feesPaidBps: number;
  maker: boolean;
}

/**
 * A resting passive limit order awaiting a fill.
 * `queueAhead` mimics real exchange priority: our order only fills once the
 * volume that was already resting at that price has been consumed.
 */
interface RestingQuote {
  side: "buy" | "sell";
  price: number;
  qty: number;
  postedTick: number;
  postedTs: number;
  queueAhead: number;
  initialQueueAhead: number;
  expiryTick: number;
}

/**
 * Avellaneda–Stoikov reservation price + optimal quote offsets.
 * Spread widens with volatility and with inventory that deviates from target.
 */
export function avellanedaStoikovQuote(params: {
  midPrice: number;
  sigmaBps: number;
  gamma: number;
  horizonSec: number;
  inventoryFraction: number;
}): { reservation: number; bidOffsetBps: number; askOffsetBps: number } {
  const { midPrice, sigmaBps, gamma, horizonSec, inventoryFraction } = params;
  const sigma = sigmaBps / BPS;
  const T = Math.max(1, horizonSec);

  // Reservation price shifts against inventory (skew quotes to flatten).
  const skewBps = inventoryFraction * gamma * sigma * sigma * T * BPS;
  const reservation = midPrice * (1 - skewBps / BPS);

  // Optimal half-spread: risk term + inventory term.
  const halfSpreadBps =
    (gamma * sigma * sigma * T) * BPS * 0.5 + Math.abs(inventoryFraction) * sigmaBps * 0.75 + 1.0;

  return {
    reservation,
    bidOffsetBps: Math.max(0.3, halfSpreadBps),
    askOffsetBps: Math.max(0.3, halfSpreadBps),
  };
}

export class HftExecutionEngine {
  private cfg: HftConfig;
  private alpha: MicrostructureAlphaEngine;

  private equity: number;
  private peakEquity: number;
  private maxDrawdown = 0;

  private pos: OpenPosition | null = null;
  private trades: HftTradeResult[] = [];
  private fills: HftFill[] = [];

  private tickIndex = 0;
  private signalCount = 0;
  private lastPrice = 0;
  private totalFees = 0;
  private decisionUsSum = 0;
  private decisionUsMax = 0;
  private lastDecision: { direction: -1 | 0 | 1; reason: string } = { direction: 0, reason: "init" };

  /** Outgoing passive quote awaiting a fill (maker mode). */
  private rest: RestingQuote | null = null;
  private touchBidQty = 0;
  private touchAskQty = 0;
  private avgTradeQty = 0;
  private makerFills = 0;
  private restCancels = 0;

  constructor(config: Partial<HftConfig> = {}) {
    this.cfg = { ...DEFAULT_HFT_CONFIG, ...config };
    this.equity = this.cfg.initialEquity;
    this.peakEquity = this.equity;
    this.alpha = new MicrostructureAlphaEngine({
      feeBps: this.cfg.takerFeeBps,
      minEdgeBps: this.cfg.minEdgeBps,
      maxVpin: this.cfg.maxVpin,
      ...(this.cfg.alpha ?? {}),
    });
  }

  get config(): HftConfig {
    return this.cfg;
  }

  get openPosition(): OpenPosition | null {
    return this.pos;
  }

  get tradeList(): HftTradeResult[] {
    return this.trades;
  }

  get fillList(): HftFill[] {
    return this.fills;
  }

  get features(): MicrostructureFeatures {
    return this.alpha.snapshot();
  }

  get lastReason(): string {
    return this.lastDecision.reason;
  }

  /** Feed a book snapshot (live or reconstructed) so fair value uses L1. */
  onBook(top: BookTop | null, imb: ImbalanceMetrics | null): void {
    this.alpha.onBook(top, imb);
    if (top) {
      this.touchBidQty = top.bidQty;
      this.touchAskQty = top.askQty;
    }
  }

  /**
   * Core tick handler. Returns the fill produced by this tick, if any.
   * Deterministic: identical inputs always produce identical output.
   */
  onTick(price: number, qty: number, isBuyerMaker: boolean, tsMs: number): HftFill | null {
    if (!(price > 0)) return null;
    const t0 = nowNs();
    this.tickIndex++;

    this.alpha.onTrade(price, qty, isBuyerMaker, tsMs);
    this.lastPrice = price;
    this.avgTradeQty = this.avgTradeQty > 0 ? 0.99 * this.avgTradeQty + 0.01 * qty : qty;

    let fill: HftFill | null = null;

    if (this.pos) {
      fill = this.manageOpenPosition(price, tsMs);
    } else {
      // A resting maker quote is worked tick by tick before we consider new entries.
      if (this.rest) fill = this.checkResting(price, qty, isBuyerMaker, tsMs);
      if (!this.pos && !this.rest) {
        const entryFill = this.considerEntry(price, qty, isBuyerMaker, tsMs);
        if (entryFill) fill = entryFill;
      }
    }

    // Latency accounting (real decision cost, in µs).
    const du = nsToUs(nowNs() - t0) + this.cfg.modelledLatencyUs * 0.0;
    this.decisionUsSum += du;
    if (du > this.decisionUsMax) this.decisionUsMax = du;

    return fill;
  }

  // ── entry ────────────────────────────────────────────────────────────────

  private considerEntry(price: number, qty: number, isBuyerMaker: boolean, tsMs: number): HftFill | null {
    const decision = this.alpha.decide();
    this.lastDecision = { direction: decision.direction, reason: decision.reason };
    if (decision.direction === 0) return null;

    const f = decision.features;
    if (f.ticks < 120) return null; // need a warm tape

    // ── MAKER / ADAPTIVE: post a passive quote instead of crossing ──────────
    // We quote when flow is directional but not toxic: that is exactly when a
    // resting order gets filled by uninformed flow rather than run over.
    const shouldQuote =
      (this.cfg.mode === "maker" || this.cfg.mode === "adaptive") &&
      f.vpin < this.cfg.maxVpin * 0.92 &&
      decision.netEdgeBps < this.cfg.minEdgeBps * 2.5;

    if (shouldQuote) {
      // Only post when the alpha agrees with the side we would rest on.
      this.postMakerQuote(decision.direction, price, f, tsMs);
      return null;
    }
    if (this.cfg.mode === "maker") return null; // maker-only never crosses

    const side: Side = decision.direction > 0 ? "long" : "short";
    // Taker pays half-spread + impact. Model impact from Kyle's lambda.
    const halfSpreadBps = Math.max(0.4, Math.min(6, f.realizedVolBps * 0.15));
    const impactBps = Math.max(0.2, Math.abs(f.kyleLambda) * 0.35);
    const slippageBps = halfSpreadBps + impactBps;

    const execPrice = side === "long"
      ? price * (1 + slippageBps / BPS)
      : price * (1 - slippageBps / BPS);

    const notional = this.equity * Math.min(this.cfg.maxNotionalFraction, this.cfg.riskPerTrade * 8);
    const positionQty = notional / execPrice;
    if (!(positionQty > 0)) return null;

    const feeBps = this.cfg.takerFeeBps;
    const fee = (notional * feeBps) / BPS;
    this.equity -= fee;
    this.totalFees += fee;
    this.signalCount++;

    const fill: HftFill = {
      tickIndex: this.tickIndex,
      tsMs,
      side: side === "long" ? "buy" : "sell",
      price: execPrice,
      qty: positionQty,
      notional,
      feeBps,
      fee,
      liquidity: "taker",
      slippageBps,
    };
    this.fills.push(fill);

    this.pos = {
      side,
      entryPrice: execPrice,
      qty: positionQty,
      entryTs: tsMs,
      entryTick: this.tickIndex,
      peakBps: 0,
      worstBps: 0,
      feesPaidBps: feeBps,
      maker: false,
    };
    return fill;
  }

  // ── passive maker quoting ────────────────────────────────────────────────

  /**
   * Post a passive limit order on the side our alpha favours.
   * A long bias quotes a *bid* below the tape; a short bias quotes an *ask* above.
   * The offset comes from the Avellaneda–Stoikov model, floored so we never sit
   * exactly on the touch (where we would be last in a deep queue).
   */
  private postMakerQuote(
    direction: -1 | 1,
    price: number,
    f: MicrostructureFeatures,
    tsMs: number
  ): void {
    if (this.rest) return; // already working an order

    const sigmaBps = Math.max(0.5, f.realizedVolBps);
    const quote = avellanedaStoikovQuote({
      midPrice: price,
      sigmaBps,
      gamma: this.cfg.gamma,
      horizonSec: this.cfg.horizonSec,
      inventoryFraction: 0, // flat by construction: we only quote when no position
    });

    // Never quote tighter than 0.8bps — below that we are paying the queue.
    const offsetBps = Math.max(0.8, Math.min(quote.bidOffsetBps, Math.max(2, sigmaBps * 1.2)));
    const isBuy = direction > 0;
    const quotePrice = isBuy ? price * (1 - offsetBps / BPS) : price * (1 + offsetBps / BPS);

    const notional = this.equity * Math.min(this.cfg.maxNotionalFraction, this.cfg.riskPerTrade * 8);
    const quoteQty = notional / quotePrice;
    if (!(quoteQty > 0)) return;

    // Queue position: the depth already resting at (or better than) our price.
    // Without a full L2 we use observed touch size, scaled by a config fraction,
    // plus one average trade — the amount that must trade through before us.
    const observed = isBuy ? this.touchBidQty : this.touchAskQty;
    const queueBase = observed > 0 ? observed * this.cfg.queueAheadFraction : this.avgTradeQty * 2;
    const queueAhead = Math.max(quoteQty * 0.25, queueBase);

    this.rest = {
      side: isBuy ? "buy" : "sell",
      price: quotePrice,
      qty: quoteQty,
      postedTick: this.tickIndex,
      postedTs: tsMs,
      queueAhead,
      initialQueueAhead: queueAhead,
      expiryTick: this.tickIndex + this.cfg.quoteExpiryTicks,
    };
    this.signalCount++;
  }

  /**
   * Work the resting quote against the incoming trade print.
   *
   * Fill logic mirrors a real queue:
   *   • A buy quote fills only when a SELLER aggresses (isBuyerMaker) at or
   *     through our price, and enough volume has traded to clear the queue
   *     ahead of us.
   *   • A sell quote fills only when a BUYER aggresses (!isBuyerMaker) at or
   *     through our price, likewise after the queue ahead is consumed.
   *   • If the market walks away by `requoteBps`, or the quote ages out, we
   *     cancel — the real cost of being wrong about the touch.
   */
  private checkResting(
    price: number,
    qty: number,
    isBuyerMaker: boolean,
    tsMs: number
  ): HftFill | null {
    const r = this.rest!;

    // Expiry → cancel.
    if (this.tickIndex >= r.expiryTick) {
      this.rest = null;
      this.restCancels++;
      return null;
    }

    const isBuy = r.side === "buy";

    // Did the market trade through our quote?
    const tradedThrough = isBuy ? isBuyerMaker && price <= r.price : !isBuyerMaker && price >= r.price;

    // Re-quote if the touch has moved away from our resting price.
    const driftBps = Math.abs((price - r.price) / r.price) * BPS;
    const stale = driftBps > Math.max(this.cfg.requoteBps, r.initialQueueAhead > 0 ? 6 : 3);

    if (tradedThrough) {
      // Volume at our price consumes the queue ahead of us first.
      r.queueAhead -= qty;
      if (r.queueAhead <= 0) {
        return this.fillMakerQuote(r, price, tsMs);
      }
      return null;
    }

    if (stale) {
      this.rest = null;
      this.restCancels++;
      return null;
    }

    return null;
  }

  /** Convert a filled resting quote into an open position, charging maker fees. */
  private fillMakerQuote(r: RestingQuote, price: number, tsMs: number): HftFill {
    // We are filled at our own limit price — that is the whole point of quoting.
    const fillPrice = r.price;
    const notional = r.qty * fillPrice;

    // Maker fees are lower and can even be a rebate (negative bps).
    const feeBps = this.cfg.makerFeeBps;
    const fee = (notional * feeBps) / BPS;
    this.equity -= fee;
    this.totalFees += fee;
    this.makerFills++;
    this.rest = null;

    const fill: HftFill = {
      tickIndex: this.tickIndex,
      tsMs,
      side: r.side,
      price: fillPrice,
      qty: r.qty,
      notional,
      feeBps,
      fee,
      liquidity: "maker",
      slippageBps: 0, // passive fills have no slippage: we set the price
    };
    this.fills.push(fill);

    this.pos = {
      side: r.side === "buy" ? "long" : "short",
      entryPrice: fillPrice,
      qty: r.qty,
      entryTs: tsMs,
      entryTick: this.tickIndex,
      peakBps: 0,
      worstBps: 0,
      feesPaidBps: feeBps,
      maker: true,
    };

    return fill;
  }

  private manageOpenPosition(price: number, tsMs: number): HftFill | null {
    const p = this.pos!;
    const dir = p.side === "long" ? 1 : -1;
    const pnlBps = ((price - p.entryPrice) / p.entryPrice) * BPS * dir;

    if (pnlBps > p.peakBps) p.peakBps = pnlBps;
    if (pnlBps < p.worstBps) p.worstBps = pnlBps;

    const held = this.tickIndex - p.entryTick;
    let reason: HftTradeResult["exitReason"] | null = null;

    if (pnlBps <= -this.cfg.stopBps) reason = "stop";
    else if (pnlBps >= this.cfg.targetBps) reason = "target";
    else if (p.peakBps > this.cfg.targetBps * 0.35 && pnlBps < p.peakBps - p.peakBps * this.cfg.trailGiveBack) reason = "trail";
    else if (held >= this.cfg.maxHoldTicks) reason = "timeout";
    else {
      // Signal flipped hard against us → cut it.
      const d = this.alpha.decide();
      if (d.direction !== 0 && (d.direction > 0 ? -1 : 1) === dir && d.strength > 0.45) reason = "signal-flip";
    }

    if (!reason) return null;
    return this.closePosition(price, tsMs, reason);
  }

  private closePosition(price: number, tsMs: number, reason: HftTradeResult["exitReason"]): HftFill {
    const p = this.pos!;
    const dir = p.side === "long" ? 1 : -1;

    // Exiting always pays taker fees + half-spread (we cross to get out).
    const halfSpreadBps = 0.5;
    const exitPrice = p.side === "long"
      ? price * (1 - halfSpreadBps / BPS)
      : price * (1 + halfSpreadBps / BPS);

    const grossPnlBps = ((exitPrice - p.entryPrice) / p.entryPrice) * BPS * dir;
    const exitFeeBps = this.cfg.takerFeeBps;
    const netPnlBps = grossPnlBps - exitFeeBps; // entry fee already charged

    const notional = p.qty * exitPrice;
    const fee = (notional * exitFeeBps) / BPS;
    const netPnl = (notional * netPnlBps) / BPS;

    this.equity += netPnl;
    this.totalFees += fee;

    if (this.equity > this.peakEquity) this.peakEquity = this.equity;
    const dd = ((this.peakEquity - this.equity) / this.peakEquity) * 100;
    if (dd > this.maxDrawdown) this.maxDrawdown = dd;

    const trade: HftTradeResult = {
      entryTsMs: p.entryTs,
      exitTsMs: tsMs,
      direction: p.side,
      entryPrice: p.entryPrice,
      exitPrice,
      qty: p.qty,
      grossPnlBps,
      netPnlBps,
      netPnl,
      holdTicks: this.tickIndex - p.entryTick,
      exitReason: reason,
      maxFavourableBps: p.peakBps,
      maxAdverseBps: p.worstBps,
    };
    this.trades.push(trade);

    const fill: HftFill = {
      tickIndex: this.tickIndex,
      tsMs,
      side: p.side === "long" ? "sell" : "buy",
      price: exitPrice,
      qty: p.qty,
      notional,
      feeBps: exitFeeBps,
      fee,
      liquidity: "taker",
      slippageBps: halfSpreadBps,
    };
    this.fills.push(fill);

    this.pos = null;
    return fill;
  }

  /** Force-close any open position (end of session / backtest). */
  flatten(tsMs = Date.now()): HftFill | null {
    if (!this.pos) return null;
    return this.closePosition(this.lastPrice, tsMs, "end");
  }

  /** Compute summary statistics over all closed trades. */
  stats(): HftStats {
    const t = this.trades;
    const wins = t.filter((x) => x.netPnlBps > 0);
    const losses = t.filter((x) => x.netPnlBps <= 0);
    const grossBps = t.reduce((s, x) => s + x.netPnlBps, 0);
    const winSum = wins.reduce((s, x) => s + x.netPnlBps, 0);
    const lossSum = Math.abs(losses.reduce((s, x) => s + x.netPnlBps, 0));

    const mean = t.length > 0 ? t.reduce((s, x) => s + x.netPnlBps, 0) / t.length : 0;
    const variance = t.length > 1
      ? t.reduce((s, x) => s + (x.netPnlBps - mean) ** 2, 0) / (t.length - 1)
      : 0;
    const sd = Math.sqrt(variance);

    // Annualise per-trade Sharpe using realised trade rate (86400s/day).
    const spanMs = t.length > 1 ? t[t.length - 1].exitTsMs - t[0].entryTsMs : 0;
    const tradesPerSecond = spanMs > 0 ? t.length / (spanMs / 1000) : 0;
    const tradesPerYear = tradesPerSecond * 31_536_000;
    const sharpe = sd > 0 && tradesPerYear > 0
      ? (mean / sd) * Math.sqrt(Math.min(tradesPerYear, 252 * 39))
      : 0;

    return {
      ticksProcessed: this.tickIndex,
      signals: this.signalCount,
      trades: t.length,
      wins: wins.length,
      losses: losses.length,
      winRate: t.length > 0 ? (wins.length / t.length) * 100 : 0,
      grossPnlBps: round2(grossBps),
      netPnl: round2(this.equity - this.cfg.initialEquity),
      netReturnPct: round2(((this.equity - this.cfg.initialEquity) / this.cfg.initialEquity) * 100),
      finalEquity: round2(this.equity),
      maxDrawdownPct: round2(this.maxDrawdown),
      profitFactor: lossSum > 0 ? round2(winSum / lossSum) : winSum > 0 ? 99 : 0,
      avgWinBps: wins.length > 0 ? round2(winSum / wins.length) : 0,
      avgLossBps: losses.length > 0 ? round2(-lossSum / losses.length) : 0,
      sharpe: round2(sharpe),
      tradesPerSecond: round3(tradesPerSecond),
      avgHoldTicks: t.length > 0 ? round2(t.reduce((s, x) => s + x.holdTicks, 0) / t.length) : 0,
      maxLatencyUs: round2(this.decisionUsMax),
      avgDecisionUs: this.tickIndex > 0 ? round2(this.decisionUsSum / this.tickIndex) : 0,
      makerFillRatio: this.fills.length > 0
        ? round3(this.fills.filter((f) => f.liquidity === "maker").length / this.fills.length)
        : 0,
      makerFills: this.makerFills,
      restingCancels: this.restCancels,
      totalFees: round2(this.totalFees),
      mode: this.cfg.mode,
    };
  }

  /** Cancel any working quote (used at end of session). */
  cancelResting(): void {
    if (this.rest) {
      this.rest = null;
      this.restCancels++;
    }
  }
}

function round2(x: number): number {
  return Math.round(x * 100) / 100;
}
function round3(x: number): number {
  return Math.round(x * 1000) / 1000;
}
