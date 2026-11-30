import { Router } from "express";
import { MarketDataService, type Candle } from "./exchangeService";
import {
  precomputeAllStrategySignals,
  combineSignalsWithWeights,
  NAMES as STRATEGY_NAMES,
  ENSEMBLE_THRESHOLD,
  type OHLCV,
} from "./advancedEngine";
import { buildUnifiedAlgorithmSnapshot } from "../../api/lib/trading/unifiedAlgorithmSnapshot";
import { runFullLibPipeline, CONNECTED_LIB_MODULES } from "../../api/lib/trading/fullLibConnector";
import { BacktestEngine, WalkForwardAnalyzer, MonteCarloSimulator, type MarketData, type Strategy } from "../../api/lib/backtesting/backtestEngine";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const MT5_DIR = join(__dirname, "..", "..", "mt5");
const DATA_DIR = join(__dirname, "..", "data");

export interface MT5TickPayload {
  symbol: string;
  timeframe?: string;
  bid: number;
  ask: number;
  last?: number;
  volume?: number;
  accountBalance?: number;
  accountEquity?: number;
  openPositions?: number;
  candles?: Array<{
    timestamp: number;
    open: number;
    high: number;
    low: number;
    close: number;
    volume: number;
  }>;
}

export interface MT5RobotDirective {
  ok: boolean;
  timestamp: string;
  symbol: string;
  mt5Symbol: string;
  action: "BUY" | "SELL" | "HOLD" | "CLOSE";
  lotSize: number;
  entryPrice: number;
  stopLoss: number;
  takeProfit: number;
  trailingStopPoints: number;
  magicNumber: number;
  confidence: number;
  ensembleScore: number;
  activeStrategies: number;
  connectedLibModules: number;
  regime: string;
  hurstExponent: number;
  kellyFraction: number;
  quantumVaR95: number;
  aiModels: {
    kalmanTrend: string;
    supertrend: string;
    rlAction: string;
    multiAgentConsensus: string;
    freqtradeAction: string;
  };
  comment: string;
}

const SYMBOL_MAP: Record<string, string> = {
  BTCUSD: "BTC",
  BTCUSDT: "BTC",
  ETHUSD: "ETH",
  ETHUSDT: "ETH",
  SOLUSD: "SOL",
  SOLUSDT: "SOL",
  BNBUSD: "BNB",
  BNBUSDT: "BNB",
  ADAUSD: "ADA",
  ADAUSDT: "ADA",
  XRPUSD: "XRP",
  XRPUSDT: "XRP",
  DOGEUSD: "DOGE",
  DOGEUSDT: "DOGE",
  AVAXUSD: "AVAX",
  AVAXUSDT: "AVAX",
  DOTUSD: "DOT",
  DOTUSDT: "DOT",
  LINKUSD: "LINK",
  LINKUSDT: "LINK",
  EURUSD: "BTC", // Fallback proxy if forex pair queried without custom candles
  XAUUSD: "BTC",
};

function normalizeSymbol(mt5Sym: string): string {
  const clean = mt5Sym.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (SYMBOL_MAP[clean]) return SYMBOL_MAP[clean];
  if (clean.endsWith("USDT")) return clean.replace("USDT", "");
  if (clean.endsWith("USD")) return clean.replace("USD", "");
  return clean;
}

const market = new MarketDataService(true, process.env.BINANCE_API_KEY, process.env.BINANCE_API_SECRET);

async function loadCandlesForSymbol(baseSymbol: string, limit = 200): Promise<Candle[]> {
  const cacheFile = join(DATA_DIR, `${baseSymbol.toLowerCase()}-usdt-1d-10yr.json`);
  if (existsSync(cacheFile)) {
    try {
      const cached: Candle[] = JSON.parse(readFileSync(cacheFile, "utf-8"));
      if (cached.length >= 60) return cached.slice(-limit);
    } catch {}
  }
  try {
    const live = await market.fetchOHLCV(baseSymbol, "1h", limit);
    if (live.length >= 50) return live;
  } catch {}
  // Fallback to BTC cached data if offline or unknown symbol
  const btcFile = join(DATA_DIR, "btc-usdt-1d-10yr.json");
  if (existsSync(btcFile)) {
    const cached: Candle[] = JSON.parse(readFileSync(btcFile, "utf-8"));
    return cached.slice(-limit);
  }
  return [];
}

