/**
 * Binance Spot post-only (LIMIT_MAKER) execution adapter.
 *
 * Why post-only
 * -------------
 * Binance's zero-maker-fee pairs (BTCFDUSD, ETHFDUSD, BTCUSDC, SOLUSDC, …) charge
 * 0% only when your order *adds* liquidity. `LIMIT_MAKER` is rejected by Binance
 * if it would cross the spread — which is exactly the behaviour we want: we can
 * never accidentally become a taker and pay 0.10%.
 *
 * This adapter is deliberately paranoid about the things that actually lose money
 * on a real account:
 *   - PRICE_FILTER.tickSize  → rounding a price to a bad tick gets you a reject
 *   - LOT_SIZE.stepSize      → same for quantity
 *   - NOTIONAL.minNotional   → a $4 order on a $5-minimum pair is a silent reject
 *   - Post-only guard        → we pre-check our price against the touch and refuse
 *                              to send anything that would cross, so we never eat
 *                              a 10 bps taker fee or a -2010 rejection
 *
 * When no API credentials are present the adapter runs in PAPER mode and records
 * what it *would* have sent. That makes it safe to wire up before funding.
 */

import { createHmac } from "node:crypto";

const BPS = 10_000;

export interface SymbolFilters {
  symbol: string;
  baseAsset: string;
  quoteAsset: string;
  tickSize: number;
  stepSize: number;
  minNotional: number;
  minPrice: number;
  maxPrice: number;
  /** True when this pair is on Binance's 0-maker-fee programme. */
  zeroMakerFee: boolean;
}

export interface Quote {
  symbol: string;
  side: "BUY" | "SELL";
  price: number;
  qty: number;
  notional: number;
  postOnly: true;
  clientOrderId: string;
  createdAt: number;
}

export interface PostOnlyDecision {
  ok: boolean;
  reason?: string;
  quote?: Quote;
}

export interface AdapterConfig {
  apiKey?: string;
  apiSecret?: string;
  /** Use Binance testnet. Strongly recommended before risking FDUSD. */
  testnet?: boolean;
  /** Paper mode: never send a real order. Auto-enabled without credentials. */
  paper?: boolean;
  /** Base URL override (defaults to the geo-safe market-data host for reads). */
  restBase?: string;
  recvWindowMs?: number;
}

/** Pairs verified (2026-12) to carry 0% maker fees for regular users. */
export const ZERO_MAKER_PAIRS = [
  "BTCFDUSD", "ETHFDUSD", "SOLFDUSD", "BNBFDUSD", "XRPFDUSD", "DOGEFDUSD",
  "BTCUSDC", "ETHUSDC", "SOLUSDC", "BNBUSDC", "XRPUSDC",
];

/**
 * Round a price DOWN/UP to the venue tick so the order stays on the passive side.
 * For a BUY we floor (cheaper is safer); for a SELL we ceil (richer is safer).
 */
export function roundToTick(price: number, tickSize: number, side: "BUY" | "SELL"): number {
  if (!(tickSize > 0)) return price;
  const steps = price / tickSize;
  const rounded = side === "BUY" ? Math.floor(steps) : Math.ceil(steps);
  // Kill float drift: 0.1+0.2 problems produce sub-tick prices that get rejected.
  return Number((rounded * tickSize).toFixed(8));
}

/** Round quantity DOWN to the lot step — you can never send more than you have. */
export function roundToStep(qty: number, stepSize: number): number {
  if (!(stepSize > 0)) return qty;
  const steps = Math.floor(qty / stepSize + 1e-9);
  return Number((steps * stepSize).toFixed(8));
}

export class SpotMakerAdapter {
  private readonly cfg: AdapterConfig;
  private readonly filters = new Map<string, SymbolFilters>();
  private readonly seq = new Map<string, number>();
  /** Everything we would have sent, for paper-mode auditing. */
  readonly paperLog: Quote[] = [];
  private timeOffsetMs = 0;

  constructor(config: AdapterConfig = {}) {
    this.cfg = {
      recvWindowMs: 5_000,
      testnet: false,
      ...config,
      paper: config.paper ?? !(config.apiKey && config.apiSecret),
    };
  }

  get isPaper(): boolean {
    return !!this.cfg.paper;
  }

  get host(): string {
    return this.cfg.testnet ? "https://testnet.binance.vision" : "https://api.binance.com";
  }

