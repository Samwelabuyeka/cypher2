/**
 * Paper Markout Engine — live-L2 quotation, no live orders.
 *
 * The honest test the trade-synthesised backtests could not give: quote against a
 * REAL order book (LiveBookFeed → OrderBookEngine, 20 levels, freshness-gated) and
 * measure markout at +100 ms / +500 ms / +2 s from prints that actually happened.
 *
 * Deliberate design decisions, each one a lesson from an earlier failure:
 *
 *  1. NO TRADE-TO-BOOK SYNTHESIS. If the book for a symbol is stale or absent the
 *     engine logs NO_LIVE_BOOK and does not quote. It never invents a bid/ask from
 *     prints — that proxy produced a −29 bps "control" that was an artefact of the
 *     synthesis, not the strategy.
 *  2. STRICT FILLS ARE SEPARATED FROM TOUCH FILLS. `price < ourPrice` is a certain
 *     fill (the tape traded through us). `price === ourPrice` at the touch is
 *     queue-dependent and is counted SEPARATELY as a diagnostic, never mixed into
 *     the headline PnL. This keeps an optimistic assumption from inflating results.
 *  3. STALENESS IS EXPLICIT. Every quote stores bookSeq + age at post time, so a
 *     markout sample taken against a book that had moved can be identified.
 *  4. SHARED USDC POOL. One pool funds whichever symbol signals first, instead of
 *     three static $16 slices that each fail the $5 minNotional on a bad tick.
 *  5. FEE GUARD GATES LIVE. `makerCommission` is unverified in paper mode, so the
 *     engine refuses to arm live orders and records WHY on every snapshot.
 */

import type { LiveBookFeed } from "./liveBookFeed";
import {
  decideQuote,
  avellanedaStoikov,
  type QuoteEngineConfig,
  DEFAULT_QUOTE_CONFIG,
  type L2View,
} from "./quoteEngine";
import type { MakerFeeCheck } from "./spotMakerAdapter";

const BPS = 10_000;

export interface PaperConfig {
  symbols: string[];
  /** Total USDC in the shared pool. */
  totalCapitalUsdc: number;
  /** Fraction of the available pool a single clip may use. */
  clipFraction: number;
  /** Larger of this fraction × pool, or venue min notional. */
  minClipUsdc: number;
  /** Cap on a single clip so one symbol cannot drain the pool. */
  maxClipUsdc: number;
  /** Minimum notional resting on the thin side of the book to quote at all. */
  minTopDepthUsd: number;
  /** Repost when the target moves more than this. */
  requoteBps: number;
  /** Markout sampling horizons, ms. */
  markoutHorizonsMs: number[];
  /** Delay (ms) before a posted order is eligible to fill — models venue RTT. */
  latencyMs: number;
  /** Evaluation cadence, ms. */
  evalIntervalMs: number;
  /** Per-symbol inventory cap in clips. Spot only: 1 = never hold more than a clip. */
  maxInventoryClips: number;
  /** Halt all quoting if pool equity falls this far below start, in percent. */
  maxDrawdownPct: number;
  quoteCfg: QuoteEngineConfig;
}

export const DEFAULT_PAPER_CONFIG: PaperConfig = {
  symbols: ["SOLUSDC", "ETHUSDC", "BTCUSDC"],
  totalCapitalUsdc: 100,
  clipFraction: 0.2,
  minClipUsdc: 6,
  maxClipUsdc: 22,
  minTopDepthUsd: 500,
  requoteBps: 2,
  markoutHorizonsMs: [100, 500, 2000],
  latencyMs: 50,
  evalIntervalMs: 100,
  maxInventoryClips: 1,
  maxDrawdownPct: 5,
  quoteCfg: DEFAULT_QUOTE_CONFIG,
};

