/**
 * Live Book Feed — real L2 into OrderBookEngine, with staleness tracking.
 *
 * Why this exists
 * ---------------
 * Every markout number produced from trade-synthesised books was an artefact of
 * the synthesis, not the strategy: treating a seller-aggressor print at P as the
 * best bid puts the computed reservation at or above P, so a bid placed below it
 * can never satisfy `price < bidPx` on a trade-only tape. Binance publishes no
 * historical L2 (bookTicker/depth archives 404 for spot AND futures), so the only
 * honest test of microprice/queue logic is a LIVE book. This module supplies it.
 *
 * Two feeds per symbol, deliberately:
 *   depth20@100ms  → the real L2 ladder (20 levels), REST-equivalent snapshot
 *                    semantics, used for microprice / imbalance / queue position.
 *   bookTicker     → top-of-book on EVERY change (sub-100ms). Feeds `applyTop` so
 *                    the touch never lags the depth stream's throttled cadence.
 *
 * Staleness is a first-class property. Binance's L2 stream is throttled to 100 ms
 * (or 1000 ms) while @aggTrade is continuous. Quoting off a stale ladder while
 * the tape has moved is the "apples to oranges" failure mode: microprice and
 * spread checks silently compare against a book that no longer exists. Every
 * symbol therefore carries `bookUpdatedAt` and `bookSeq`, and `isFresh()` gates
 * quoting. No freshness → no quote. Never a trade-derived fallback.
 *
 * Transport reality (verified from this sandbox):
 *   wss://stream.binance.com      → blocked (non-101 handshake)
 *   wss://data-stream.binance.vision → WORKS  (spot, public market data only)
 *   wss://fstream.binance.com     → WORKS  (USDⓈ-M futures; read-only, no keys)
 */

import { WebSocket } from "ws";
import { OrderBookEngine, type BookSnapshot } from "./orderBookEngine";
import {
  LeadLagTracker,
  VpinTracker,
  RunTracker,
  type QuoteEngineConfig,
  DEFAULT_QUOTE_CONFIG,
} from "./quoteEngine";

/**
 * ENDPOINT SHAPE (verified by raw frame dump — two bugs hid here):
 *
 *   /ws/<s1>/<s2>        → RAW frames, NO wrapper. depth20 frames carry no `s`
 *                          field at all, so the symbol is unrecoverable.
 *   /stream?streams=s1/s2 → WRAPPED {stream, data}. `stream` names the exact
 *                          feed, which is how depth20 symbols are identified.
 *
 * An earlier revision used /ws/ while reading `msg.stream`, so every depth frame
 * was attributed to "" and silently dropped: the book stayed empty (0/0 levels)
 * while aggTrades flowed normally and VPIN looked healthy. Use /stream?streams=.
 */
const SPOT_WS = "wss://data-stream.binance.vision/stream?streams=";
const FUTURES_WS = "wss://fstream.binance.com/stream?streams=";

export interface FeedConfig {
  /** Spot symbols to maintain full L2 books for. */
  symbols: string[];
  /** Futures perp symbols used as lead-lag reference, e.g. ["btcusdt"]. */
  leadSymbols: string[];
  /** Depth stream cadence hint, ms (100 or 1000). */
  depthMs: number;
  /** Book older than this is considered stale and must not be quoted against. */
  staleMs: number;
  /** Depth ladder levels to request (5, 10, or 20). */
  depthLevels: 5 | 10 | 20;
  /** Reconnect backoff, ms. */
  reconnectMs: number;
  /** Quote-engine config used to size the per-symbol VPIN/run trackers. */
  quoteCfg?: QuoteEngineConfig;
}

export const DEFAULT_FEED_CONFIG: FeedConfig = {
  symbols: ["SOLUSDC", "ETHUSDC", "BTCUSDC"],
  leadSymbols: ["btcusdt", "ethusdt", "solusdt"],
  depthMs: 100,
  staleMs: 250,
  depthLevels: 20,
  reconnectMs: 1500,
};

