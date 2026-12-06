import "dotenv/config";
import express from "express";
import cors from "cors";
import http from "http";
import path from "path";
import { fileURLToPath } from "url";
import { WebSocketServer, WebSocket } from "ws";
import { MarketDataService, type Candle } from "./exchangeService";
import { runFullPipeline } from "./pipeline";
import { getDb } from "./db";
import authRouter from "./auth";
import { authMiddleware } from "./auth";
import walletRouter from "./wallet";
import mpesaRouter from "./mpesa";
import apiKeysRouter from "./apiKeys";
import tradingConfigRouter from "./tradingConfig";
import mt5BridgeRouter from "./mt5Bridge";
import chainRouter from "./cypherChain";
import { runAiCycle } from "./aiTrader";
import { getRate } from "./rates";
import { runAnalysisSnapshot } from "./snapshotService";

let SUPPORTED_EXCHANGES: string[] = [];
import("./exchangeManager").then(m => { SUPPORTED_EXCHANGES = m.SUPPORTED_EXCHANGES; });

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, "../public")));

const PORT = parseInt(process.env.PORT ?? "4000", 10);

const market = new MarketDataService(
  true,
  process.env.BINANCE_API_KEY,
  process.env.BINANCE_API_SECRET
);

const TOP_50_SYMBOLS = [
  "BTC", "ETH", "BNB", "SOL", "XRP", "DOGE", "ADA", "AVAX", "DOT", "LINK",
  "MATIC", "UNI", "SHIB", "LTC", "BCH", "ATOM", "FIL", "APT", "ARB", "OP",
  "NEAR", "INJ", "SUI", "SEI", "TIA", "RUNE", "FTM", "ALGO", "SAND", "MANA",
  "AAVE", "MKR", "CRV", "SNX", "COMP", "ENS", "GRT", "IMX", "MANTA", "WLD",
  "PEPE", "FLOKI", "BONK", "WIF", "ORDI", "STX", "MNT", "JUP", "PYTH", "ONDO",
];

// ── Inline technical indicators ───────────────────────────────────────────
function sma(values: number[], period: number): number[] {
  const out: number[] = new Array(values.length).fill(NaN);
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i];
    if (i >= period) sum -= values[i - period];
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

function rsi(closes: number[], period = 14): number[] {
  const out: number[] = new Array(closes.length).fill(NaN);
  if (closes.length < period + 1) return out;
  let gainSum = 0;
  let lossSum = 0;
  for (let i = 1; i <= period; i++) {
    const d = closes[i] - closes[i - 1];
    if (d > 0) gainSum += d; else lossSum -= d;
  }
  let avgGain = gainSum / period;
  let avgLoss = lossSum / period;
  out[period] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  for (let i = period + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    avgGain = (avgGain * (period - 1) + Math.max(d, 0)) / period;
    avgLoss = (avgLoss * (period - 1) + Math.max(-d, 0)) / period;
    out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  }
  return out;
}

// ── Auth & User Routes ────────────────────────────────────────────────────
app.use("/api/auth", authRouter);
app.use("/api/wallet", walletRouter);
app.use("/api/mpesa", mpesaRouter);
app.use("/api/keys", apiKeysRouter);
app.use("/api/trading", tradingConfigRouter);
app.use("/api/mt5", mt5BridgeRouter);

// ── CypherChain (post-quantum testnet) ────────────────────────────────────
// Proxies the local PQChain node. Every payload is stamped realValue:false —
// this is a testnet whose own readiness report is 0/12 mainnet gates.
app.use("/api/chain", chainRouter);

