/**
 * L2/L3 Order Book Reconstruction Engine
 *
 * Rebuilds and maintains a live limit order book from exchange depth deltas
 * and bookTicker streams, and derives the microstructure features that a
 * latency-sensitive strategy actually trades on:
 *
 *   - microprice / depth-weighted mid
 *   - order book imbalance (multi-level, distance weighted)
 *   - weighted mid vs. naive mid (adverse-selection signal)
 *   - queue position estimation for resting orders
 *   - effective spread, book slope, and elasticity
 *
 * All price levels are stored in flat typed arrays so that updates are O(levels)
 * with no object churn. The engine is deterministic: replaying the same snapshot
 * + delta sequence always produces byte-identical state.
 */

export interface BookLevel {
  price: number;
  quantity: number;
}

export interface BookSnapshot {
  bids: BookLevel[];
  asks: BookLevel[];
  lastUpdateId: number;
  timestamp: number;
}

export interface BookTop {
  bidPrice: number;
  bidQty: number;
  askPrice: number;
  askQty: number;
  midPrice: number;
  spread: number;
  spreadBps: number;
}

export interface ImbalanceMetrics {
  /** (bidQty - askQty) / (bidQty + askQty) over N levels. -1..+1 */
  imbalance: number;
  /** Distance-weighted imbalance: closer levels dominate. -1..+1 */
  weightedImbalance: number;
  /** Microprice-based fair value (size-weighted mid). */
  microprice: number;
  /** Offset between microprice and naive mid, in basis points. */
  micropriceEdgeBps: number;
  /** Total quantity resting on both sides within N levels. */
  totalBidQty: number;
  totalAskQty: number;
  /** Book slope: how fast liquidity decays with distance from mid. */
  bidSlope: number;
  askSlope: number;
}

export interface QueueEstimate {
  /** Signed quantity ahead of a hypothetical new order at that price. */
  aheadQty: number;
  /** Probability the resting order fills before being cancelled/adversely moved. */
  fillProbability: number;
}

const BPS = 10_000;

export class OrderBookEngine {
  private bidPrices: Float64Array;
  private bidQtys: Float64Array;
  private askPrices: Float64Array;
  private askQtys: Float64Array;
  private bidCount = 0;
  private askCount = 0;
  private lastUpdateId = 0;
  private lastTop: BookTop | null = null;
  private topChanges = 0;

  /** Rolling count of book updates applied (for rate reporting). */
  updatesApplied = 0;
  /** Rolling count of rejected/stale deltas. */
  updatesRejected = 0;

  constructor(private readonly maxLevels = 512) {
    this.bidPrices = new Float64Array(maxLevels);
    this.bidQtys = new Float64Array(maxLevels);
    this.askPrices = new Float64Array(maxLevels);
    this.askQtys = new Float64Array(maxLevels);
  }

  get depth(): { bids: number; asks: number } {
    return { bids: this.bidCount, asks: this.askCount };
  }

  get updateId(): number {
    return this.lastUpdateId;
  }

  /** Replace the entire book with a REST snapshot. */
  loadSnapshot(snap: BookSnapshot): void {
    this.bidCount = Math.min(snap.bids.length, this.maxLevels);
    this.askCount = Math.min(snap.asks.length, this.maxLevels);
    // Bids arrive best-first descending; asks ascending.
    for (let i = 0; i < this.bidCount; i++) {
      this.bidPrices[i] = snap.bids[i].price;
      this.bidQtys[i] = snap.bids[i].quantity;
    }
    for (let i = 0; i < this.askCount; i++) {
      this.askPrices[i] = snap.asks[i].price;
      this.askQtys[i] = snap.asks[i].quantity;
    }
    this.lastUpdateId = snap.lastUpdateId;
    this.lastTop = null;
  }