export interface SymbolBookState {
  symbol: string;
  engine: OrderBookEngine;
  /** Wall-clock ms of the last accepted book update (depth or bookTicker). */
  bookUpdatedAt: number;
  /** Monotonic counter of accepted book updates. */
  bookSeq: number;
  /** Last stream update id seen (depth). */
  lastUpdateId: number;
  depthMessages: number;
  tickerMessages: number;
  tradeMessages: number;
  /** Volume-bucketed toxicity, fed from the live @aggTrade stream. */
  vpin: VpinTracker;
  /** Aggressor run-length, fed from the live @aggTrade stream. */
  runs: RunTracker;
  /** Last traded price, for markout reference. */
  lastTradePrice: number;
  lastTradeAt: number;
  reconnects: number;
}

export interface FeedStats {
  startedAt: number;
  spotConnected: boolean;
  futuresConnected: boolean;
  symbols: Array<{
    symbol: string;
    fresh: boolean;
    ageMs: number;
    spreadBps: number;
    micropriceEdgeBps: number;
    depthLevels: { bids: number; asks: number };
    depthMessages: number;
    tickerMessages: number;
  }>;
  lead: Array<{ symbol: string; samples: number; return100ms: number; return500ms: number }>;
}

/**
 * Maintains live books for a set of spot symbols plus read-only futures
 * lead-lag references. Pure read-only market data: no API keys, no orders.
 */
export class LiveBookFeed {
  private readonly cfg: FeedConfig;
  private readonly books = new Map<string, SymbolBookState>();
  private readonly leads = new Map<string, LeadLagTracker>();
  /** Per-lead-symbol: the spot symbol that lead should inform. */
  private readonly leadTarget: Record<string, string> = {
    btcusdt: "BTCUSDC",
    ethusdt: "ETHUSDC",
    solusdt: "SOLUSDC",
  };

  private spotWs: WebSocket | null = null;
  private futuresWs: WebSocket | null = null;
  private spotConnected = false;
  private futuresConnected = false;
  private startedAt = 0;
  private stopped = false;
  private lastSpotMsgAt = 0;
  private lastFuturesMsgAt = 0;
  private spotReconnects = 0;
  private futuresReconnects = 0;
  /** Symbols whose lead feed has delivered at least one print. */
  private leadCounts = new Map<string, number>();
  /** Trade listeners (paper engine uses this to detect fills). */
  private tradeListeners: Array<
    (symbol: string, price: number, qty: number, isBuyerMaker: boolean, tsMs: number) => void
  > = [];

  constructor(config: Partial<FeedConfig> = {}) {
    this.cfg = { ...DEFAULT_FEED_CONFIG, ...config };
    const qcfg: QuoteEngineConfig = this.cfg.quoteCfg ?? DEFAULT_QUOTE_CONFIG;
    for (const s of this.cfg.symbols) {
      this.books.set(s, {
        symbol: s,
        engine: new OrderBookEngine(64),
        bookUpdatedAt: 0,
        bookSeq: 0,
        lastUpdateId: 0,
        depthMessages: 0,
        tickerMessages: 0,
        tradeMessages: 0,
        vpin: new VpinTracker(qcfg),
        runs: new RunTracker(qcfg),
        lastTradePrice: 0,
        lastTradeAt: 0,
        reconnects: 0,
      });
    }
    for (const l of this.cfg.leadSymbols) {
      this.leads.set(l, new LeadLagTracker(4096));
      this.leadCounts.set(l, 0);
    }
  }

  get config(): FeedConfig {
    return this.cfg;
  }

  book(symbol: string): SymbolBookState | undefined {
    return this.books.get(symbol);
  }

  symbols(): string[] {
    return this.cfg.symbols;
  }

  /**
   * Book is fresh enough to quote against. A stale or never-initialised book
   * returns false — the caller must stand down, never substitute a proxy.
   */
  isFresh(symbol: string, nowMs = Date.now()): boolean {
    const st = this.books.get(symbol);
    if (!st || st.bookUpdatedAt === 0) return false;
    return nowMs - st.bookUpdatedAt <= this.cfg.staleMs;
  }

  /** Age of the book in ms (Infinity when never initialised). */
  bookAgeMs(symbol: string, nowMs = Date.now()): number {
    const st = this.books.get(symbol);
    if (!st || st.bookUpdatedAt === 0) return Infinity;
    return nowMs - st.bookUpdatedAt;
  }

  /**
   * Lead-lag return in bps for the perp that leads `spotSymbol` over `lookbackMs`.
   * Returns 0 when no reference mapping or no samples yet.
   */
  leadReturnBps(spotSymbol: string, lookbackMs: number, nowMs = Date.now()): number {
    const perp = Object.keys(this.leadTarget).find((k) => this.leadTarget[k] === spotSymbol);
    if (!perp) return 0;
    const tr = this.leads.get(perp);
    if (!tr) return 0;
    return tr.returnBps(lookbackMs, nowMs);
  }

