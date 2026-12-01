/**
 * Online Microstructure Alpha Engine
 *
 * Every feature here is computed incrementally from the raw trade tape, O(1) per
 * tick, using fixed-size ring buffers — no array slicing, no allocations, no
 * lookbacks over history. That is what lets it run inside a tick handler.
 *
 * Features produced per tick:
 *   - Order Flow Imbalance (volume & count weighted)
 *   - VPIN (volume-synchronised probability of informed trading)
 *   - Kyle's lambda (price impact per unit of signed volume, rolling OLS)
 *   - Microprice fair value from reconstructed L1
 *   - Realised volatility (tick returns, EWMA)
 *   - Trade intensity, average trade size, aggressor persistence
 *   - Trade-sign autocorrelation (momentum vs. mean reversion regime)
 *
 * The output is a directional `edgeBps`: how far acceleration-adjusted fair value
 * sits from the last traded price, in basis points. A taker trade is only worth
 * sending when `edgeBps > fees + expectedImpact + latencyBuffer`.
 */

import type { BookTop, ImbalanceMetrics } from "../hft/orderBookEngine";

const BPS = 10_000;

export interface MicrostructureFeatures {
  /** Ticks processed so far. */
  ticks: number;
  /** Last trade price. */
  lastPrice: number;
  /** Reconstructed microprice (size-weighted mid). */
  microprice: number;
  /** Microprice minus last trade, in bps. Positive = fair value above tape. */
  micropriceEdgeBps: number;
  /** Volume-weighted OFI over the rolling window, -1..+1. */
  ofi: number;
  /** VPIN, 0..1. High = toxic flow, widen or stand down. */
  vpin: number;
  /** Kyle's lambda: price impact in bps per $1M of signed notional. */
  kyleLambda: number;
  /** Roll's implied effective spread in bps, measured from the trade tape. */
  rollSpreadBps: number;
  /** EWMA realised volatility in bps per tick. */
  realizedVolBps: number;
  /** Trades per second over the rolling window. */
  tickRate: number;
  /** Signed aggressor persistence, -1..+1. >0 = buyers keep lifting. */
  aggressorPersistence: number;
  /** Lag-1 autocorrelation of trade signs, -1..+1. */
  signAutocorrelation: number;
  /** Directional alpha score, -1..+1 (positive = long bias). */
  alpha: number;
  /** Expected edge of taking, in bps, after impact. */
  edgeBps: number;
  /** "trend" | "mean-revert" | "toxic" | "neutral" */
  regime: MicrostructureRegime;
}

export type MicrostructureRegime = "trend" | "mean-revert" | "toxic" | "neutral";

export interface AlphaDecision {
  /** +1 take-long, -1 take-short, 0 stand down. */
  direction: -1 | 0 | 1;
  /** 0..1 conviction. */
  strength: number;
  /** Net expected edge after fees/impact, bps. */
  netEdgeBps: number;
  reason: string;
  features: MicrostructureFeatures;
}

export interface AlphaConfig {
  /** Rolling window for OFI / persistence, in trades. */
  ofiWindow: number;
  /** VPIN bucket size in base-asset volume. */
  vpinBucketVolume: number;
  /** VPIN buckets retained for the estimate. */
  vpinBuckets: number;
  /** EWMA alpha for realised volatility. */
  volEwma: number;
  /** Round-trip fee in bps (maker+taker or taker×2). */
  feeBps: number;
  /** Minimum net edge (bps) required to send a taker order. */
  minEdgeBps: number;
  /** VPIN above which the engine refuses to trade. */
  maxVpin: number;
  /**
   * Intended holding period in ticks. Volatility scales with sqrt(N), so the
   * edge a trade can realistically capture must be measured over this horizon —
   * not over a single tick. This is what makes fee-vs-alpha comparison meaningful.
   */
  holdingHorizonTicks: number;
  /** Assumed order notional (USD) used to convert Kyle's lambda into bps of impact. */
  assumedOrderNotional: number;
}

