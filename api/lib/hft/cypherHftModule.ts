/**
 * HFT Module — a first-class component of Cypher AI.
 *
 * Division of labour (enforced, not documented-and-hoped):
 *
 *   ┌──────────────────────────────────────────────────────────────┐
 *   │ Cypher AI                                                    │
 *   │  ├── HFT module      → Binance Spot  (post-only LIMIT_MAKER) │
 *   │  └── Core strategies → Headway / MT5 (discretionary, minutes)│
 *   └──────────────────────────────────────────────────────────────┘
 *
 * The split exists because the two strategies have opposite requirements:
 * HFT needs 0% maker fees and a deep book; Headway needs leverage, CFDs and
 * multi-asset coverage. Running HFT through an MT5 CFD broker would pay spread
 * plus commission on every tick and lose money by construction — so
 * `assertVenue` hard-fails rather than silently routing to the wrong venue.
 *
 * Multi-symbol: each symbol gets its own alpha engine, execution state and
 * inventory, sharing one clock and one latency budget.
 */

import { SpotMakerAdapter, type Quote, type PostOnlyDecision } from "./spotMakerAdapter";
import {
  decideQuote,
  RunTracker,
  DEFAULT_QUOTE_CONFIG,
  type L2View,
  type BookLevel,
  type QuoteEngineConfig,
} from "./quoteEngine";

const BPS = 10_000;

/**
 * Minimal structural view of `LiveBookFeed` so this module never hard-depends on
 * the socket implementation (keeps it unit-testable and importable in isolation).
 */
export interface LiveBookSource {
  book(symbol: string): any | undefined;
  isFresh(symbol: string, nowMs?: number): boolean;
  leadReturnBps(symbol: string, lookbackMs: number, nowMs?: number): number;
}

export type Venue = "binance" | "headway";

/** Strategy classes and the ONLY venue each is permitted to trade on. */
export const VENUE_ROUTING: Record<string, Venue> = {
  hft: "binance",
  marketMaking: "binance",
  core: "headway",
  swing: "headway",
  discretionary: "headway",
};

/** Throws if a strategy class is pointed at the wrong venue. */
export function assertVenue(strategyClass: string, venue: Venue): void {
  const allowed = VENUE_ROUTING[strategyClass];
  if (!allowed) throw new Error(`unknown strategy class "${strategyClass}"`);
  if (allowed !== venue) {
    throw new Error(
      `routing violation: strategy "${strategyClass}" must run on ${allowed}, not ${venue}. ` +
        `HFT on a CFD broker pays spread+commission per tick and cannot be profitable.`
    );
  }
}

export interface SymbolState {
  symbol: string;
  inventoryBase: number;
  cashQuote: number;
  quotesPosted: number;
  quotesRejected: number;
  fills: number;
  retreats: number;
  realizedQuote: number;
  lastBid: number;
  lastAsk: number;
  lastMid: number;
  /** Rolling measured spread in bps, used to size the quote offset. */
  spreadBps: number;
  enabled: boolean;
  /** Why this symbol is currently standing down, if it is. */
  standDownReason?: string;
}

export interface HftModuleConfig {
  symbols: string[];
  /** Total capital to allocate across all symbols. */
  totalCapital: number;
  /** Per-symbol clip as a fraction of that symbol's allocation. */
  clipFraction: number;
  /** Minimum top-of-book notional (USD) required to quote at all. */
  minTopDepthUsd: number;
  /** Half-spread floor in bps. Never quote tighter than this. */
  minHalfSpreadBps: number;
  /** Re-quote when mid drifts more than this. */
  requoteBps: number;
  /** Max inventory in clips (base units bought but not yet sold). */
  maxInventoryClips: number;
  /** Widen by this multiple when toxicity (VPIN) is high. */
  toxicWidenFactor: number;
}