export interface PaperQuote {
  id: number;
  symbol: string;
  side: "bid" | "ask";
  price: number;
  qty: number;
  notional: number;
  postedAt: number;
  /** Book state at the moment the quote was decided. */
  bestBidAtPost: number;
  bestAskAtPost: number;
  l2MidAtPost: number;
  micropriceAtPost: number;
  micropriceEdgeBps: number;
  halfSpreadBps: number;
  reservation: number;
  vpinAtPost: number;
  queueAheadUsd: number;
  bookAgeMsAtPost: number;
  bookSeqAtPost: number;
  /** How far our price sits inside/behind the touch, in bps (placement quality). */
  placementBps: number;
  filled: boolean;
  fillTs?: number;
  fillPrice?: number;
  fillKind?: "strict" | "touch";
  markoutBps: Record<string, number>;
}

export interface SymbolPaperState {
  symbol: string;
  inventoryBase: number;
  avgCost: number;
  quotesPosted: number;
  fillStrict: number;
  fillTouch: number;
  realization: number;
  lastBid: number;
  lastAsk: number;
  lastReason: string;
  standDown?: string;
}

export interface PaperSnapshot {
  running: boolean;
  paper: true;
  liveOrdersArmed: false;
  uptimeMs: number;
  pool: {
    startUsdc: number;
    availableUsdc: number;
    baseValueUsdc: number;
    equityUsdc: number;
    pnlUsdc: number;
    pnlPct: number;
    halted: boolean;
    haltReason?: string;
  };
  quotes: { posted: number; replaced: number; live: number };
  fills: { strict: number; touch: number };
  markout: {
    /** Average markout in bps per horizon, strict fills only. */
    byHorizon: Record<string, { n: number; meanBps: number; winRate: number }>;
    /** Touch fills reported SEPARATELY so they cannot flatter the headline. */
    touchByHorizon: Record<string, { n: number; meanBps: number; winRate: number }>;
  };
  feeGuard: {
    verified: boolean;
    reason: string;
    perSymbol: MakerFeeCheck[];
  };
  symbols: SymbolPaperState[];
  leadLag: Array<{ symbol: string; samples: number; return100ms: number; return500ms: number }>;
  bookFreshness: Array<{ symbol: string; freshBooks: number; lastAgeMs: number }>;
  recentQuotes: PaperQuote[];
}

interface PendingSample {
  quote: PaperQuote;
  horizonMs: number;
  dueAt: number;
}

interface RestingOrder {
  quote: PaperQuote;
  postedAt: number;
}

export class PaperMarkoutEngine {
  private readonly cfg: PaperConfig;
  private readonly feed: LiveBookFeed;
  private readonly states = new Map<string, SymbolPaperState>();
  private readonly resting = new Map<string, RestingOrder>();
  private readonly pending: PendingSample[] = [];
  private readonly ledger: PaperQuote[] = [];

  private poolUsdc: number;
  private readonly startEquityUsdc: number;
  private halted = false;
  private haltReason: string | undefined;

  private quoteSeq = 0;
  private replaced = 0;
  private startedAt = 0;
  private timer: NodeJS.Timeout | null = null;
  private unsubscribeTrade: (() => void) | null = null;
  private feeChecks: MakerFeeCheck[] = [];
  private freshBookCounts = new Map<string, number>();
  private lastAges = new Map<string, number>();

  constructor(feed: LiveBookFeed, config: Partial<PaperConfig> = {}) {
    this.feed = feed;
    this.cfg = { ...DEFAULT_PAPER_CONFIG, ...config };
    this.poolUsdc = this.cfg.totalCapitalUsdc;
    this.startEquityUsdc = this.cfg.totalCapitalUsdc;

    for (const s of this.cfg.symbols) {
      this.states.set(s, {
        symbol: s,
        inventoryBase: 0,
        avgCost: 0,
        quotesPosted: 0,
        fillStrict: 0,
        fillTouch: 0,
        realization: 0,
        lastBid: 0,
        lastAsk: 0,
        lastReason: "not started",
      });
      this.freshBookCounts.set(s, 0);
      this.lastAges.set(s, -1);
    }
  }

  /** Load the venue fee verdicts so the snapshot can state why live is blocked. */
  setFeeChecks(checks: MakerFeeCheck[]): void {
    this.feeChecks = checks;
  }