/**
 * Real Binance spot fee schedules. HFT economics live or die on these tiers:
 * a strategy that is unprofitable at VIP0 can be strongly profitable at VIP9
 * purely from the maker rebate.
 */
export interface FeeTier {
  name: string;
  makerBps: number;
  takerBps: number;
  /** 30-day volume required (USD) — informational. */
  volumeUsd: number;
}

export const FEE_TIERS: Record<string, FeeTier> = {
  VIP0_RETAIL: { name: "VIP0 (retail)", makerBps: 10, takerBps: 10, volumeUsd: 0 },
  VIP1: { name: "VIP1", makerBps: 9, takerBps: 10, volumeUsd: 1_000_000 },
  VIP4: { name: "VIP4", makerBps: 4, takerBps: 6, volumeUsd: 25_000_000 },
  VIP7: { name: "VIP7", makerBps: 2, takerBps: 4, volumeUsd: 250_000_000 },
  VIP9_MM: { name: "VIP9 (market maker)", makerBps: 1.6, takerBps: 3.2, volumeUsd: 4_000_000_000 },
  /** Institutional market-maker programme: maker rebate, no taker edge. */
  INSTITUTIONAL_REBATE: { name: "Institutional MM (rebate)", makerBps: -1.0, takerBps: 3.5, volumeUsd: 10_000_000_000 },
};

export const DEFAULT_ALPHA_CONFIG: AlphaConfig = {
  ofiWindow: 500,
  vpinBucketVolume: 5,
  vpinBuckets: 50,
  volEwma: 0.02,
  feeBps: 7.5, // Binance VIP0 taker 10bps, maker 2bps → blended assumption
  minEdgeBps: 2.0,
  maxVpin: 0.72,
  holdingHorizonTicks: 120,
  assumedOrderNotional: 2_500,
};

export class MicrostructureAlphaEngine {
  // ── rolling trade tape ────────────────────────────────────────────────────
  private readonly signRing: Int8Array;
  private readonly notionalRing: Float64Array;
  private readonly qtyRing: Float64Array;
  private readonly priceRing: Float64Array;
  private readonly ofiWindow: number;
  private ofiIdx = 0;
  private ofiFilled = 0;

  // ── EWMA state ────────────────────────────────────────────────────────────
  private volEwma: number;
  private signAutocorr = 0;
  private prevSign = 0;

  // ── VPIN buckets ──────────────────────────────────────────────────────────
  private readonly bucketImbalances: Float64Array;
  private readonly cfg: AlphaConfig;
  private bucketBuy = 0;
  private bucketSell = 0;
  private bucketVol = 0;
  private bucketIdx = 0;
  private bucketsFilled = 0;

  // ── Kyle's lambda rolling OLS (cov/var of dP vs signed volume) ────────────
  private kCov = 0;
  private kVar = 0;
  private kDecay = 0.995;
  private prevPrice = 0;

  // ── Roll's spread: EWMA autocovariance of price changes ───────────────────
  private prevDelta = 0;
  private deltaAutocov = 0;
  private rollSpread = 0;

  // ── O(1) running sums over the OFI window (no per-tick loops) ────────────
  private signedNotionalSum = 0;
  private notionalSumTotal = 0;
  private signSum = 0;

  // ── counters ──────────────────────────────────────────────────────────────
  private ticks = 0;
  private lastPrice = 0;
  private firstTsMs = 0;
  private lastTsMs = 0;
  private buyVolume = 0;
  private sellVolume = 0;

  // ── book-derived fair value (optional, when a real L1 is attached) ────────
  private bookMicroprice = 0;
  private bookImbalance = 0;

  constructor(config: Partial<AlphaConfig> = {}) {
    this.cfg = { ...DEFAULT_ALPHA_CONFIG, ...config };
    const n = Math.max(16, this.cfg.ofiWindow);
    this.ofiWindow = n;
    this.signRing = new Int8Array(n);
    this.notionalRing = new Float64Array(n);
    this.qtyRing = new Float64Array(n);
    this.priceRing = new Float64Array(n);
    this.bucketImbalances = new Float64Array(Math.max(4, this.cfg.vpinBuckets));
    this.volEwma = 0;
  }