  /**
   * Apply a depth delta. Returns false when the delta is stale
   * (its update id is not newer than what we already hold).
   */
  applyDelta(side: "bid" | "ask", levels: BookLevel[], updateId?: number): boolean {
    if (updateId !== undefined) {
      if (updateId <= this.lastUpdateId) {
        this.updatesRejected++;
        return false;
      }
      this.lastUpdateId = updateId;
    }
    const prices = side === "bid" ? this.bidPrices : this.askPrices;
    const qtys = side === "bid" ? this.bidQtys : this.askQtys;
    let count = side === "bid" ? this.bidCount : this.askCount;

    for (const lvl of levels) {
      // Binary search for the price level (bids desc, asks asc).
      let lo = 0;
      let hi = count - 1;
      let found = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (prices[mid] === lvl.price) {
          found = mid;
          break;
        }
        const isBid = side === "bid";
        const goRight = isBid ? prices[mid] > lvl.price : prices[mid] < lvl.price;
        if (goRight) lo = mid + 1;
        else hi = mid - 1;
      }

      if (found >= 0) {
        if (lvl.quantity <= 0) {
          // Remove level by shifting the tail left.
          for (let i = found; i < count - 1; i++) {
            prices[i] = prices[i + 1];
            qtys[i] = qtys[i + 1];
          }
          count--;
        } else {
          qtys[found] = lvl.quantity;
        }
      } else if (lvl.quantity > 0 && count < this.maxLevels) {
        // Insert at `lo`, shifting right.
        for (let i = count; i > lo; i--) {
          prices[i] = prices[i - 1];
          qtys[i] = qtys[i - 1];
        }
        prices[lo] = lvl.price;
        qtys[lo] = lvl.quantity;
        count++;
      }
    }