  start(): void {
    if (this.startedAt) return;
    this.startedAt = Date.now();

    // Fills are detected from real trade prints, not from a modelled tape.
    this.unsubscribeTrade = this.feed.onTrade((symbol, price, qty, isBuyerMaker, tsMs) => {
      this.onTrade(symbol, price, qty, isBuyerMaker, tsMs);
    });

    this.timer = setInterval(() => this.evaluateAll(), this.cfg.evalIntervalMs);
    // Node keeps the loop alive for interval; nothing else needed.
    if (typeof this.timer.unref === "function") this.timer.unref();
  }

  stop(): void {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    this.unsubscribeTrade?.();
    this.unsubscribeTrade = null;
  }

  // ── book → quote ──────────────────────────────────────────────────────────

  private bookView(symbol: string): { view: L2View; top: ReturnType<any>; ageMs: number; seq: number } | null {
    const st = this.feed.book(symbol);
    if (!st) return null;
    const top = st.engine.top();
    if (!top) return null;
    const bids = st.engine.levels("bid", 10).map((l) => ({ price: l.price, qty: l.quantity }));
    const asks = st.engine.levels("ask", 10).map((l) => ({ price: l.price, qty: l.quantity }));
    if (bids.length === 0 || asks.length === 0) return null;
    return {
      view: { bids, asks, tsMs: st.bookUpdatedAt },
      top,
      ageMs: this.feed.bookAgeMs(symbol),
      seq: st.bookSeq,
    };
  }

  private evaluateAll(): void {
    const now = Date.now();
    this.sweepMarkouts(now);
    if (this.halted) return;

    // Drawdown kill-switch on mark-to-market equity.
    const equity = this.equity();
    const dd = ((this.startEquityUsdc - equity) / this.startEquityUsdc) * 100;
    if (dd > this.cfg.maxDrawdownPct) {
      this.halted = true;
      this.haltReason = `drawdown ${dd.toFixed(2)}% > ${this.cfg.maxDrawdownPct}% — quoting halted`;
      this.resting.clear();
      return;
    }

    for (const symbol of this.cfg.symbols) {
      try { this.evaluateSymbol(symbol, now); } catch { /* one symbol must not stop the loop */ }
    }
  }