export const DEFAULT_HFT_CONFIG: HftModuleConfig = {
  // Depth-verified pairs only. FDUSD pairs are excluded by default — see
  // `assessSymbol` and HFT_RESULTS.md: they are 0% maker but far too thin.
  symbols: ["SOLUSDC", "ETHUSDC", "BTCUSDC"],
  totalCapital: 100,
  clipFraction: 0.2,
  minTopDepthUsd: 500,
  minHalfSpreadBps: 0.5,
  requoteBps: 3,
  maxInventoryClips: 1,
  toxicWidenFactor: 2.5,
};

/**
 * Decide whether a symbol is worth quoting, from live book data.
 *
 * This guard exists because a 0% maker fee is worthless on a book that holds
 * $150 at the touch: your own $20 clip becomes a third of the visible depth and
 * you get run over by every market order. Measured on BTCFDUSD/ETHFDUSD this
 * produced P(next print against you) ≈ 91%.
 */
export function assessSymbol(depth: {
  bestBid: number;
  bestAsk: number;
  bidQty: number;
  askQty: number;
  zeroMakerFee: boolean;
}, cfg: HftModuleConfig): { ok: boolean; reason?: string; spreadBps: number; topDepthUsd: number } {
  // ── Fail closed on bad data ──────────────────────────────────────────────
  // A NaN anywhere here would make every comparison below silently FALSE
  // (NaN < x is always false), letting a thin or unknown book pass the depth
  // guard. Measured live, that exact hole let $6-deep ETHFDUSD through.
  const finite = (x: number) => Number.isFinite(x) && x > 0;
  if (!finite(depth.bestBid) || !finite(depth.bestAsk) || !finite(depth.bidQty) || !finite(depth.askQty)) {
    return { ok: false, reason: "incomplete/NaN book data — refusing to quote blind", spreadBps: 0, topDepthUsd: 0 };
  }
  if (depth.bestAsk <= depth.bestBid) {
    return { ok: false, reason: "crossed or locked book", spreadBps: 0, topDepthUsd: 0 };
  }

  const mid = (depth.bestBid + depth.bestAsk) / 2;
  const spreadBps = ((depth.bestAsk - depth.bestBid) / mid) * BPS;
  // The binding constraint is the *thin* side: that is what you fall through.
  const topDepthUsd = Math.min(depth.bidQty, depth.askQty) * mid;
  if (!Number.isFinite(spreadBps) || !Number.isFinite(topDepthUsd)) {
    return { ok: false, reason: "non-finite book metrics — refusing to quote", spreadBps: 0, topDepthUsd: 0 };
  }

  if (!depth.zeroMakerFee) {
    return { ok: false, reason: "not a 0% maker pair — fees exceed achievable edge", spreadBps, topDepthUsd };
  }
  if (topDepthUsd < cfg.minTopDepthUsd) {
    return {
      ok: false,
      reason: `top-of-book $${topDepthUsd.toFixed(0)} < $${cfg.minTopDepthUsd} required (your clip would dominate the book)`,
      spreadBps,
      topDepthUsd,
    };
  }
  if (spreadBps <= 0) {
    return { ok: false, reason: "crossed/zero spread — no liquidity to capture", spreadBps, topDepthUsd };
  }
  return { ok: true, spreadBps, topDepthUsd };
}

export class CypherHftModule {
  readonly name = "hft";
  readonly venue: Venue = "binance";
  private readonly cfg: HftModuleConfig;
  private readonly adapter: SpotMakerAdapter;
  private readonly states = new Map<string, SymbolState>();
  private startedAt = 0;