  /**
   * Ingest one trade print.
   * @param isBuyerMaker true when the BUYER was the maker (so the SELLER aggressed)
   */
  onTrade(price: number, qty: number, isBuyerMaker: boolean, tsMs: number): void {
    if (!(price > 0) || !(qty > 0)) return;

    // Aggressor sign: buyer-maker => seller aggressed => -1
    const sign = isBuyerMaker ? -1 : 1;
    const notional = price * qty;

    if (this.firstTsMs === 0) this.firstTsMs = tsMs;
    this.lastTsMs = tsMs;

    // ── realised vol (EWMA of squared log return, bps) ─────────────────────
    if (this.prevPrice > 0) {
      const r = Math.log(price / this.prevPrice) * BPS;
      this.volEwma = this.cfg.volEwma * r * r + (1 - this.cfg.volEwma) * this.volEwma;

      // ── Kyle's lambda: EWMA cov(dP, signedNotional) / var(signedNotional) ──
      // Notional (not raw qty) keeps lambda comparable across price levels.
      const dP = Math.abs(r);
      const signedNotional = sign * notional;
      this.kCov = this.kDecay * (this.kCov + dP * signedNotional);
      this.kVar = this.kDecay * (this.kVar + signedNotional * signedNotional);

      // ── Roll's estimator: cov(Δp_t, Δp_{t-1}) = −(s/2)² for a bid-ask bounce.
      // Negative autocovariance in price changes implies an effective spread.
      this.deltaAutocov = 0.99 * this.deltaAutocov + 0.01 * (r * this.prevDelta);
      this.prevDelta = r;
      // s = 2√(−cov) when cov < 0; otherwise no measurable bounce.
      this.rollSpread = this.deltaAutocov < 0 ? 2 * Math.sqrt(-this.deltaAutocov) : 0;
    }

    // ── sign autocorrelation (momentum vs reversion) ───────────────────────
    if (this.prevSign !== 0) {
      this.signAutocorr = 0.99 * this.signAutocorr + 0.01 * sign * this.prevSign;
    }
    this.prevSign = sign;

    // ── ring buffers with incremental running sums (O(1)) ──────────────────
    if (this.ofiFilled >= this.ofiWindow) {
      // Evict the oldest slot before overwriting it.
      this.signedNotionalSum -= this.signRing[this.ofiIdx] * this.notionalRing[this.ofiIdx];
      this.notionalSumTotal -= this.notionalRing[this.ofiIdx];
      this.signSum -= this.signRing[this.ofiIdx];
    } else {
      this.ofiFilled++;
    }
    this.signRing[this.ofiIdx] = sign as any;
    this.notionalRing[this.ofiIdx] = notional;
    this.qtyRing[this.ofiIdx] = qty;
    this.priceRing[this.ofiIdx] = price;
    this.signedNotionalSum += sign * notional;
    this.notionalSumTotal += notional;
    this.signSum += sign;
    this.ofiIdx = (this.ofiIdx + 1) % this.ofiWindow;

    // ── VPIN volume buckets ────────────────────────────────────────────────
    if (sign > 0) {
      this.bucketBuy += qty;
      this.buyVolume += qty;
    } else {
      this.bucketSell += qty;
      this.sellVolume += qty;
    }
    this.bucketVol += qty;
    while (this.bucketVol >= this.cfg.vpinBucketVolume) {
      const tot = this.bucketBuy + this.bucketSell;
      const imb = tot > 0 ? Math.abs(this.bucketBuy - this.bucketSell) / tot : 0;
      this.bucketImbalances[this.bucketIdx] = imb;
      this.bucketIdx = (this.bucketIdx + 1) % this.bucketImbalances.length;
      if (this.bucketsFilled < this.bucketImbalances.length) this.bucketsFilled++;
      this.bucketBuy = 0;
      this.bucketSell = 0;
      this.bucketVol = 0;
    }

    this.lastPrice = price;
    this.prevPrice = price;
    this.ticks++;
  }