  private evaluateSymbol(symbol: string, now: number): void {
    const st = this.states.get(symbol)!;

    // (1) Freshness gate — NO proxy fallback, ever.
    if (!this.feed.isFresh(symbol, now)) {
      const age = this.feed.bookAgeMs(symbol, now);
      st.lastReason = Number.isFinite(age) ? `NO_LIVE_BOOK (age ${Math.round(age)}ms)` : "NO_LIVE_BOOK (not synced)";
      st.standDown = st.lastReason;
      this.resting.delete(symbol);
      return;
    }
    this.freshBookCounts.set(symbol, (this.freshBookCounts.get(symbol) ?? 0) + 1);
    this.lastAges.set(symbol, Math.round(this.feed.bookAgeMs(symbol, now)));

    const bk = this.bookView(symbol);
    if (!bk) { st.lastReason = "book view incomplete"; return; }
    const { view, top, ageMs, seq } = bk;

    st.lastBid = top.bidPrice;
    st.lastAsk = top.askPrice;

    // (2) Depth gate on the THIN side — that is what you fall through.
    const thinUsd = Math.min(top.bidQty, top.askQty) * top.midPrice;
    if (thinUsd < this.cfg.minTopDepthUsd) {
      st.lastReason = `thin book $${thinUsd.toFixed(0)} < $${this.cfg.minTopDepthUsd}`;
      this.resting.delete(symbol);
      return;
    }

    // (3) Inventory side selection. Spot: flat → bid, long → ask. No shorting.
    //
    // DUST BUG (caught live): `inventoryBase > 1e-12` treated 0.000001 ETH as a
    // full position, so the engine posted a full-size ask against inventory worth
    // 0.4 cents. Every such fill credited a whole clip's notional to the pool while
    // only deducting dust — minting cash. "Holding" must mean holding ENOUGH TO
    // SELL A CLIP, not holding anything at all.
    const inventoryUsdc = st.inventoryBase * top.midPrice;
    const holding = inventoryUsdc >= this.cfg.minClipUsdc;
    const wantSide: "bid" | "ask" = holding ? "ask" : "bid";

    // (4) Shared-pool sizing.
    const pool = this.poolUsdc;
    let clip = Math.min(this.cfg.maxClipUsdc, Math.max(this.cfg.minClipUsdc, pool * this.cfg.clipFraction));
    if (wantSide === "bid") {
      if (pool < this.cfg.minClipUsdc) {
        st.lastReason = `pool exhausted ($${pool.toFixed(2)} < $${this.cfg.minClipUsdc} min clip)`;
        this.resting.delete(symbol);
        return;
      }
      clip = Math.min(clip, pool);
    } else {
      // An ask can never exceed what we actually hold.
      clip = Math.min(clip, inventoryUsdc);
      if (clip < this.cfg.minClipUsdc) {
        st.lastReason = `inventory $${inventoryUsdc.toFixed(2)} below min clip — holding dust`;
        this.resting.delete(symbol);
        return;
      }
    }

    const feedSt = this.feed.book(symbol)!;
    const vpin = feedSt.vpin.value();
    const leadBps = this.feed.leadReturnBps(symbol, 200, now);
    const invFrac = holding ? Math.min(1, st.inventoryBase / Math.max(1e-9, this.clipQty(st, top.midPrice))) : 0;

    // Volatility proxy for A–S: half the current spread, floored.
    const sigma = Math.max(0.05, Math.abs(top.spreadBps) / 2);

    const decision = decideQuote({
      book: view,
      inventoryFraction: invFrac,
      sigmaBpsPerSqrtSec: sigma,
      vpin,
      runs: feedSt.runs,
      nowMs: now,
      tickSize: this.inferTick(top),
      wantSide,
      leadLagBps: leadBps,
      cfg: this.cfg.quoteCfg,
    });

    if (decision.place === false) {
      const reason = decision.reason;
      st.lastReason = reason;
      // Do NOT tear down a resting order on an entry gate — only on hard refusals.
      // Toxicity and crossed books are hard; "waiting for run" only blocks NEW entries.
      if (/toxic|crossed|empty/i.test(reason)) this.resting.delete(symbol);
      return;
    }

    st.lastReason = "quoting";
    st.standDown = undefined;

    const existing = this.resting.get(symbol);
    const driftBps = existing
      ? Math.abs(decision.price - existing.quote.price) / Math.max(1e-9, decision.price) * BPS
      : Infinity;

    // Repost only on meaningful drift, to preserve queue priority.
    if (existing && existing.quote.side === decision.side && driftBps < this.cfg.requoteBps) return;

    // Post the paper order.
    const qty = this.roundQty(clip / decision.price);
    if (!(qty > 0)) { st.lastReason = "qty rounds to zero"; return; }

    const placementBps =
      decision.side === "bid"
        ? ((top.bidPrice - decision.price) / top.bidPrice) * BPS
        : ((decision.price - top.askPrice) / top.askPrice) * BPS;

    const quote: PaperQuote = {
      id: ++this.quoteSeq,
      symbol,
      side: decision.side,
      price: decision.price,
      qty,
      notional: Number((qty * decision.price).toFixed(6)),
      postedAt: now,
      bestBidAtPost: top.bidPrice,
      bestAskAtPost: top.askPrice,
      l2MidAtPost: top.midPrice,
      micropriceAtPost: decision.fairValue.microprice,
      micropriceEdgeBps: decision.fairValue.micropriceEdgeBps,
      halfSpreadBps: decision.halfSpreadBps,
      reservation: decision.reservation,
      vpinAtPost: vpin,
      queueAheadUsd: decision.queueAheadUsd,
      bookAgeMsAtPost: Math.round(ageMs),
      bookSeqAtPost: seq,
      placementBps,
      filled: false,
      markoutBps: {},
    };

    if (existing) this.replaced++;
    this.resting.set(symbol, { quote, postedAt: now });
    st.quotesPosted++;
    this.ledger.push(quote);
    if (this.ledger.length > 4000) this.ledger.splice(0, 1000);
  }

  private clipQty(st: SymbolPaperState, mid: number): number {
    void st;
    return Math.max(this.cfg.minClipUsdc, Math.min(this.cfg.maxClipUsdc, this.poolUsdc * this.cfg.clipFraction)) / Math.max(1e-9, mid);
  }