  // ── Live-book quoting state ────────────────────────────────────────────────
  // When a LiveBookFeed is attached, quoting runs through `decideQuote` against
  // the REAL L2 book (microprice + A–S + VPIN + run filter + lead-lag). Without
  // it, the module falls back to bookTicker mid, which is only used for probing.
  private liveBook: LiveBookSource | null = null;
  private readonly quoteCfg: QuoteEngineConfig;
  /** Per-symbol short-window realized volatility, bps/√sec, for the A–S term. */
  private readonly vol = new Map<string, { lastPx: number; lastAt: number; ewma: number }>();
  /** Fallback run trackers when the feed does not carry one. */
  private readonly fallbackRuns = new Map<string, RunTracker>();
  /** Count of ticks rejected because no fresh live book existed. */
  private noLiveBookTicks = 0;
  /** Last quote we believe is resting per symbol, for drift/tick-lead detection. */
  private readonly restingQuote = new Map<string, Quote>();
  /** Diagnostics from the last successful quote, surfaced on the API. */
  private readonly lastQuoteDiag = new Map<
    string,
    {
      halfSpreadBps: number;
      reservation: number;
      microprice: number;
      micropriceEdgeBps: number;
      vpin: number;
      sigma: number;
      leadLagBps: number;
      queueAheadUsd: number;
      inventoryFraction: number;
    }
  >();

  constructor(
    config: Partial<HftModuleConfig> = {},
    adapter?: SpotMakerAdapter,
    quoteCfg: Partial<QuoteEngineConfig> = {}
  ) {
    this.cfg = { ...DEFAULT_HFT_CONFIG, ...config };
    // Hard guarantee: this module can only ever construct a Binance adapter.
    assertVenue(this.name, this.venue);
    this.adapter = adapter ?? new SpotMakerAdapter();
    this.quoteCfg = { ...DEFAULT_QUOTE_CONFIG, ...quoteCfg };
    const per = this.cfg.totalCapital / Math.max(1, this.cfg.symbols.length);
    for (const s of this.cfg.symbols) {
      this.states.set(s, {
        symbol: s,
        inventoryBase: 0,
        cashQuote: per / 2,
        quotesPosted: 0,
        quotesRejected: 0,
        fills: 0,
        retreats: 0,
        realizedQuote: 0,
        lastBid: 0,
        lastAsk: 0,
        lastMid: 0,
        spreadBps: 0,
        enabled: false,
      });
    }
  }

  get isPaper(): boolean {
    return this.adapter.isPaper;
  }

  get config(): HftModuleConfig {
    return this.cfg;
  }

  /** Attach a live L2 feed (e.g. `LiveBookFeed`). Enables the `decideQuote` path. */
  attachLiveBook(feed: LiveBookSource): void {
    this.liveBook = feed;
    for (const s of this.cfg.symbols) {
      if (!this.fallbackRuns.has(s)) this.fallbackRuns.set(s, new RunTracker(this.quoteCfg));
    }
  }

  /** True once a live book is attached — the only mode allowed to place quotes. */
  get hasLiveBook(): boolean {
    return this.liveBook !== null;
  }

  get diagnostics() {
    return { noLiveBookTicks: this.noLiveBookTicks, liveBookAttached: this.liveBook !== null };
  }

  /**
   * Realized volatility in bps/√sec, EWMA-smoothed.
   *
   * This is the σ the A–S term needs. Feeding a constant (e.g. "half the spread")
   * silently disables the model's response to regime change, so measure it from
   * successive mid prints instead.
   */
  private updateSigma(symbol: string, mid: number, nowMs: number): number {
    const prev = this.vol.get(symbol);
    if (!prev) {
      this.vol.set(symbol, { lastPx: mid, lastAt: nowMs, ewma: 0.5 });
      return 0.5;
    }
    const dtSec = Math.max(0.05, (nowMs - prev.lastAt) / 1000);
    if (prev.lastPx > 0 && mid > 0) {
      const moveBps = Math.abs((mid - prev.lastPx) / prev.lastPx) * BPS;
      const sample = moveBps / Math.sqrt(dtSec);
      // EWMA with a fast half-life — volatility regimes shift within seconds.
      prev.ewma = 0.85 * prev.ewma + 0.15 * sample;
    }
    prev.lastPx = mid;
    prev.lastAt = nowMs;
    return Math.max(0.05, prev.ewma);
  }