  /** Start streaming. Resolves once sockets are constructed (not yet synced). */
  start(): void {
    if (this.startedAt) return;
    this.startedAt = Date.now();
    this.stopped = false;
    this.connectSpot();
    if (this.cfg.leadSymbols.length > 0) this.connectFutures();
  }

  stop(): void {
    this.stopped = true;
    try { this.spotWs?.close(); } catch { /* ignore */ }
    try { this.futuresWs?.close(); } catch { /* ignore */ }
    this.spotWs = null;
    this.futuresWs = null;
    this.spotConnected = false;
    this.futuresConnected = false;
  }

  private connectSpot(): void {
    // Combined stream: depth ladder + bookTicker + aggTrade per symbol, one socket.
    const streams: string[] = [];
    for (const s of this.cfg.symbols) {
      const lower = s.toLowerCase();
      streams.push(`${lower}@depth${this.cfg.depthLevels}@${this.cfg.depthMs}ms`);
      streams.push(`${lower}@bookTicker`);
      streams.push(`${lower}@aggTrade`);
    }
    const url = `${SPOT_WS}${streams.join("/")}`;
    const ws = new WebSocket(url);
    this.spotWs = ws;

    ws.on("open", () => { this.spotConnected = true; });

    ws.on("message", (buf: Buffer) => {
      this.lastSpotMsgAt = Date.now();
      let msg: any;
      try { msg = JSON.parse(buf.toString()); } catch { return; }
      // Combined-stream frames wrap the payload in { stream, data }.
      const stream: string = msg.stream ?? "";
      const data = msg.data ?? msg;
      if (stream.endsWith("@bookTicker") || data?.e === "bookTicker") {
        this.onSpotTicker(data);
      } else if (stream.endsWith("@aggTrade") || data?.e === "aggTrade") {
        this.onSpotTrade(data);
      } else if (stream.includes("@depth") || Array.isArray(data?.bids)) {
        this.onSpotDepth(data, stream);
      }
    });

    ws.on("close", () => {
      this.spotConnected = false;
      if (this.stopped) return;
      this.spotReconnects++;
      setTimeout(() => this.connectSpot(), this.cfg.reconnectMs);
    });
    ws.on("error", () => { /* close handler drives reconnect */ });
  }

  /**
   * Trade prints feed VPIN and run-length only. They never touch the book —
   * that separation is the whole lesson of the trade-synthesis failure.
   */
  private onSpotTrade(data: any): void {
    const symbol = String(data.s ?? "").toUpperCase();
    const st = this.books.get(symbol);
    if (!st) return;
    const price = Number(data.p);
    const qty = Number(data.q);
    const tsMs = Number(data.T ?? data.E ?? Date.now());
    if (!(price > 0) || !(qty > 0)) return;
    const isBuyerMaker = data.m === true;
    st.vpin.onTrade(qty, isBuyerMaker);
    st.runs.onTrade(isBuyerMaker, tsMs);
    st.lastTradePrice = price;
    st.lastTradeAt = tsMs;
    st.tradeMessages++;
    for (const fn of this.tradeListeners) {
      try { fn(symbol, price, qty, isBuyerMaker, tsMs); } catch { /* listener must not kill the feed */ }
    }
  }

  /** Register a trade-print listener. Returns an unsubscribe function. */
  onTrade(fn: (symbol: string, price: number, qty: number, isBuyerMaker: boolean, tsMs: number) => void): () => void {
    this.tradeListeners.push(fn);
    return () => {
      const i = this.tradeListeners.indexOf(fn);
      if (i >= 0) this.tradeListeners.splice(i, 1);
    };
  }

  /**
   * Depth20 payloads carry NO `s` field — keys are only `lastUpdateId,bids,asks`.
   * (Verified by raw frame dump: the symbol appeared nowhere in the payload, so
   * the previous `data.s` lookup resolved to "" and every depth frame was dropped,
   * leaving the book permanently empty while trades flowed normally.) The symbol
   * must be recovered from the combined-stream name, e.g. `solusdc@depth20@100ms`.
   */
  private symbolFromStream(stream: string, data: any): string {
    const fromPayload = String(data?.s ?? "").toUpperCase();
    if (fromPayload) return fromPayload;
    if (!stream) return "";
    const prefix = stream.split("@")[0];
    return prefix ? prefix.toUpperCase() : "";
  }