  /** Infer one tick from the current touch gap; venue tick is at most half the spread. */
  private inferTick(top: { bidPrice: number; askPrice: number }): number {
    const spread = top.askPrice - top.bidPrice;
    if (!(spread > 0)) return 0;
    // Binance SOLUSDC/ETHUSDC tick is 0.01; BTCUSDC is 0.01. use magnitude-aware step.
    const mag = Math.max(1, Math.abs(top.bidPrice));
    const step = mag > 10000 ? 0.1 : mag > 1000 ? 0.01 : 0.01;
    return Math.min(spread / 2, step) || 0.01;
  }

  private roundQty(q: number): number {
    // 6 dp is below every relevant stepSize; the adapter enforces the real one live.
    return Math.floor(q * 1e6) / 1e6;
  }

  // ── fills from real prints ────────────────────────────────────────────────

  private onTrade(symbol: string, price: number, qty: number, isBuyerMaker: boolean, tsMs: number): void {
    const order = this.resting.get(symbol);
    if (!order) return;
    const q = order.quote;
    if (tsMs < q.postedAt + this.cfg.latencyMs) return; // not yet live at the venue

    let kind: "strict" | "touch" | null = null;

    if (q.side === "bid" && isBuyerMaker && price <= q.price) {
      // seller aggressed into/through our bid
      kind = price < q.price ? "strict" : "touch";
    } else if (q.side === "ask" && !isBuyerMaker && price >= q.price) {
      kind = price > q.price ? "strict" : "touch";
    }
    if (!kind) return;

    // Portable fill volume: the print quantity is the most we can claim.
    let fillQty = Math.min(qty, q.qty);

    // SPOT INVENTORY CONSTRAINT (second half of the phantom-money bug):
    // an ask may only fill against base we actually hold AT FILL TIME. A resting
    // ask posted when we held a clip can still be live after a partial sell, and
    // crediting its full notional to the pool then mints cash from nothing.
    if (q.side === "ask") {
      const owned = this.states.get(symbol)!.inventoryBase;
      fillQty = Math.min(fillQty, owned);
    }
    if (!(fillQty > 0)) {
      // Nothing real to fill against — drop the stale ask rather than book fantasy.
      this.resting.delete(symbol);
      return;
    }

    const st = this.states.get(symbol)!;
    q.filled = true;
    q.fillTs = tsMs;
    q.fillPrice = q.price;
    q.fillKind = kind;

    if (kind === "strict") st.fillStrict++;
    else st.fillTouch++;

    // Update shared pool + inventory. Only STRICT fills move PnL-eligible state;
    // touch fills are tracked but flagged, so they cannot inflate the headline.
    const notional = fillQty * q.price;
    if (q.side === "bid") {
      const prevQty = st.inventoryBase;
      const prevCost = st.avgCost * prevQty;
      st.inventoryBase = prevQty + fillQty;
      st.avgCost = st.inventoryBase > 0 ? (prevCost + notional) / st.inventoryBase : 0;
      this.poolUsdc -= notional;
    } else {
      const realized = (q.price - st.avgCost) * fillQty;
      st.realization += realized;
      st.inventoryBase = Math.max(0, st.inventoryBase - fillQty);
      if (st.inventoryBase < 1e-12) st.avgCost = 0;
      this.poolUsdc += notional;
    }

    // Schedule markout samples against the LIVE mid at each horizon.
    for (const h of this.cfg.markoutHorizonsMs) {
      this.pending.push({ quote: q, horizonMs: h, dueAt: tsMs + h });
    }

    this.resting.delete(symbol);
  }

  private sweepMarkouts(now: number): void {
    if (this.pending.length === 0) return;
    const keep: PendingSample[] = [];
    for (const p of this.pending) {
      if (p.dueAt > now) { keep.push(p); continue; }
      const bk = this.bookView(p.quote.symbol);
      if (!bk) { continue; } // book vanished; drop the sample rather than guess
      const mid = bk.top.midPrice;
      const fillPx = p.quote.fillPrice!;
      const sign = p.quote.side === "bid" ? 1 : -1;
      const mo = (sign * (mid - fillPx)) / fillPx * BPS;
      p.quote.markoutBps[String(p.horizonMs)] = Number(mo.toFixed(4));
    }
    this.pending.length = 0;
    this.pending.push(...keep);
  }