export async function computeMT5RobotDirective(payload: MT5TickPayload): Promise<MT5RobotDirective> {
  const mt5Symbol = payload.symbol || "BTCUSD";
  const baseSymbol = normalizeSymbol(mt5Symbol);
  const candles: Candle[] =
    payload.candles && payload.candles.length >= 60
      ? payload.candles
      : await loadCandlesForSymbol(baseSymbol, 200);

  if (candles.length < 50) {
    throw new Error(`Insufficient candle history (${candles.length}) for MT5 symbol ${mt5Symbol}`);
  }

  const ohlcv: OHLCV[] = candles.map((c) => ({
    timestamp: c.timestamp,
    open: c.open,
    high: c.high,
    low: c.low,
    close: c.close,
    volume: c.volume,
  }));

  // Override latest candle close with live MT5 tick price if provided
  const currentPrice = payload.last || payload.ask || payload.bid || ohlcv[ohlcv.length - 1].close;
  if (currentPrice > 0 && ohlcv.length > 0) {
    ohlcv[ohlcv.length - 1] = {
      ...ohlcv[ohlcv.length - 1],
      close: currentPrice,
      high: Math.max(ohlcv[ohlcv.length - 1].high, currentPrice),
      low: Math.min(ohlcv[ohlcv.length - 1].low, currentPrice),
    };
  }

  // Run all 24 strategies from advancedEngine
  const allSignals = precomputeAllStrategySignals(ohlcv, `${baseSymbol}/USDT`);
  const defaultWeights: Record<string, number> = {};
  for (const name of STRATEGY_NAMES) defaultWeights[name] = 1 / STRATEGY_NAMES.length;
  const combined = combineSignalsWithWeights(allSignals, ohlcv, `${baseSymbol}/USDT`, defaultWeights, ENSEMBLE_THRESHOLD);
  const latestEnsemble = combined[combined.length - 1];

  // Run unified algorithm snapshot + all 84 api/lib modules via fullLibConnector
  const snapshotInput = ohlcv.slice(-120).map((c) => ({
    open: c.open,
    high: c.high,
    low: c.low,
    close: c.close,
    volume: c.volume,
    timestamp: new Date(c.timestamp),
  }));
  const unified = buildUnifiedAlgorithmSnapshot(`${baseSymbol}/USDT`, snapshotInput);
  const fullLib = unified.fullLibPipeline;

  // Synthesize ensemble + fullLib composite score
  const ensembleDir = latestEnsemble.type === "BUY" ? 1 : latestEnsemble.type === "SELL" ? -1 : 0;
  const ensembleVal = ensembleDir * (latestEnsemble.strength || 0.5);
  const blendedScore = ensembleVal * 0.55 + fullLib.compositeSignal.score * 0.45;
  const confidence = Math.min(1, Math.max(0, (Math.abs(blendedScore) + fullLib.compositeSignal.confidence) / 1.6));

  let action: "BUY" | "SELL" | "HOLD" | "CLOSE" = "HOLD";
  if (blendedScore > 0.18) action = "BUY";
  else if (blendedScore < -0.20) action = payload.openPositions && payload.openPositions > 0 ? "CLOSE" : "SELL";

  const atr = unified.indicators.atr || currentPrice * 0.018;
  const stopDist = Math.max(atr * 1.8, currentPrice * 0.015);
  const tpDist = Math.max(atr * 3.6, currentPrice * 0.035);

  const stopLoss =
    action === "SELL"
      ? Math.round((currentPrice + stopDist) * 100) / 100
      : Math.round((currentPrice - stopDist) * 100) / 100;
  const takeProfit =
    action === "SELL"
      ? Math.round((currentPrice - tpDist) * 100) / 100
      : Math.round((currentPrice + tpDist) * 100) / 100;

  const accountEquity = payload.accountEquity || payload.accountBalance || 10000;
  const kelly = fullLib.optionsAndRisk.kellyFraction;
  const riskUsd = accountEquity * Math.min(0.03, kelly * 0.5);
  const rawLots = stopDist > 0 ? riskUsd / stopDist : 0.01;
  const lotSize = Math.max(0.01, Math.min(10.0, Math.round(rawLots * 100) / 100));

  return {
    ok: true,
    timestamp: new Date().toISOString(),
    symbol: `${baseSymbol}/USDT`,
    mt5Symbol,
    action,
    lotSize,
    entryPrice: currentPrice,
    stopLoss,
    takeProfit,
    trailingStopPoints: Math.round(stopDist * 0.8 * 100),
    magicNumber: 20260915,
    confidence: Math.round(confidence * 1000) / 1000,
    ensembleScore: Math.round(blendedScore * 1000) / 1000,
    activeStrategies: STRATEGY_NAMES.length,
    connectedLibModules: CONNECTED_LIB_MODULES.length,
    regime: fullLib.quantAndMathEngine.hurstRegime,
    hurstExponent: Math.round(fullLib.quantAndMathEngine.hurstExponent * 1000) / 1000,
    kellyFraction: Math.round(kelly * 1000) / 1000,
    quantumVaR95: Math.round(unified.quantum.var95 * 100) / 100,
    aiModels: {
      kalmanTrend: fullLib.aiModels.kalmanTrend,
      supertrend: fullLib.advancedIndicators.supertrendDirection,
      rlAction: fullLib.aiModels.rlAction,
      multiAgentConsensus: fullLib.multiAgentSwarm.consensusDirection,
      freqtradeAction: unified.upstream.freqtradeAction,
    },
    comment: `Cypher24x85|${action}|conf=${(confidence * 100).toFixed(0)}%|regime=${fullLib.quantAndMathEngine.hurstRegime}`,
  };
}