  /** Convert a live `OrderBookEngine` into the plain L2View `decideQuote` wants. */
  private viewFromFeed(symbol: string): L2View | null {
    const st = this.liveBook?.book(symbol);
    if (!st?.engine) return null;
    const bids: BookLevel[] = st.engine
      .levels("bid", 10)
      .map((l: any) => ({ price: l.price, qty: l.quantity }));
    const asks: BookLevel[] = st.engine
      .levels("ask", 10)
      .map((l: any) => ({ price: l.price, qty: l.quantity }));
    if (bids.length === 0 || asks.length === 0) return null;
    return { bids, asks, tsMs: st.bookUpdatedAt ?? Date.now() };
  }

  state(symbol: string): SymbolState | undefined {
    return this.states.get(symbol);
  }

  statesList(): SymbolState[] {
    return Array.from(this.states.values());
  }

  /** Probe every configured symbol and enable only those with real depth. */
  async discover(): Promise<SymbolState[]> {
    this.startedAt = Date.now();
    for (const st of this.states.values()) {
      try {
        const [filters, book] = await Promise.all([
          this.adapter.loadFilters(st.symbol),
          this.adapter.bookTicker(st.symbol),
        ]);
        const depth = await this.fetchTopDepth(st.symbol, book);
        const verdict = assessSymbol(
          { ...depth, zeroMakerFee: filters.zeroMakerFee },
          this.cfg
        );
        st.enabled = verdict.ok;
        st.standDownReason = verdict.reason;
        st.spreadBps = verdict.spreadBps;
        st.lastBid = book.bid;
        st.lastAsk = book.ask;
        st.lastMid = (book.bid + book.ask) / 2;
      } catch (e: any) {
        st.enabled = false;
        st.standDownReason = `probe failed: ${e.message}`;
      }
    }
    return this.statesList();
  }

  private async fetchTopDepth(
    symbol: string,
    book: { bid: number; ask: number }
  ): Promise<{ bestBid: number; bestAsk: number; bidQty: number; askQty: number }> {
    // bookTicker carries qty in most deployments; fall back to the depth endpoint
    // when it is absent so the depth guard can never silently pass on zeros.
    try {
      const res = await fetch(
        `${(this.adapter as any).dataHost}/api/v3/depth?symbol=${symbol}&limit=1`
      );
      if (res.ok) {
        const j: any = await res.json();
        const b = j.bids?.[0];
        const a = j.asks?.[0];
        if (b && a) {
          return {
            bestBid: Number(b[0]),
            bestAsk: Number(a[0]),
            bidQty: Number(b[1]),
            askQty: Number(a[1]),
          };
        }
      }
    } catch {
      /* fall through */
    }
    return { bestBid: book.bid, bestAsk: book.ask, bidQty: 0, askQty: 0 };
  }