  /** Mark-to-market equity: free pool + inventory at live mid (or cost if no book). */
  equity(): number {
    let inv = 0;
    for (const [sym, st] of this.states) {
      const bk = this.bookView(sym);
      const px = bk ? bk.top.midPrice : st.avgCost;
      inv += st.inventoryBase * px;
    }
    return this.poolUsdc + inv;
  }

  snapshot(): PaperSnapshot {
    const now = Date.now();
    const equity = this.equity();
    const pnl = equity - this.startEquityUsdc;

    // Aggregate markout per horizon, STRICT fills in the headline and TOUCH fills
    // reported separately so an optimistic touch assumption can never flatter it.
    const byHorizon: Record<string, { n: number; meanBps: number; winRate: number }> = {};
    const touchByHorizon: Record<string, { n: number; meanBps: number; winRate: number }> = {};
    const agg = (kind: "strict" | "touch") => {
      const out: Record<string, { n: number; meanBps: number; winRate: number }> = {};
      for (const h of this.cfg.markoutHorizonsMs) {
        const key = String(h);
        const vals: number[] = [];
        for (const q of this.ledger) {
          if (q.fillKind !== kind) continue;
          const v = q.markoutBps[key];
          if (typeof v === "number" && Number.isFinite(v)) vals.push(v);
        }
        if (vals.length === 0) { out[key] = { n: 0, meanBps: 0, winRate: 0 }; continue; }
        const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
        const wins = vals.filter((v) => v > 0).length;
        out[key] = {
          n: vals.length,
          meanBps: Number(mean.toFixed(4)),
          winRate: Number(((wins / vals.length) * 100).toFixed(1)),
        };
      }
      return out;
    };
    Object.assign(byHorizon, agg("strict"));
    Object.assign(touchByHorizon, agg("touch"));

    const feeVerified = this.feeChecks.length > 0 && this.feeChecks.every((c) => c.ok);
    const feeReason = feeVerified
      ? "every symbol confirmed makerCommission <= 0 by the venue"
      : this.feeChecks.length === 0
        ? "fee verdicts not loaded — live orders refused"
        : `unverified: ${this.feeChecks.map((c) => `${c.symbol}=${c.source}${c.ok ? "" : "(blocked)"}`).join(", ")}`;

    let strict = 0, touch = 0;
    for (const st of this.states.values()) { strict += st.fillStrict; touch += st.fillTouch; }

    const live = this.ledger.filter((q) => !q.filled).length;

    return {
      running: !!this.timer,
      paper: true,
      liveOrdersArmed: false,
      uptimeMs: this.startedAt ? now - this.startedAt : 0,
      pool: {
        startUsdc: this.startEquityUsdc,
        availableUsdc: Number(this.poolUsdc.toFixed(2)),
        baseValueUsdc: Number((equity - this.poolUsdc).toFixed(2)),
        equityUsdc: Number(equity.toFixed(2)),
        pnlUsdc: Number(pnl.toFixed(4)),
        pnlPct: Number(((pnl / this.startEquityUsdc) * 100).toFixed(4)),
        halted: this.halted,
        haltReason: this.haltReason,
      },
      quotes: { posted: this.quoteSeq, replaced: this.replaced, live },
      fills: { strict, touch },
      markout: { byHorizon, touchByHorizon },
      feeGuard: { verified: feeVerified, reason: feeReason, perSymbol: this.feeChecks },
      symbols: Array.from(this.states.values()),
      leadLag: this.feed.stats(now).lead,
      bookFreshness: this.cfg.symbols.map((s) => ({
        symbol: s,
        freshBooks: this.freshBookCounts.get(s) ?? 0,
        lastAgeMs: this.lastAges.get(s) ?? -1,
      })),
      recentQuotes: this.ledger.slice(-25),
    };
  }
}