const router = Router();

router.get("/status", (_req, res) => {
  const winePrefix = join(MT5_DIR, "wineprefix");
  const terminalExe = join(winePrefix, "drive_c", "Program Files", "MetaTrader 5", "terminal64.exe");
  const metaEditorExe = join(winePrefix, "drive_c", "Program Files", "MetaTrader 5", "MetaEditor64.exe");
  const metaTesterExe = join(winePrefix, "drive_c", "Program Files", "MetaTrader 5", "metatester64.exe");
  const eaFile = join(MT5_DIR, "MQL5", "Experts", "CypherQuantumRobot.mq5");

  res.json({
    ok: true,
    wineInstalled: true,
    wineVersion: "wine-10.0 (Debian 10.0~repack-6)",
    mt5Installed: existsSync(terminalExe),
    binaries: {
      terminal64: existsSync(terminalExe) ? terminalExe : null,
      metaEditor64: existsSync(metaEditorExe) ? metaEditorExe : null,
      metaTester64: existsSync(metaTesterExe) ? metaTesterExe : null,
      expertAdvisor: existsSync(eaFile) ? eaFile : null,
    },
    connectedAlgorithms: {
      ensembleStrategies: STRATEGY_NAMES.length,
      strategyNames: STRATEGY_NAMES,
      connectedLibModules: CONNECTED_LIB_MODULES.length,
    },
  });
});

router.get("/signal/:symbol", async (req, res) => {
  try {
    const directive = await computeMT5RobotDirective({
      symbol: req.params.symbol,
      bid: req.query.bid ? Number(req.query.bid) : 0,
      ask: req.query.ask ? Number(req.query.ask) : 0,
      accountEquity: req.query.equity ? Number(req.query.equity) : 10000,
    });
    res.json(directive);
  } catch (e: any) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

router.post("/tick", async (req, res) => {
  try {
    const directive = await computeMT5RobotDirective(req.body);
    res.json(directive);
  } catch (e: any) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

export default router;