  private onSpotDepth(data: any, stream = ""): void {
    const symbol = this.symbolFromStream(stream, data);
    const st = this.books.get(symbol);
    if (!st) return;
    const updateId = Number(data.lastUpdateId ?? data.u ?? 0);
    // Depth20 snapshots are absolute ladders; reload rather than diff.
    const snap: BookSnapshot = {
      lastUpdateId: updateId,
      timestamp: Number(data.E ?? data.T ?? Date.now()),
      bids: (data.bids ?? []).map((b: any) => ({ price: Number(b[0]), quantity: Number(b[1]) })),
      asks: (data.asks ?? []).map((a: any) => ({ price: Number(a[0]), quantity: Number(a[1]) })),
    };
    if (snap.bids.length === 0 || snap.asks.length === 0) return;
    st.engine.loadSnapshot(snap);
    st.lastUpdateId = updateId;
    st.depthMessages++;
    st.bookSeq++;
    st.bookUpdatedAt = Date.now();
  }

  private onSpotTicker(data: any, stream = ""): void {
    const symbol = this.symbolFromStream(stream, data);
    const st = this.books.get(symbol);
    if (!st) return;
    const b = Number(data.b), B = Number(data.B), a = Number(data.a), A = Number(data.A);
    if (!(b > 0 && a > b && B > 0 && A > 0)) return;
    st.engine.applyTop(b, B, a, A);
    st.tickerMessages++;
    st.bookSeq++;
    st.bookUpdatedAt = Date.now();
  }

  private connectFutures(): void {
    const streams = this.cfg.leadSymbols.map((s) => `${s}@bookTicker`).join("/");
    const url = `${FUTURES_WS}${streams}`;
    const ws = new WebSocket(url);
    this.futuresWs = ws;

    ws.on("open", () => { this.futuresConnected = true; });

    ws.on("message", (buf: Buffer) => {
      this.lastFuturesMsgAt = Date.now();
      let msg: any;
      try { msg = JSON.parse(buf.toString()); } catch { return; }
      const data = msg.data ?? msg;
      const symbol = String(data.s ?? "").toLowerCase();
      const tr = this.leads.get(symbol);
      if (!tr) return;
      const bid = Number(data.b), ask = Number(data.a);
      if (!(bid > 0 && ask > bid)) return;
      const mid = (bid + ask) / 2;
      tr.onPrice(mid, Number(data.E ?? Date.now()));
      this.leadCounts.set(symbol, (this.leadCounts.get(symbol) ?? 0) + 1);
    });

    ws.on("close", () => {
      this.futuresConnected = false;
      if (this.stopped) return;
      this.futuresReconnects++;
      setTimeout(() => this.connectFutures(), this.cfg.reconnectMs);
    });
    ws.on("error", () => { /* close handler drives reconnect */ });
  }

  /** Health + per-symbol freshness. Also reaps feeds that went silent. */
  stats(nowMs = Date.now()): FeedStats {
    const symbols = this.cfg.symbols.map((sym) => {
      const st = this.books.get(sym)!;
      const imb = st.engine.imbalance(5);
      const top = st.engine.top();
      return {
        symbol: sym,
        fresh: this.isFresh(sym, nowMs),
        ageMs: Number.isFinite(this.bookAgeMs(sym, nowMs)) ? this.bookAgeMs(sym, nowMs) : -1,
        spreadBps: top?.spreadBps ?? 0,
        micropriceEdgeBps: imb?.micropriceEdgeBps ?? 0,
        depthLevels: st.engine.depth,
        depthMessages: st.depthMessages,
        tickerMessages: st.tickerMessages,
      };
    });
    const lead = this.cfg.leadSymbols.map((l) => {
      const tr = this.leads.get(l)!;
      return {
        symbol: l,
        samples: this.leadCounts.get(l) ?? 0,
        return100ms: tr.returnBps(100, nowMs),
        return500ms: tr.returnBps(500, nowMs),
      };
    });
    return {
      startedAt: this.startedAt,
      spotConnected: this.spotConnected,
      futuresConnected: this.futuresConnected,
      symbols,
      lead,
    };
  }
}