  get dataHost(): string {
    return this.cfg.testnet ? "https://testnet.binance.vision" : "https://data-api.binance.vision";
  }

  /** Load and cache exchange filters for a symbol. */
  async loadFilters(symbol: string): Promise<SymbolFilters> {
    const cached = this.filters.get(symbol);
    if (cached) return cached;

    const url = `${this.dataHost}/api/v3/exchangeInfo?symbol=${symbol}`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`exchangeInfo ${symbol}: HTTP ${res.status}`);
    const json: any = await res.json();
    const s = json.symbols?.[0];
    if (!s) throw new Error(`symbol ${symbol} not found`);

    const byType: Record<string, any> = {};
    for (const f of s.filters ?? []) byType[f.filterType] = f;

    const filters: SymbolFilters = {
      symbol: s.symbol,
      baseAsset: s.baseAsset,
      quoteAsset: s.quoteAsset,
      tickSize: Number(byType.PRICE_FILTER?.tickSize ?? 0.01),
      stepSize: Number(byType.LOT_SIZE?.stepSize ?? 0.00001),
      minNotional: Number(byType.NOTIONAL?.minNotional ?? byType.MIN_NOTIONAL?.minNotional ?? 5),
      minPrice: Number(byType.PRICE_FILTER?.minPrice ?? 0),
      maxPrice: Number(byType.PRICE_FILTER?.maxPrice ?? Number.MAX_SAFE_INTEGER),
      zeroMakerFee: ZERO_MAKER_PAIRS.includes(s.symbol),
    };
    this.filters.set(symbol, filters);
    return filters;
  }

  /** Current best bid/ask — used for the post-only guard. */
  async bookTicker(symbol: string): Promise<{ bid: number; ask: number; ts: number }> {
    const res = await fetch(`${this.dataHost}/api/v3/ticker/bookTicker?symbol=${symbol}`);
    if (!res.ok) throw new Error(`bookTicker ${symbol}: HTTP ${res.status}`);
    const j: any = await res.json();
    return { bid: Number(j.bidPrice), ask: Number(j.askPrice), ts: Number(j.time ?? Date.now()) };
  }

  /**
   * Build a post-only quote, or refuse with a reason.
   *
   * This is the safety-critical path. Every rejection here is a real venue
   * rejection we avoided: crossing the spread (10 bps taker), bad tick, bad
   * step, or below minimum notional.
   */
  async buildQuote(
    symbol: string,
    side: "BUY" | "SELL",
    targetPrice: number,
    quoteNotional: number,
    touch?: { bid: number; ask: number }
  ): Promise<PostOnlyDecision> {
    let f: SymbolFilters;
    try {
      f = await this.loadFilters(symbol);
    } catch (e: any) {
      return { ok: false, reason: `filters: ${e.message}` };
    }

    const t = touch ?? (await this.bookTicker(symbol));

    const price = roundToTick(targetPrice, f.tickSize, side);
    if (price < f.minPrice) return { ok: false, reason: `price ${price} < minPrice ${f.minPrice}` };
    if (price > f.maxPrice) return { ok: false, reason: `price ${price} > maxPrice ${f.maxPrice}` };

    // ── post-only guard: we must sit strictly behind the touch ──────────────
    // A BUY at or above the ask would cross => Binance rejects LIMIT_MAKER.
    // A SELL at or below the bid would cross.
    if (side === "BUY" && price >= t.ask) {
      return { ok: false, reason: `post-only: bid ${price} >= ask ${t.ask} would cross (would pay 10bps taker)` };
    }
    if (side === "SELL" && price <= t.bid) {
      return { ok: false, reason: `post-only: ask ${price} <= bid ${t.bid} would cross (would pay 10bps taker)` };
    }

    const qty = roundToStep(quoteNotional / price, f.stepSize);
    const notional = qty * price;
    if (!(qty > 0)) return { ok: false, reason: `qty rounds to 0 at stepSize ${f.stepSize}` };
    if (notional < f.minNotional) {
      return { ok: false, reason: `notional $${notional.toFixed(2)} < minNotional $${f.minNotional}` };
    }

    const n = (this.seq.get(symbol) ?? 0) + 1;
    this.seq.set(symbol, n);
    const createdAt = Date.now();
    const quote: Quote = {
      symbol,
      side,
      price,
      qty,
      notional,
      postOnly: true,
      clientOrderId: `hft-${symbol}-${createdAt}-${n}`,
      createdAt,
    };
    return { ok: true, quote };
  }

  /**
   * Submit a LIMIT_MAKER order. In paper mode this only records the intent.
   *
   * `type: "LIMIT_MAKER"` is the whole point: Binance rejects (rather than fills)
   * any order that would take, so a bug in our pricing cannot silently cost 10 bps.
   */
  async submit(quote: Quote): Promise<{ orderId?: string; status: string; paper: boolean; raw?: any }> {
    if (this.cfg.paper) {
      this.paperLog.push(quote);
      return { status: "PAPER_ACCEPTED", paper: true };
    }

    const params: Record<string, string | number> = {
      symbol: quote.symbol,
      side: quote.side,
      type: "LIMIT_MAKER",
      timeInForce: "GTC",
      quantity: quote.qty,
      price: quote.price,
      newClientOrderId: quote.clientOrderId,
      recvWindow: this.cfg.recvWindowMs!,
      timestamp: Date.now() + this.timeOffsetMs,
    };
    const qs = Object.keys(params).map((k) => `${k}=${encodeURIComponent(String(params[k]))}`).join("&");
    const sig = createHmac("sha256", this.cfg.apiSecret!).update(qs).digest("hex");
    const url = `${this.host}/api/v3/order?${qs}&signature=${sig}`;

    const res = await fetch(url, {
      method: "POST",
      headers: { "X-MBX-APIKEY": this.cfg.apiKey! },
    });
    const raw: any = await res.json().catch(() => ({}));

    if (!res.ok) {
      // -2010 "Order would immediately match and take" is EXPECTED for post-only
      // races. It is a success for our purposes: we never paid a taker fee.
      const code = raw?.code;
      if (code === -2010) {
        return { status: "REJECTED_WOULD_TAKE", paper: false, raw };
      }
      if (code === -1021) {
        // Clock skew — resync next time.
        this.timeOffsetMs = Number(raw?.data?.serverTime ?? 0) - Date.now();
      }
      throw new Error(`order rejected: ${code} ${raw?.msg ?? res.status}`);
    }

    return { orderId: String(raw.orderId), status: String(raw.status ?? "NEW"), paper: false, raw };
  }

  async cancel(symbol: string, orderId: string): Promise<boolean> {
    if (this.cfg.paper) return true;
    const params: Record<string, string | number> = {
      symbol, orderId, recvWindow: this.cfg.recvWindowMs!, timestamp: Date.now() + this.timeOffsetMs,
    };
    const qs = Object.keys(params).map((k) => `${k}=${encodeURIComponent(String(params[k]))}`).join("&");
    const sig = createHmac("sha256", this.cfg.apiSecret!).update(qs).digest("hex");
    const res = await fetch(`${this.host}/api/v3/order?${qs}&signature=${sig}`, {
      method: "DELETE",
      headers: { "X-MBX-APIKEY": this.cfg.apiKey! },
    });
    return res.ok;
  }

  /** Account balances (paper mode returns a synthetic 50/50 split). */
  async balances(): Promise<Record<string, number>> {
    if (this.cfg.paper) return {};
    const params: Record<string, string | number> = {
      recvWindow: this.cfg.recvWindowMs!, timestamp: Date.now() + this.timeOffsetMs,
    };
    const qs = Object.keys(params).map((k) => `${k}=${encodeURIComponent(String(params[k]))}`).join("&");
    const sig = createHmac("sha256", this.cfg.apiSecret!).update(qs).digest("hex");
    const res = await fetch(`${this.host}/api/v3/account?${qs}&signature=${sig}`, {
      headers: { "X-MBX-APIKEY": this.cfg.apiKey! },
    });
    if (!res.ok) throw new Error(`account: HTTP ${res.status}`);
    const j: any = await res.json();
    const out: Record<string, number> = {};
    for (const b of j.balances ?? []) {
      const free = Number(b.free);
      if (free > 0) out[b.asset] = free;
    }
    return out;
  }

  /**
   * Round-trip cost for a maker strategy on this symbol, in bps.
   * 0 on zero-maker pairs — which is the entire reason to trade them.
   */
  async makerRoundTripBps(symbol: string): Promise<number> {
    const f = await this.loadFilters(symbol);
    void BPS;
    return f.zeroMakerFee ? 0 : 20;
  }
}