    if (side === "bid") this.bidCount = count;
    else this.askCount = count;
    this.updatesApplied++;
    return true;
  }

  /** Apply a bookTicker update (best bid/ask + sizes only). */
  applyTop(bidPrice: number, bidQty: number, askPrice: number, askQty: number): void {
    if (this.bidCount > 0) {
      this.bidPrices[0] = bidPrice;
      this.bidQtys[0] = bidQty;
    } else if (this.maxLevels > 0) {
      this.bidPrices[0] = bidPrice;
      this.bidQtys[0] = bidQty;
      this.bidCount = 1;
    }
    if (this.askCount > 0) {
      this.askPrices[0] = askPrice;
      this.askQtys[0] = askQty;
    } else if (this.maxLevels > 0) {
      this.askPrices[0] = askPrice;
      this.askQtys[0] = askQty;
      this.askCount = 1;
    }
    this.topChanges++;
    this.updatesApplied++;
  }

  /** Best bid/ask with derived spread statistics. */
  top(): BookTop | null {
    if (this.bidCount === 0 || this.askCount === 0) return null;
    const bidPrice = this.bidPrices[0];
    const askPrice = this.askPrices[0];
    const mid = (bidPrice + askPrice) / 2;
    const spread = askPrice - bidPrice;
    const top: BookTop = {
      bidPrice,
      bidQty: this.bidQtys[0],
      askPrice,
      askQty: this.askQtys[0],
      midPrice: mid,
      spread,
      spreadBps: mid > 0 ? (spread / mid) * BPS : 0,
    };
    this.lastTop = top;
    return top;
  }

  /** Multi-level imbalance + microprice + book slope. */
  imbalance(numLevels = 5): ImbalanceMetrics | null {
    if (this.bidCount === 0 || this.askCount === 0) return null;
    const n = Math.min(numLevels, this.bidCount, this.askCount);

    let totalBidQty = 0;
    let totalAskQty = 0;
    let weightedBid = 0;
    let weightedAsk = 0;

    for (let i = 0; i < n; i++) {
      const w = 1 / (i + 1); // closer levels matter more
      totalBidQty += this.bidQtys[i];
      totalAskQty += this.askQtys[i];
      weightedBid += this.bidQtys[i] * w;
      weightedAsk += this.askQtys[i] * w;
    }

    const total = totalBidQty + totalAskQty;
    const imbalance = total > 0 ? (totalBidQty - totalAskQty) / total : 0;
    const wTotal = weightedBid + weightedAsk;
    const weightedImbalance = wTotal > 0 ? (weightedBid - weightedAsk) / wTotal : 0;

    const bidPrice = this.bidPrices[0];
    const askPrice = this.askPrices[0];
    const mid = (bidPrice + askPrice) / 2;
    // Microprice: weight each side by the OPPOSITE side's size (standard).
    const microprice =
      total > 0 ? (askPrice * totalBidQty + bidPrice * totalAskQty) / total : mid;
    const micropriceEdgeBps = mid > 0 ? ((microprice - mid) / mid) * BPS : 0;

    // Slope: mean quantity decay per level, normalised by the top level.
    const bidSlope = this.slope(this.bidPrices, this.bidQtys, this.bidCount, n, bidPrice);
    const askSlope = this.slope(this.askPrices, this.askQtys, this.askCount, n, askPrice);

    return {
      imbalance,
      weightedImbalance,
      microprice,
      micropriceEdgeBps,
      totalBidQty,
      totalAskQty,
      bidSlope,
      askSlope,
    };
  }

  private slope(
    prices: Float64Array,
    qtys: Float64Array,
    count: number,
    n: number,
    reference: number
  ): number {
    if (n < 2 || reference <= 0) return 0;
    let num = 0;
    let den = 0;
    for (let i = 1; i < n; i++) {
      const dist = Math.abs(prices[i] - reference) / reference;
      num += qtys[i] - qtys[0];
      den += dist;
    }
    // Negative = liquidity thins out away from the touch.
    return den > 0 ? num / den / Math.max(qtys[0], 1e-9) : 0;
  }

  /**
   * Estimate queue position for a new order posted at `price`.
   * Quantity already resting at that level is what we sit behind.
   */
  queueAhead(side: "bid" | "ask", price: number): QueueEstimate {
    const prices = side === "bid" ? this.bidPrices : this.askPrices;
    const qtys = side === "bid" ? this.bidQtys : this.askQtys;
    const count = side === "bid" ? this.bidCount : this.askCount;

    let aheadQty = 0;
    for (let i = 0; i < count; i++) {
      const atOrBetter =
        side === "bid" ? prices[i] >= price : prices[i] <= price;
      if (prices[i] === price) {
        aheadQty = qtys[i];
        break;
      }
      if (atOrBetter) aheadQty += qtys[i] * 0.35; // partial queue ahead
    }

    // Fill probability: thin queue ahead + strong same-side pressure = likely fill.
    const imb = this.imbalance(5);
    const pressure = imb ? (side === "bid" ? imb.imbalance : -imb.imbalance) : 0;
    const fillProbability = clamp01(0.5 + pressure * 0.45 - Math.min(0.35, aheadQty / 500));

    return { aheadQty, fillProbability };
  }

  /** Full book as plain arrays (for snapshots/backtest filters). */
  levels(side: "bid" | "ask", n = 10): BookLevel[] {
    const prices = side === "bid" ? this.bidPrices : this.askPrices;
    const qtys = side === "bid" ? this.bidQtys : this.askQtys;
    const count = side === "bid" ? this.bidCount : this.askCount;
    const out: BookLevel[] = [];
    for (let i = 0; i < Math.min(n, count); i++) {
      out.push({ price: prices[i], quantity: qtys[i] });
    }
    return out;
  }

  /** Parse a Binance REST depth payload. */
  static fromBinanceDepth(raw: any): BookSnapshot {
    return {
      lastUpdateId: raw.lastUpdateId ?? 0,
      timestamp: raw.E ?? raw.T ?? Date.now(),
      bids: (raw.bids ?? []).map((b: any) => ({ price: Number(b[0]), quantity: Number(b[1]) })),
      asks: (raw.asks ?? []).map((a: any) => ({ price: Number(a[0]), quantity: Number(a[1]) })),
    };
  }

  /** Number of times the top-of-book changed (proxy for quote churn). */
  get topChangeCount(): number {
    return this.topChanges;
  }
}

function clamp01(x: number): number {
  return x < 0 ? 0 : x > 1 ? 1 : x;
}