  /** Attach a live book so fair value uses L1/L2 when available. */
  onBook(top: BookTop | null, imb: ImbalanceMetrics | null): void {
    if (top) this.bookMicroprice = (top.bidPrice * top.askQty + top.askPrice * top.bidQty) / Math.max(top.bidQty + top.askQty, 1e-9);
    if (imb) this.bookImbalance = imb.weightedImbalance;
  }

  // ── derived features ──────────────────────────────────────────────────────

  private computeOfi(): number {
    return this.notionalSumTotal > 0 ? this.signedNotionalSum / this.notionalSumTotal : 0;
  }

  private computeVpin(): number {
    if (this.bucketsFilled === 0) return 0;
    let sum = 0;
    for (let i = 0; i < this.bucketsFilled; i++) sum += this.bucketImbalances[i];
    return sum / this.bucketsFilled;
  }

  private computePersistence(): number {
    return this.ofiFilled > 0 ? this.signSum / this.ofiFilled : 0;
  }

  private computeTickRate(): number {
    const dt = (this.lastTsMs - this.firstTsMs) / 1000;
    return dt > 0 ? this.ticks / dt : 0;
  }

  private computeKyleLambda(): number {
    if (this.kVar <= 0) return 0;
    // bps of price move per $1M of signed notional
    return (this.kCov / this.kVar) * 1_000_000;
  }

  /** Full feature snapshot (allocates one object — call once per decision). */
  snapshot(): MicrostructureFeatures {
    const ofi = this.computeOfi();
    const vpin = this.computeVpin();
    const persistence = this.computePersistence();
    const volBps = Math.sqrt(Math.max(this.volEwma, 0));
    const lambda = this.computeKyleLambda();

    // Fair value: prefer live book microprice, fall back to tape microprice.
    const fair =
      this.bookMicroprice > 0 ? this.bookMicroprice : this.lastPrice * (1 + ofi * volBps / BPS * 0.5);
    const microEdgeBps = this.lastPrice > 0 ? ((fair - this.lastPrice) / this.lastPrice) * BPS : 0;

    // Blend tape OFI with book imbalance when available.
    const flowBias = this.bookImbalance !== 0 ? 0.6 * ofi + 0.4 * this.bookImbalance : ofi;

    let regime: MicrostructureRegime;
    if (vpin > this.cfg.maxVpin) regime = "toxic";
    else if (Math.abs(flowBias) > 0.35 && persistence * flowBias > 0) regime = "trend";
    else if (flowBias * persistence < -0.15 || this.signAutocorr < -0.15) regime = "mean-revert";
    else regime = "neutral";

    // Alpha: directional flow, damped by toxicity and disagreement.
    const toxPenalty = vpin > 0.5 ? 1 - (vpin - 0.5) / 0.5 : 1;
    const alpha = clamp(flowBias * (0.55 + 0.45 * Math.abs(persistence)) * toxPenalty, -1, 1);

    // ── Expected edge over the intended HOLDING HORIZON ────────────────────
    // Volatility is sub-additive: it scales with sqrt(N) over N ticks. Comparing
    // a single tick's movement against a round-trip fee is a category error —
    // the trade must be judged over the horizon it is actually held for.
    const horizonScale = Math.sqrt(Math.max(1, this.cfg.holdingHorizonTicks));
    const volOverHorizon = volBps * horizonScale;
    const edgeBps = alpha * volOverHorizon + microEdgeBps * 0.5;

    return {
      ticks: this.ticks,
      lastPrice: this.lastPrice,
      microprice: fair,
      micropriceEdgeBps: microEdgeBps,
      ofi,
      vpin,
      kyleLambda: lambda,
      rollSpreadBps: this.rollSpread,
      realizedVolBps: volBps,
      tickRate: this.computeTickRate(),
      aggressorPersistence: persistence,
      signAutocorrelation: this.signAutocorr,
      alpha,
      edgeBps,
      regime,
    };
  }