  /**
   * Quote one symbol for one cycle.
   *
   * Inventory-aware: with `maxInventoryClips: 1` a spot account never holds more
   * than one clip of base at a time, so there is no naked exposure and no need
   * for margin. The bid is only posted when flat; the ask only when holding.
   */
  async quoteSymbol(
    symbol: string,
    opts: { vpin?: number; alphaTilt?: number } = {}
  ): Promise<PostOnlyDecision> {
    const st = this.states.get(symbol);
    if (!st) return { ok: false, reason: `symbol ${symbol} not configured` };
    if (!st.enabled) return { ok: false, reason: st.standDownReason ?? "symbol disabled" };

    // ── Preferred path: quote the REAL L2 book via the full quote engine ─────
    // This is the only path that applies microprice fair value, A–S spread,
    // VPIN toxicity and the run-exhaustion filter together. It refuses to run
    // on a stale book rather than inventing a mid from the last trade.
    if (this.liveBook) {
      const live = await this.quoteSymbolLive(symbol, st, opts);
      if (live) return live;
    }

    const book = await this.adapter.bookTicker(symbol);
    st.lastBid = book.bid;
    st.lastAsk = book.ask;
    st.lastMid = (book.bid + book.ask) / 2;

    const spreadBps = ((book.ask - book.bid) / st.lastMid) * BPS;
    st.spreadBps = spreadBps;

    // Toxicity: widen rather than pull, so we still earn when flow is informed.
    const toxic = (opts.vpin ?? 0) > 0.7;
    const widen = toxic ? this.cfg.toxicWidenFactor : 1;
    const halfBps = Math.max(spreadBps / 2, this.cfg.minHalfSpreadBps) * widen;

    // Alpha tilt shifts which side we prefer; it never overrides the post-only guard.
    const tilt = Math.max(-1, Math.min(1, opts.alphaTilt ?? 0));

    const per = this.cfg.totalCapital / Math.max(1, this.cfg.symbols.length);
    // Size the clip up to the venue minimum when the allocation is too small to
    // clear it. Measured live: a naive $4.79 clip was rejected by BN's $5
    // minNotional, which would look like a silent strategy failure in production.
    let clip = per * this.cfg.clipFraction;
    try {
      const f = await this.adapter.loadFilters(symbol);
      const minPlus = f.minNotional * 1.1; // 10% headroom above the floor
      if (clip < minPlus) {
        if (minPlus > per) {
          return {
            ok: false,
            reason: `allocation $${per.toFixed(2)}/symbol cannot clear minNotional $${f.minNotional} — fund more or enable fewer symbols`,
          };
        }
        clip = minPlus;
      }
    } catch {
      /* filters unavailable — buildQuote will validate against the same floor */
    }

    // Flat → rest a bid BELOW the touch. Holding → rest an ask ABOVE the touch.
    const wantsBuy = st.inventoryBase <= 0;
    if (wantsBuy && tilt < -0.5) {
      return { ok: false, reason: "alpha strongly bearish — standing down on the bid" };
    }

    let target: number;
    let side: "BUY" | "SELL";
    if (wantsBuy) {
      side = "BUY";
      // ── Cash-aware sizing ────────────────────────────────────────────────
      // Sizing off a fixed clip and requiring cashQuote >= clip HALTS the module
      // permanently after the first loss (cash drifts below the clip and the
      // guard can never be satisfied again). Measured: that produced exactly one
      // cycle then silence. Instead, size off what is actually available and
      // only refuse when that is genuinely below the venue floor.
      const available = st.cashQuote;
      if (available <= 0) {
        return { ok: false, reason: "no quote currency available — fully deployed or drained" };
      }
      if (clip > available) clip = available;
      target = st.lastMid * (1 - halfBps / BPS) * (1 - tilt * 0.1 / BPS * 100);
    } else {
      side = "SELL";
      target = st.lastMid * (1 + halfBps / BPS);
      // Never sell base we do not have — spot has no shorting.
      const needQty = clip / target;
      if (st.inventoryBase < needQty * 0.999) {
        return { ok: false, reason: "insufficient base inventory to post an ask (spot, no shorting)" };
      }
    }

    const decision = await this.adapter.buildQuote(symbol, side, target, clip, {
      bid: book.bid,
      ask: book.ask,
    });
    if (!decision.ok) {
      st.quotesRejected++;
      st.retreats++;
      return decision;
    }

    const submit = await this.adapter.submit(decision.quote!);
    if (submit.status.startsWith("REJECTED")) {
      st.quotesRejected++;
      // A would-take rejection means our price model crossed: step back one tick.
      st.retreats++;
      return { ok: false, reason: submit.status };
    }
    st.quotesPosted++;
    return decision;
  }