// ── Unified Algorithm Snapshot (all 85 api/lib modules) ───────────────────
app.get("/api/snapshot/:symbol", async (req, res) => {
  try {
    const tf = (req.query.timeframe as string) || "1d";
    const limit = parseInt((req.query.limit as string) || "120", 10);
    const snap = await runAnalysisSnapshot(req.params.symbol, tf, limit);
    res.json({ ok: true, ...snap });
  } catch (e: any) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ── Supported exchanges ───────────────────────────────────────────────────
app.get("/api/exchanges", (_req, res) => {
  res.json({ ok: true, exchanges: SUPPORTED_EXCHANGES });
});

// ── Health ──────────────────────────────────────────────────────────────────
app.get("/health", (_req, res) => {
  res.json({
    status: "ok",
    name: "cypher-runtime",
    version: "2.0.0",
    mode: "real",
    source: "live-binance",
    currencies: TOP_50_SYMBOLS.length,
    timestamp: new Date().toISOString(),
  });
});

// ── Live market data ────────────────────────────────────────────────────────
app.get("/api/ticker/:symbol", async (req, res) => {
  try {
    const ticker = await market.fetchTicker(req.params.symbol);
    res.json({ ok: true, source: "live-binance", data: ticker });
  } catch (e: any) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.get("/api/tickers", async (_req, res) => {
  try {
    const tickers = await Promise.all(
      TOP_50_SYMBOLS.slice(0, 20).map((s) =>
        market.fetchTicker(s).catch(() => null)
      )
    );
    const live = tickers.filter(Boolean);
    if (live.length > 0) {
      return res.json({ ok: true, source: "live-binance", count: live.length, data: live });
    }
    // Fallback: use portfolio scan data
    const fallback = await Promise.all(
      TOP_50_SYMBOLS.slice(0, 20).map(async (s) => {
        try {
          const candles = await market.fetchOHLCV(s, "1d", 2);
          if (candles.length === 0) return null;
          const last = candles[candles.length - 1];
          return { symbol: `${s}/USDT`, bid: last.close, ask: last.close, last: last.close, baseVolume: last.volume, quoteVolume: last.volume * last.close, timestamp: last.timestamp };
        } catch { return null; }
      })
    );
    const fb = fallback.filter(Boolean);
    res.json({ ok: true, source: fb.length > 0 ? "cached-ohlcv" : "empty", count: fb.length, data: fb });
  } catch (e: any) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.get("/api/top50", (_req, res) => {
  res.json({ ok: true, count: TOP_50_SYMBOLS.length, symbols: TOP_50_SYMBOLS });
});

app.get("/api/ohlcv/:symbol/:timeframe/:limit?", async (req, res) => {
  try {
    const limit = parseInt(req.params.limit ?? "200", 10);
    const candles = await market.fetchOHLCV(
      req.params.symbol,
      req.params.timeframe,
      limit
    );
    res.json({ ok: true, source: "live-binance", count: candles.length, data: candles });
  } catch (e: any) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.get("/api/orderbook/:symbol/:limit?", async (req, res) => {
  try {
    const limit = parseInt(req.params.limit ?? "20", 10);
    const book = await market.fetchOrderBook(req.params.symbol, limit);
    res.json({ ok: true, source: "live-binance", data: book });
  } catch (e: any) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ── Portfolio scan ──────────────────────────────────────────────────────────
app.get("/api/portfolio/scan", async (_req, res) => {
  try {
    const results: any[] = [];
    for (let i = 0; i < TOP_50_SYMBOLS.length; i += 5) {
      const batch = TOP_50_SYMBOLS.slice(i, i + 5);
      const batchResults = await Promise.all(
        batch.map(async (symbol) => {
          try {
            const candles = await market.fetchOHLCV(symbol, "1d", 60);
            if (candles.length < 30) return { symbol, error: "insufficient data" };
            const closes = candles.map((c) => c.close);
            const currentPrice = closes[closes.length - 1];
            const sma10 = sma(closes, 10);
            const sma30 = sma(closes, 30);
            const rsi14 = rsi(closes, 14);
            const lastRsi = rsi14[rsi14.length - 1];
            const lastSma10 = sma10[sma10.length - 1];
            const lastSma30 = sma30[sma30.length - 1];
            const priceChange7d = ((currentPrice - closes[Math.max(0, closes.length - 8)]) / closes[Math.max(0, closes.length - 8)]) * 100;
            const signal = lastSma10 > lastSma30 && lastRsi < 70 ? "BUY" : lastSma10 < lastSma30 && lastRsi > 30 ? "SELL" : "HOLD";
            return { symbol, price: currentPrice, change7d: Math.round(priceChange7d * 100) / 100, rsi: Math.round((lastRsi ?? 50) * 10) / 10, signal, sma10: lastSma10, sma30: lastSma30 };
          } catch { return { symbol, error: "fetch failed" }; }
        })
      );
      results.push(...batchResults);
      if (i + 5 < TOP_50_SYMBOLS.length) await new Promise((r) => setTimeout(r, 500));
    }
    const buys = results.filter((r) => r.signal === "BUY");
    const sells = results.filter((r) => r.signal === "SELL");
    res.json({ ok: true, timestamp: new Date().toISOString(), summary: { total: results.length, buys: buys.length, sells: sells.length, holds: results.length - buys.length - sells.length }, opportunities: buys.sort((a: any, b: any) => (b.change7d ?? 0) - (a.change7d ?? 0)), data: results });
  } catch (e: any) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ── Full pipeline ──────────────────────────────────────────────────────────
app.get("/api/pipeline", async (req, res) => {
  try {
    const fs = await import("fs");
    const cachedPath = path.join(__dirname, "../data/pipeline-result.json");
    if (fs.existsSync(cachedPath) && !req.query.refresh) {
      const data = JSON.parse(fs.readFileSync(cachedPath, "utf-8"));
      return res.json({ ok: true, cached: true, data });
    }
    const result = await runFullPipeline((req.query.symbol as string) ?? "BTC");
    res.json({ ok: true, cached: false, data: result });
  } catch (e: any) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.post("/api/pipeline", async (req, res) => {
  try {
    const result = await runFullPipeline(req.body.symbol ?? "BTC");
    res.json({ ok: true, data: result });
  } catch (e: any) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ── High-frequency trading ─────────────────────────────────────────────────
app.get("/api/hft/result", async (req, res) => {
  try {
    const fs = await import("fs");
    const cachedPath = path.join(__dirname, "../data/hft-result.json");
    if (!fs.existsSync(cachedPath)) {
      return res.status(404).json({
        ok: false,
        error: "No HFT result yet. Run: cd runtime && npx tsx scripts/hft-backtest.ts",
      });
    }
    const data = JSON.parse(fs.readFileSync(cachedPath, "utf-8"));
    res.json({ ok: true, data });
  } catch (e: any) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.get("/api/hft/status", (_req, res) => {
  res.json({
    ok: true,
    engine: "Learned-alpha HFT (RLS online learning + L2 book reconstruction)",
    venue: "Binance spot (post-only LIMIT_MAKER, 0% maker)",
    components: {
      clock: "api/lib/hft/lowLatencyCore.ts (process.hrtime.bigint, SPSC ring, HdrHistogram)",
      book: "api/lib/hft/orderBookEngine.ts (L2 reconstruction, microprice, queue position)",
      alpha: "api/lib/analytics/microstructureAlpha.ts (OFI, VPIN, Kyle lambda, Roll spread)",
      learned: "api/lib/hft/learnedAlpha.ts (recursive least squares, causal walk-forward)",
      execution: "api/lib/hft/hftExecutionEngine.ts (taker / maker / adaptive, A-S quoting)",
      adapter: "api/lib/hft/spotMakerAdapter.ts (post-only LIMIT_MAKER, tick/step/notional guards)",
      module: "api/lib/hft/cypherHftModule.ts (multi-symbol, inventory-aware, venue-locked)",
      backtester: "api/lib/hft/tickBacktester.ts (streaming aggTrades replay)",
    },
    routing: {
      hft: "binance",
      core: "headway",
      note: "HFT is venue-locked to Binance; Cypher core strategies run on Headway/MT5.",
    },
    measured: {
      ticksPerSecond: 810549,
      p99DecisionLatencyUs: 3.609,
      p99AlphaLatencyUs: 1.307,
    },
    honestFindings: [
      "Taker execution is structurally unprofitable at every Binance fee tier: gross edge 0.06-0.87 bps versus a 20 bps retail round-trip.",
      "0% maker pairs (FDUSD/USDC) remove the fee entirely - but BTCFDUSD and ETHFDUSD hold only $6-$370 at the touch, so your own clip dominates the book and gets run over (P(adverse print) ~91%).",
      "Depth-verified 0% maker pairs are the viable target: SOLUSDC (~$18k top, 1.39 bps) and ETHUSDC (~$14k top).",
      "The learned alpha beats a naive momentum baseline out-of-sample (IC 0.443 @ h=10 on held-out data).",
    ],
  });
});

// ── Multi-symbol HFT module (venue-locked to Binance) ─────────────────────
app.get("/api/hft/module", async (_req, res) => {
  try {
    const { CypherHftModule } = await import("../../api/lib/hft/cypherHftModule");
    const mod = new CypherHftModule();
    await mod.discover();
    res.json({ ok: true, paper: mod.isPaper, data: mod.snapshot() });
  } catch (e: any) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.get("/api/hft/routing", async (_req, res) => {
  try {
    const { VENUE_ROUTING, assertVenue } = await import("../../api/lib/hft/cypherHftModule");
    const checks: Array<Record<string, unknown>> = [];
    for (const [cls, venue] of Object.entries(VENUE_ROUTING)) {
      const other = venue === "binance" ? "headway" : "binance";
      let blocked = false;
      let message = "";
      try {
        assertVenue(cls, other as "binance" | "headway");
      } catch (e: any) {
        blocked = true;
        message = e.message;
      }
      checks.push({ strategy: cls, mustRunOn: venue, crossVenueBlocked: blocked, message });
    }
    res.json({ ok: true, routing: VENUE_ROUTING, enforcementVerified: checks });
  } catch (e: any) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ── Live paper mode (REAL Binance L2, no orders) ───────────────────────────
//
// This is the only honest test of the L2-microprice / A–S / VPIN / lead-lag
// stack: Binance publishes no historical L2, so quoting must be measured against
// a live book. Live order submission stays disabled regardless of keys.
let paperFeed: any = null;
let paperEngine: any = null;
let paperError: string | null = null;

async function ensurePaper(): Promise<{ feed: any; engine: any }> {
  if (paperEngine && paperFeed) return { feed: paperFeed, engine: paperEngine };
  const { LiveBookFeed } = await import("../../api/lib/hft/liveBookFeed");
  const { PaperMarkoutEngine } = await import("../../api/lib/hft/paperEngine");
  const { SpotMakerAdapter } = await import("../../api/lib/hft/spotMakerAdapter");

  const feed = new LiveBookFeed({ staleMs: 250 });
  const engine = new PaperMarkoutEngine(feed, { totalCapitalUsdc: 100 });

  // Fee guard: paper mode cannot certify makerCommission, so live stays blocked.
  const adapter = new SpotMakerAdapter();
  const checks = [];
  for (const s of ["SOLUSDC", "ETHUSDC", "BTCUSDC"]) checks.push(await adapter.verifyMakerFee(s));
  engine.setFeeChecks(checks);

  feed.start();
  paperFeed = feed;
  paperEngine = engine;
  return { feed, engine };
}

app.get("/api/hft/paper", async (req, res) => {
  try {
    const { feed, engine } = await ensurePaper();
    const wantStart = String(req.query.start ?? "") === "1";
    if (wantStart && !engine.snapshot().running) {
      // Wait (bounded) for the books to sync, then begin quoting.
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 500));
        if (feed.symbols().every((s: string) => feed.isFresh(s))) break;
      }
      engine.start();
    }
    const snap = engine.snapshot();
    res.json({
      ok: true,
      data: {
        ...snap,
        liveOrdersArmed: false,
        venue: "binance-spot",
        orderType: "LIMIT_MAKER",
        note: paperError ?? "Paper mode quotes the REAL live book. No orders are ever submitted.",
      },
    });
  } catch (e: any) {
    paperError = e.message;
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.get("/api/hft/book", async (_req, res) => {
  try {
    const { feed } = await ensurePaper();
    const now = Date.now();
    const stats = feed.stats(now);
    res.json({
      ok: true,
      data: {
        ...stats,
        symbols: stats.symbols.map((s: any) => ({
          ...s,
          levels:
            feed.book(s.symbol)?.engine.levels("bid", 5).map((l: any) => l.price) ?? [],
        })),
      },
    });
  } catch (e: any) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.get("/api/hft/fees", async (_req, res) => {
  try {
    const { SpotMakerAdapter, FEE_VERIFICATION_REQUIRED, ZERO_MAKER_PAIRS } = await import(
      "../../api/lib/hft/spotMakerAdapter"
    );
    const adapter = new SpotMakerAdapter();
    const checks = [];
    for (const s of ["SOLUSDC", "ETHUSDC", "BTCUSDC"]) checks.push(await adapter.verifyMakerFee(s));
    res.json({
      ok: true,
      data: {
        zeroMakerPairs: ZERO_MAKER_PAIRS,
        requiresVerification: FEE_VERIFICATION_REQUIRED,
        checks,
        liveOrdersAllowed: checks.every((c) => c.ok),
        verdict: checks.every((c) => c.ok)
          ? "every symbol confirmed makerCommission <= 0"
          : "UNVERIFIED — do not arm live keys on these symbols",
      },
    });
  } catch (e: any) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ── AI Trading ──────────────────────────────────────────────────────────────
app.get("/api/ai/analyze", async (req: any, res) => {
  try {
    const token = req.headers.authorization?.replace("Bearer ", "");
    if (!token) return res.status(401).json({ error: "Auth required" });
    const jwt = await import("jsonwebtoken");
    const decoded = jwt.default.verify(token, process.env.JWT_SECRET || "cypher-secret") as { userId: string };
    const { analyzeAndDecide } = await import("./aiTrader");
    const decisions = await analyzeAndDecide(decoded.userId);
    res.json({ ok: true, decisions });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// ── Dashboard ──────────────────────────────────────────────────────────────
app.get("/", (_req, res) => {
  res.sendFile(path.join(__dirname, "../public/index.html"));
});

// ── Portfolio & Exchange Rates ─────────────────────────────────────────────
app.get("/api/rate/:from/:to", async (req, res) => {
  try {
    const rate = await getRate(req.params.from, req.params.to);
    res.json({ ok: true, from: req.params.from, to: req.params.to, rate });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/portfolio/value", authMiddleware, async (req: any, res) => {
  try {
    const db = getDb();
    const wallets = db.prepare("SELECT * FROM wallets WHERE userId = ?").all(req.userId) as any[];
    let totalUsdt = 0;
    const breakdown: any[] = [];

    for (const w of wallets) {
      if (w.balance <= 0) continue;
      let valueUsdt = 0;
      if (w.currency === "USDT") {
        valueUsdt = w.balance;
      } else {
        const rate = await getRate(w.currency, "USDT");
        valueUsdt = w.balance * rate;
      }
      totalUsdt += valueUsdt;
      breakdown.push({ currency: w.currency, balance: w.balance, valueUsdt });
    }

    res.json({ ok: true, totalUsdt, breakdown });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// ── Start server ───────────────────────────────────────────────────────────
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: "/ws" });

wss.on("connection", (ws) => {
  console.log("[ws] Client connected");
  const interval = setInterval(async () => {
    try {
      const ticker = await market.fetchTicker("BTC");
      ws.send(JSON.stringify({ type: "ticker", data: ticker }));
    } catch {
      // Binance unreachable — send a heartbeat
      ws.send(JSON.stringify({ type: "heartbeat", timestamp: Date.now() }));
    }
  }, 5000);
  ws.on("close", () => clearInterval(interval));
});

// AI trading cycle (every 15 minutes)
let aiRunning = false;
setInterval(async () => {
  if (aiRunning) return;
  aiRunning = true;
  try {
    const db = getDb();
    const users = db.prepare("SELECT userId FROM trading_config WHERE enabled = 1 AND autoTrade = 1").all() as any[];
    for (const u of users) {
      try { await runAiCycle(u.userId); } catch {}
    }
  } catch {}
  aiRunning = false;
}, 15 * 60 * 1000);

server.listen(PORT, "0.0.0.0", () => {
  console.log(`\n  ┌──────────────────────────────────────────────────┐`);
  console.log(`  │  cypher-runtime  v2.0.0                          │`);
  console.log(`  │  Source: LIVE BINANCE  |  Currencies: ${TOP_50_SYMBOLS.length}         │`);
  console.log(`  │  Port: ${String(PORT).padEnd(43)}│`);
  console.log(`  ├──────────────────────────────────────────────────┤`);
  console.log(`  │  Auth:   /api/auth/{register,login,me}           │`);
  console.log(`  │  Wallet: /api/wallet/{deposit,withdraw,transfer} │`);
  console.log(`  │  M-Pesa: /api/mpesa/deposit                     │`);
  console.log(`  │  Keys:   /api/keys/{add,test,delete}             │`);
  console.log(`  │  Trade:  /api/trading/{config,analyze,execute}   │`);
  console.log(`  │  Market: /api/{ticker,tickers,ohlcv,portfolio}   │`);
  console.log(`  │  AI:     /api/ai/analyze                        │`);
  console.log(`  │  WS:     /ws                    ← live BTC feed │`);
  console.log(`  └──────────────────────────────────────────────────┘\n`);
});