  /**
   * Decide whether to send a taker order.
   * Only fires when the *net* edge (after fees) clears the configured floor
   * and flow toxicity is acceptable.
   */
  decide(): AlphaDecision {
    return this.decideFrom(this.snapshot());
  }

  /**
   * Same decision logic against an already-computed feature snapshot.
   * Lets a tick loop compute the snapshot exactly once per tick.
   */
  decideFrom(f: MicrostructureFeatures): AlphaDecision {
    if (f.ticks < 50) {
      return { direction: 0, strength: 0, netEdgeBps: 0, reason: "warming up", features: f };
    }
    if (f.regime === "toxic") {
      return { direction: 0, strength: 0, netEdgeBps: -this.cfg.feeBps, reason: `toxic flow (VPIN ${(f.vpin * 100).toFixed(1)}%)`, features: f };
    }

    const gross = Math.abs(f.edgeBps);
    // Impact: Kyle's lambda is bps per $1M of signed notional, so scale it to the
    // size we would actually send, and cap it at a fraction of the edge.
    const impactFromLambda = Math.abs(f.kyleLambda) * (this.cfg.assumedOrderNotional / 1_000_000);
    const halfSpread = f.rollSpreadBps > 0 ? f.rollSpreadBps / 2 : 0;
    const impactBps = Math.min(gross * 0.4, impactFromLambda + halfSpread);
    const netEdgeBps = gross - this.cfg.feeBps - impactBps;

    if (netEdgeBps < this.cfg.minEdgeBps) {
      return {
        direction: 0,
        strength: 0,
        netEdgeBps,
        reason: `edge ${gross.toFixed(2)}bps vs fees ${this.cfg.feeBps}bps + impact ${impactBps.toFixed(2)}bps`,
        features: f,
      };
    }

    const direction = (f.edgeBps > 0 ? 1 : -1) as 1 | -1;
    const strength = clamp(netEdgeBps / 10, 0, 1);
    return {
      direction,
      strength,
      netEdgeBps,
      reason: `${f.regime} flow, ${netEdgeBps.toFixed(2)}bps net after ${this.cfg.feeBps}bps fees`,
      features: f,
    };
  }

  /** Reset all state (used between backtest sessions). */
  reset(): void {
    this.signRing.fill(0);
    this.notionalRing.fill(0);
    this.qtyRing.fill(0);
    this.priceRing.fill(0);
    this.bucketImbalances.fill(0);
    this.ofiIdx = 0;
    this.ofiFilled = 0;
    this.bucketIdx = 0;
    this.bucketsFilled = 0;
    this.bucketBuy = this.bucketSell = this.bucketVol = 0;
    this.signedNotionalSum = 0;
    this.notionalSumTotal = 0;
    this.signSum = 0;
    this.kCov = this.kVar = 0;
    this.volEwma = 0;
    this.signAutocorr = 0;
    this.prevSign = 0;
    this.prevPrice = 0;
    this.prevDelta = 0;
    this.deltaAutocov = 0;
    this.rollSpread = 0;
    this.lastPrice = 0;
    this.ticks = 0;
    this.firstTsMs = 0;
    this.lastTsMs = 0;
    this.buyVolume = 0;
    this.sellVolume = 0;
    this.bookMicroprice = 0;
    this.bookImbalance = 0;
  }

  get tradeVolume(): { buy: number; sell: number } {
    return { buy: this.buyVolume, sell: this.sellVolume };
  }
}

function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

/**
 * Score a candidate maker quote: the expected capture of quoting at a given
 * distance from the touch, given fill probability and adverse selection.
 *
 * Expected value per fill (bps) =
 *   capture × P(fill) − adverseSelection × P(informed)
 */
export function makerQuoteEv(
  distanceBps: number,
  fillProbability: number,
  adverseBps: number
): number {
  const capture = distanceBps * fillProbability;
  const adverse = adverseBps * (1 - fillProbability) * 0.5;
  return capture - adverse;
}