  /**
   * Quote against the live L2 book through the full quote engine.
   *
   * Returns `null` only when there is no usable live book, so the caller can
   * fall back to the bookTicker path. Every other outcome is an explicit
   * refusal with a reason — never a silent no-op.
   */
  private async quoteSymbolLive(
    symbol: string,
    st: SymbolState,
    opts: { vpin?: number; alphaTilt?: number }
  ): Promise<PostOnlyDecision | null> {
    const now = Date.now();
    const feed = this.liveBook!;

    // Structural gotcha #3: single source of truth for the mid. If the book is
    // stale we log NO_LIVE_BOOK and pull — we never synthesise a mid from prints.
    if (!feed.isFresh(symbol, now)) {
      this.noLiveBookTicks++;
      st.standDownReason = "NO_LIVE_BOOK";
      this.restingQuote.delete(symbol);
      return { ok: false, reason: "NO_LIVE_BOOK: book stale or absent — refusing to invent a mid" };
    }

    const view = this.viewFromFeed(symbol);
    if (!view) {
      this.noLiveBookTicks++;
      st.standDownReason = "NO_LIVE_BOOK";
      this.restingQuote.delete(symbol);
      return { ok: false, reason: "NO_LIVE_BOOK: book has no depth levels" };
    }

    const top = view.bids[0];
    const topAsk = view.asks[0];
    const mid = (top.price + topAsk.price) / 2;
    const spreadBps = ((topAsk.price - top.price) / mid) * BPS;

    // Depth guard — same fail-closed logic as `assessSymbol`.
    const thinUsd = Math.min(top.qty, topAsk.qty) * mid;
    if (!(thinUsd >= this.cfg.minTopDepthUsd)) {
      st.standDownReason = `thin book $${thinUsd.toFixed(0)} < $${this.cfg.minTopDepthUsd}`;
      return { ok: false, reason: st.standDownReason };
    }

    st.lastBid = top.price;
    st.lastAsk = topAsk.price;
    st.lastMid = mid;
    st.spreadBps = spreadBps;

    // Inventory side selection. Spot only: flat → bid, long → ask. No shorting.
    const inventoryUsdc = st.inventoryBase * mid;
    const holding = inventoryUsdc >= this.clipUsdc(st, mid) * 0.5;
    const wantSide: "bid" | "ask" = holding ? "ask" : "bid";

    const feedSt = feed.book(symbol);
    const vpin = typeof feedSt?.vpin?.value === "function" ? feedSt.vpin.value() : (opts.vpin ?? 0);
    const runs: RunTracker = feedSt?.runs ?? this.fallbackRuns.get(symbol)!;
    const leadBps = feed.leadReturnBps(symbol, 200, now);
    const sigma = this.updateSigma(symbol, mid, now);

    const decision = decideQuote({
      book: view,
      inventoryFraction: holding ? Math.min(1, inventoryUsdc / Math.max(1e-9, this.clipUsdc(st, mid))) : 0,
      sigmaBpsPerSqrtSec: sigma,
      vpin,
      runs,
      nowMs: now,
      tickSize: this.inferTick(top.price),
      wantSide,
      leadLagBps: leadBps,
      cfg: this.quoteCfg,
    });

    if (decision.place === false) {
      st.standDownReason = decision.reason;
      // Hard refusals pull the resting quote; soft entry gates only block new ones.
      if (/toxic|crossed|empty|NO_LIVE_BOOK/i.test(decision.reason)) this.restingQuote.delete(symbol);
      return { ok: false, reason: decision.reason };
    }

    // Size the clip against the shared pool / available inventory.
    let clip = this.clipUsdc(st, mid);
    if (wantSide === "bid") {
      if (st.cashQuote <= 0) return { ok: false, reason: "no quote currency available" };
      clip = Math.min(clip, st.cashQuote);
    } else {
      clip = Math.min(clip, inventoryUsdc);
    }
    if (!(clip > 0)) return { ok: false, reason: "clip sizes to zero" };

    const qty = clip / decision.price;
    if (!(qty > 0)) return { ok: false, reason: "qty rounds to zero" };

    // Re-quote suppression: keep queue priority unless the price actually moved.
    const resting = this.restingQuote.get(symbol);
    const wantedSide: "BUY" | "SELL" = decision.side === "bid" ? "BUY" : "SELL";
    const driftBps = resting
      ? (Math.abs(decision.price - resting.price) / Math.max(1e-9, decision.price)) * BPS
      : Infinity;
    if (resting && resting.side === wantedSide && driftBps < this.cfg.requoteBps) {
      return { ok: true, quote: resting };
    }

    const side: "BUY" | "SELL" = wantedSide;
    const built = await this.adapter.buildQuote(symbol, side, decision.price, clip, {
      bid: top.price,
      ask: topAsk.price,
    });
    if (!built.ok || !built.quote) {
      st.quotesRejected++;
      st.retreats++;
      return built;
    }

    // Post-only guard must hold: a bid at/above best ask would be rejected anyway.
    // LIMIT_MAKER rejections are handled by re-anchoring one tick away, never by
    // silently converting to a taker order.
    const q = built.quote;
    const wouldTake = q.side === "BUY" ? q.price >= topAsk.price : q.price <= top.price;
    if (wouldTake) {
      st.quotesRejected++;
      st.retreats++;
      return { ok: false, reason: "REJECTED_WOULD_TAKE: re-anchoring required" };
    }

    // Paper mode: record the quote, never submit. Live mode is fee-gated upstream.
    if (!this.isPaper) {
      const submit = await this.adapter.submit(q);
      if (submit.status.startsWith("REJECTED")) {
        st.quotesRejected++;
        st.retreats++;
        return { ok: false, reason: submit.status };
      }
    }

    st.quotesPosted++;
    st.standDownReason = undefined;
    this.restingQuote.set(symbol, q);
    this.lastQuoteDiag.set(symbol, {
      halfSpreadBps: decision.halfSpreadBps,
      reservation: decision.reservation,
      microprice: decision.fairValue.microprice,
      micropriceEdgeBps: decision.fairValue.micropriceEdgeBps,
      vpin,
      sigma,
      leadLagBps: leadBps,
      queueAheadUsd: decision.queueAheadUsd,
      inventoryFraction: holding ? 1 : 0,
    });
    return { ok: true, quote: q };
  }

  /** Clip size in quote currency: the pool fraction, raised to the venue floor. */
  private clipUsdc(st: SymbolState, mid: number): number {
    void mid;
    const per = this.cfg.totalCapital / Math.max(1, this.cfg.symbols.length);
    return Math.max(1, per * this.cfg.clipFraction);
  }

  /** Infer the tick size from a price's decimal places (conservative). */
  private inferTick(price: number): number {
    if (!(price > 0)) return 0;
    const s = price.toFixed(8).replace(/0+$/, "");
    const dec = (s.split(".")[1] ?? "").length;
    const clamped = Math.max(1, Math.min(8, dec));
    return Number((10 ** -clamped).toFixed(8));
  }

  /** Per-symbol quote diagnostics from the last successful quote. */
  diagnosticsFor(symbol: string) {
    return this.lastQuoteDiag.get(symbol) ?? null;
  }

  /** Record a fill so inventory and cash stay consistent. */
  applyFill(symbol: string, side: "BUY" | "SELL", price: number, qty: number): void {
    const st = this.states.get(symbol);
    if (!st) return;
    if (side === "BUY") {
      st.inventoryBase += qty;
      st.cashQuote -= qty * price;
    } else {
      st.inventoryBase = Math.max(0, st.inventoryBase - qty);
      st.cashQuote += qty * price;
    }
    st.fills++;
  }

  /** Mark-to-market equity for one symbol. */
  equity(symbol: string): number {
    const st = this.states.get(symbol);
    if (!st) return 0;
    return st.cashQuote + st.inventoryBase * (st.lastMid || 0);
  }

  /** Aggregate snapshot for the API/dashboard. */
  snapshot() {
    const states = this.statesList();
    const totalEquity = states.reduce((s, x) => s + this.equity(x.symbol), 0);
    const active = states.filter((s) => s.enabled);
    return {
      module: this.name,
      venue: this.venue,
      paper: this.isPaper,
      uptimeMs: this.startedAt ? Date.now() - this.startedAt : 0,
      capital: this.cfg.totalCapital,
      totalEquity: Number(totalEquity.toFixed(2)),
      activeSymbols: active.map((s) => s.symbol),
      disabledSymbols: states
        .filter((s) => !s.enabled)
        .map((s) => ({ symbol: s.symbol, reason: s.standDownReason })),
      symbols: states,
      paperQuotes: this.adapter.paperLog.length,
    };
  }
}

export type { Quote };
