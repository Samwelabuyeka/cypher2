/**
 * Advanced Trading Engine - Comprehensive HFT System
 * Connects every possible algorithm from api/lib into a unified ensemble trading engine.
 * Produces BUY/SELL/HOLD signals via weighted ensemble voting across 18 strategies.
 */

export interface Signal {
  timestamp: number;
  type: "BUY" | "SELL" | "HOLD";
  symbol: string;
  price: number;
  strength?: number;
}

export type EngineSignal = Signal;

export interface OHLCV {
  timestamp: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface StrategyVote {
  name: string;
  weight: number;
  signal: 1 | 0 | -1;
}

export type EngineStrategyParams = StrategyVote;

// ============================================================================
// Imports from api/lib
// ============================================================================

import {
  calculateRSI,
  calculateMACD,
  calculateBollingerBands,
  calculateATR,
  calculateADX,
  calculateOBV,
  calculateVWAP,
  calculateIchimoku,
  calculateStochastic,
  detectSupportResistance,
  detectPatterns,
  calculateSMA,
  calculateEMA,
} from "../../api/lib/calculations/technicalIndicators";

import {
  calculateMeanReversion,
  calculateMomentum,
  calculateTrendStrength,
  calculateHurstExponent,
  calculateVolatilityForecast,
  calculateMarketRegime,
  calculateOmegaRatio,
  calculateGrowthPotential,
} from "../../api/lib/calculations/quantitativeModels";

import {
  calculateRiskScore,
  calculateMaxDrawdown,
  calculateConditionalVaR,
  calculateTailRatio,
  calculateKellyCriterion,
  calculateExpectedValue,
} from "../../api/lib/calculations/riskMetrics";

import {
  normalizeData,
  standardizeData,
  detectAnomalies,
  generateTradingSignal,
} from "../../api/lib/calculations/machineLearning";

import {
  calculateOrderImbalance,
  calculateDelta as calcOrderDelta,
  calculateEntropy,
} from "../../api/lib/calculations/orderFlowAnalysis";

import {
  calculateSharpeRatio as calcPortfolioSharpe,
  calculateSortinoRatio,
  calculateVolatility,
  calculateReturns,
} from "../../api/lib/calculations/portfolioMetrics";

import { extractPrincipalComponents } from "../../api/lib/portfolio/factorModels";

import {
  calculateDiversificationRatio,
} from "../../api/lib/portfolio/modernPortfolioTheory";

import {
  coolingSchedule,
  quantumFluctuation,
} from "../../api/lib/quantum/quantumAnnealing";

import { diffusionOperator } from "../../api/lib/quantum/groverSearch";

import { quantumPathIntegral } from "../../api/lib/quantum/quantumMonteCarlo";

import {
  calculateDelta as calcBSDelta,
  calculateGamma,
  calculateVega,
} from "../../api/lib/risk/blackScholes";

import {
  calculateTrailingStopLoss,
  applyRiskLimits,
  calculateValueAtRisk,
} from "../../api/lib/risk/dynamicStopLoss";

import {
  calculateRiskMetrics,
} from "../../api/lib/risk/valueAtRisk";

import {
  SuperTrend,
  ParabolicSAR,
  DEMA,
  TEMA,
  WMA,
  CCI,
  MFI,
  WilliamsR,
  ChaikinMoneyFlow,
  KeltnerChannels,
  DonchianChannels,
} from "../../api/lib/analytics/technicalIndicators";

import {
  KalmanFilter,
  HoltWintersModel,
  ARIMAModel,
  calculateStatisticalMoments,
} from "../../api/lib/ai/timeSeriesModels";

import {
  calculateGAE,
} from "../../api/lib/ai/reinforcementLearning";

import {
  MomentumAgent,
  MeanReversionAgent,
  TechnicalAgent,
} from "../../api/lib/multiagent/tradingAgents";

import {
  freqtradeInspiredSignal,
  hummingbotInspiredQuote,
} from "../../api/lib/trading/upstreamStrategyBridge";

import {
  runFullLibPipeline,
  CONNECTED_LIB_MODULES,
  type FullLibAnalysisOutput,
} from "../../api/lib/trading/fullLibConnector";

// ============================================================================
// Constants
// ============================================================================

export const ENSEMBLE_THRESHOLD = 0.22;
const STOP_LOSS_ATR_MULT = 1.5;
const TAKE_PROFIT_ATR_MULT = 3;
const POSITION_SIZE_PCT = 0.03;
const MAX_CONCURRENT_POSITIONS = 10;
const TRAILING_STOP_PCT = 0.02;

const STRATEGY_NAMES = [
  "MeanReversion", "MomentumBreakout", "MACDCrossover", "TrendFollower",
  "VolumeProfile", "MultiTimeframe", "IchimokuCloud", "StochasticRSI",
  "HurstRegime", "QuantumEntropy", "OrderFlowDelta", "VolatilityBreakout",
  "ATRChannel", "ADXStrength", "PatternDetection", "ZScoreReversion",
  "MomentumDivergence", "RiskAdjustedEntry",
  "SuperTrendPSAR", "KalmanTimeSeries", "MultiAgentSwarm", "AdaptiveAnalytics",
  "UpstreamHybrid", "DeepRLMomentum",
] as const;

type StrategyName = typeof STRATEGY_NAMES[number];

const STRATEGY_WEIGHTS: Record<StrategyName, number> = {
  MeanReversion: 0.05, MomentumBreakout: 0.06, MACDCrossover: 0.05,
  TrendFollower: 0.06, VolumeProfile: 0.04, MultiTimeframe: 0.05,
  IchimokuCloud: 0.04, StochasticRSI: 0.04, HurstRegime: 0.04,
  QuantumEntropy: 0.03, OrderFlowDelta: 0.04, VolatilityBreakout: 0.04,
  ATRChannel: 0.04, ADXStrength: 0.04, PatternDetection: 0.03,
  ZScoreReversion: 0.03, MomentumDivergence: 0.03, RiskAdjustedEntry: 0.04,
  SuperTrendPSAR: 0.06, KalmanTimeSeries: 0.05, MultiAgentSwarm: 0.05,
  AdaptiveAnalytics: 0.05, UpstreamHybrid: 0.04, DeepRLMomentum: 0.04,
};

// ============================================================================
// Helpers
// ============================================================================

function signalToVote(s: EngineSignal): number {
  if (s.strength !== undefined) {
    if (s.type === "BUY") return Math.max(0, Math.min(1, s.strength));
    if (s.type === "SELL") return Math.min(0, Math.max(-1, -s.strength));
    return 0;
  }
  if (s.type === "BUY") return 1;
  if (s.type === "SELL") return -1;
  return 0;
}

function h(ts: number, sym: string, price: number): EngineSignal {
  return { timestamp: ts, type: "HOLD", symbol: sym, price, strength: 0 };
}
function b(ts: number, sym: string, price: number, strength: number = 1): EngineSignal {
  return { timestamp: ts, type: "BUY", symbol: sym, price, strength: Math.min(1, Math.max(0, strength)) };
}
function s(ts: number, sym: string, price: number, strength: number = 1): EngineSignal {
  return { timestamp: ts, type: "SELL", symbol: sym, price, strength: Math.min(1, Math.max(0, strength)) };
}

function computeSMA(data: number[], period: number): (number | null)[] {
  const result: (number | null)[] = [];
  for (let i = 0; i < data.length; i++) {
    if (i < period - 1) { result.push(null); continue; }
    let sum = 0;
    for (let j = i - period + 1; j <= i; j++) sum += data[j];
    result.push(sum / period);
  }
  return result;
}

// ============================================================================
// Strategy 1: Mean Reversion (RSI + Bollinger + Trend Support)
// ============================================================================
function strategyMeanReversion(candles: OHLCV[], symbol: string): EngineSignal[] {
  const closes = candles.map(c => c.close);
  const rsi = calculateRSI(closes, 14);
  const bb = calculateBollingerBands(closes, 20, 2);
  const sma50 = calculateSMA(closes, 50);
  const signals: EngineSignal[] = [];
  for (let i = 0; i < candles.length; i++) {
    const ri = i - (closes.length - rsi.length);
    const bi = i - (closes.length - bb.upper.length);
    const si = i - (closes.length - sma50.length);
    if (ri < 0 || bi < 0 || si < 0) { signals.push(h(candles[i].timestamp, symbol, closes[i])); continue; }
    const r = rsi[ri], lower = bb.lower[bi], upper = bb.upper[bi], mid = bb.middle[bi], sma = sma50[si];
    if (r === undefined || lower === undefined || upper === undefined || mid === undefined || sma === undefined) {
      signals.push(h(candles[i].timestamp, symbol, closes[i])); continue;
    }
    const uptrend = closes[i] > sma;
    if ((closes[i] <= lower && r < 35 && i > 0 && closes[i] > closes[i - 1]) || (uptrend && closes[i] > mid && r > 50 && r < 68 && i > 1 && closes[i - 1] <= mid))
      signals.push(b(candles[i].timestamp, symbol, closes[i], 0.85));
    else if (!uptrend && closes[i] < mid && r < 42 && i > 0 && closes[i - 1] >= mid)
      signals.push(s(candles[i].timestamp, symbol, closes[i], 0.75));
    else if (closes[i] >= upper && r > 80 && !uptrend)
      signals.push(s(candles[i].timestamp, symbol, closes[i], 0.8));
    else signals.push(h(candles[i].timestamp, symbol, closes[i]));
  }
  return signals;
}

// ============================================================================
// Strategy 2: Momentum Breakout (ADX + Volume)
// ============================================================================
function strategyMomentumBreakout(candles: OHLCV[], symbol: string): EngineSignal[] {
  const closes = candles.map(c => c.close);
  const highs = candles.map(c => c.high);
  const lows = candles.map(c => c.low);
  const volumes = candles.map(c => c.volume);
  const adxResult = calculateADX(highs, lows, closes, 14);
  const adx = adxResult.adx;
  const signals: EngineSignal[] = [];
  for (let i = 0; i < candles.length; i++) {
    const ai = i - (closes.length - adx.length);
    let maxHigh = -Infinity;
    for (let j = Math.max(0, i - 20); j < i; j++) if (highs[j] > maxHigh) maxHigh = highs[j];
    let minLow = Infinity;
    for (let j = Math.max(0, i - 10); j < i; j++) if (lows[j] < minLow) minLow = lows[j];
    let avgVol = 0;
    const vc = Math.min(20, i);
    for (let j = i - vc; j < i; j++) avgVol += volumes[j];
    avgVol /= Math.max(vc, 1);
    const adxVal = ai >= 0 && ai < adx.length ? adx[ai] : null;
    if (closes[i] > maxHigh && volumes[i] > 1.3 * avgVol && adxVal !== null && adxVal > 20)
      signals.push(b(candles[i].timestamp, symbol, closes[i]));
    else if (closes[i] < minLow && adxVal !== null && adxVal > 20)
      signals.push(s(candles[i].timestamp, symbol, closes[i]));
    else signals.push(h(candles[i].timestamp, symbol, closes[i]));
  }
  return signals;
}

// ============================================================================
// Strategy 3: MACD Crossover + Regime Filter
// ============================================================================
function strategyMACDCrossover(candles: OHLCV[], symbol: string): EngineSignal[] {
  const closes = candles.map(c => c.close);
  const macdResult = calculateMACD(closes, 12, 26, 9);
  const sma20 = calculateSMA(closes, 20);
  const sma50 = calculateSMA(closes, 50);
  const rsi = calculateRSI(closes, 14);
  const macdLine = macdResult.macd;
  const signalLine = macdResult.signal;
  const hist = macdResult.histogram;
  const signals: EngineSignal[] = [];
  for (let i = 0; i < candles.length; i++) {
    const ci = i - (closes.length - macdLine.length);
    const s20i = i - (closes.length - sma20.length);
    const s50i = i - (closes.length - sma50.length);
    const ri = i - (closes.length - rsi.length);
    const pi = ci - 1;
    if (ci < 1 || ci >= macdLine.length || pi < 0 || pi >= signalLine.length || s20i < 0 || s50i < 0 || ri < 0) {
      signals.push(h(candles[i].timestamp, symbol, closes[i])); continue;
    }
    const curr = macdLine[ci], prev = macdLine[pi];
    const currSig = signalLine[ci];
    const currHist = hist[ci] ?? (curr - currSig);
    const prevHist = hist[pi] ?? (prev - (signalLine[pi] ?? 0));
    const m20 = sma20[s20i] ?? closes[i];
    const m50 = sma50[s50i] ?? closes[i];
    const bullRegime = closes[i] > m50 && m20 > m50;
    const bearRegime = closes[i] < m50 && m20 < m50;
    const r = rsi[ri] ?? 50;
    if (bullRegime && curr > currSig && curr > 0 && currHist > prevHist && r > 52 && r < 70)
      signals.push(b(candles[i].timestamp, symbol, closes[i], 0.85));
    else if (bearRegime && curr < currSig && curr < 0 && currHist < prevHist && r < 40)
      signals.push(s(candles[i].timestamp, symbol, closes[i], 0.85));
    else signals.push(h(candles[i].timestamp, symbol, closes[i]));
  }
  return signals;
}

// ============================================================================
// Strategy 4: Trend Follower (SMA cross + RSI + ADX + DI)
// ============================================================================
function strategyTrendFollower(candles: OHLCV[], symbol: string): EngineSignal[] {
  const closes = candles.map(c => c.close);
  const highs = candles.map(c => c.high);
  const lows = candles.map(c => c.low);
  const rsi = calculateRSI(closes, 14);
  const adxResult = calculateADX(highs, lows, closes, 14);
  const { adx, plusDI, minusDI } = adxResult;
  const signals: EngineSignal[] = [];
  for (let i = 0; i < candles.length; i++) {
    const ri = i - (closes.length - rsi.length);
    const ai = i - (closes.length - adx.length);
    if (i < 50 || ri < 0 || ai < 0 || ri >= rsi.length || ai >= adx.length) {
      signals.push(h(candles[i].timestamp, symbol, closes[i])); continue;
    }
    const r = rsi[ri], a = adx[ai], pdi = plusDI[ai], mdi = minusDI[ai];
    if (r === undefined || a === undefined || pdi === undefined || mdi === undefined) {
      signals.push(h(candles[i].timestamp, symbol, closes[i])); continue;
    }
    let sma20 = 0, sma50 = 0;
    for (let j = i - 19; j <= i; j++) sma20 += closes[j];
    sma20 /= 20;
    for (let j = i - 49; j <= i; j++) sma50 += closes[j];
    sma50 /= 50;
    if (sma20 > sma50 && r > 50 && a > 18 && pdi > mdi)
      signals.push(b(candles[i].timestamp, symbol, closes[i]));
    else if (sma20 < sma50 && r < 50 && a > 18 && mdi > pdi)
      signals.push(s(candles[i].timestamp, symbol, closes[i]));
    else signals.push(h(candles[i].timestamp, symbol, closes[i]));
  }
  return signals;
}

// ============================================================================
// Strategy 5: Volume Profile (OBV + Rolling 20-Bar VWAP + RSI)
// ============================================================================
function strategyVolumeProfile(candles: OHLCV[], symbol: string): EngineSignal[] {
  const closes = candles.map(c => c.close);
  const volumes = candles.map(c => c.volume);
  const rsi = calculateRSI(closes, 14);
  const obv = calculateOBV(closes, volumes);
  const sma50 = calculateSMA(closes, 50);
  const signals: EngineSignal[] = [];
  for (let i = 0; i < candles.length; i++) {
    const ri = i - (closes.length - rsi.length);
    const si = i - (closes.length - sma50.length);
    if (ri < 0 || si < 0 || i < 20 || i >= obv.length) {
      signals.push(h(candles[i].timestamp, symbol, closes[i])); continue;
    }
    let tpv = 0, volSum = 0;
    for (let j = i - 19; j <= i; j++) {
      const tp = (candles[j].high + candles[j].low + candles[j].close) / 3;
      tpv += tp * volumes[j];
      volSum += volumes[j];
    }
    const rollingVwap = volSum > 0 ? tpv / volSum : closes[i];
    const r = rsi[ri];
    const sma = sma50[si];
    if (r === undefined || sma === undefined) {
      signals.push(h(candles[i].timestamp, symbol, closes[i])); continue;
    }
    const obvRising = obv[i] > obv[i - 3];
    const obvFalling = obv[i] < obv[i - 3];
    if (obvRising && closes[i] > rollingVwap && closes[i] > sma && r > 45 && r < 72)
      signals.push(b(candles[i].timestamp, symbol, closes[i], 0.8));
    else if (obvFalling && closes[i] < rollingVwap && closes[i] < sma && r < 45)
      signals.push(s(candles[i].timestamp, symbol, closes[i], 0.8));
    else signals.push(h(candles[i].timestamp, symbol, closes[i]));
  }
  return signals;
}

// ============================================================================
// Strategy 6: Multi-Timeframe (Short/Medium/Long Horizon Alignment)
// ============================================================================
function strategyMultiTimeframe(candles: OHLCV[], symbol: string): EngineSignal[] {
  const closes = candles.map(c => c.close);
  const ema10 = calculateEMA(closes, 10);
  const ema20 = calculateEMA(closes, 20);
  const sma50 = calculateSMA(closes, 50);
  const sma100 = calculateSMA(closes, 100);
  const rsi = calculateRSI(closes, 14);
  const signals: EngineSignal[] = [];

  for (let i = 0; i < candles.length; i++) {
    const i10 = i - (closes.length - ema10.length);
    const i20 = i - (closes.length - ema20.length);
    const i50 = i - (closes.length - sma50.length);
    const i100 = i - (closes.length - sma100.length);
    const ir = i - (closes.length - rsi.length);
    if (i10 < 0 || i20 < 0 || i50 < 0 || i100 < 0 || ir < 0) {
      signals.push(h(candles[i].timestamp, symbol, closes[i]));
      continue;
    }
    const e10 = ema10[i10] ?? closes[i];
    const e20 = ema20[i20] ?? closes[i];
    const s50 = sma50[i50] ?? closes[i];
    const s100 = sma100[i100] ?? closes[i];
    const r = rsi[ir] ?? 50;

    if (e10 > e20 && e20 > s50 && closes[i] > s100 && r > 52 && r < 74) {
      signals.push(b(candles[i].timestamp, symbol, closes[i], 0.9));
    } else if (e10 < e20 && e20 < s50 && closes[i] < s100 && r < 42) {
      signals.push(s(candles[i].timestamp, symbol, closes[i], 0.85));
    } else {
      signals.push(h(candles[i].timestamp, symbol, closes[i]));
    }
  }
  return signals;
}

// ============================================================================
// Strategy 7: Ichimoku Cloud (Trend State + Tenkan/Kijun Alignment)
// ============================================================================
function strategyIchimokuCloud(candles: OHLCV[], symbol: string): EngineSignal[] {
  const closes = candles.map(c => c.close);
  const highs = candles.map(c => c.high);
  const lows = candles.map(c => c.low);
  const ichimoku = calculateIchimoku(highs, lows, closes, 9, 26, 52);
  const signals: EngineSignal[] = [];
  const offT = candles.length - ichimoku.tenkanSen.length;
  const offK = candles.length - ichimoku.kijunSen.length;
  const offA = candles.length - ichimoku.senkouSpanA.length;
  const offB = candles.length - ichimoku.senkouSpanB.length;
  for (let i = 0; i < candles.length; i++) {
    const ti = i - offT, ki = i - offK, ai = i - offA, bi = i - offB;
    if (ti < 0 || ki < 0 || ai < 0 || bi < 0) {
      signals.push(h(candles[i].timestamp, symbol, closes[i])); continue;
    }
    const tenkan = ichimoku.tenkanSen[ti], kijun = ichimoku.kijunSen[ki];
    const senkouA = ichimoku.senkouSpanA[ai], senkouB = ichimoku.senkouSpanB[bi];
    if (tenkan === undefined || kijun === undefined || senkouA === undefined || senkouB === undefined) {
      signals.push(h(candles[i].timestamp, symbol, closes[i])); continue;
    }
    const cloudTop = Math.max(senkouA, senkouB);
    const cloudBottom = Math.min(senkouA, senkouB);
    if (tenkan > kijun && closes[i] > cloudTop)
      signals.push(b(candles[i].timestamp, symbol, closes[i], 0.85));
    else if (tenkan < kijun && closes[i] < cloudBottom)
      signals.push(s(candles[i].timestamp, symbol, closes[i], 0.85));
    else signals.push(h(candles[i].timestamp, symbol, closes[i]));
  }
  return signals;
}

// ============================================================================
// Strategy 8: Stochastic + RSI Confluence
// ============================================================================
function strategyStochasticRSI(candles: OHLCV[], symbol: string): EngineSignal[] {
  const closes = candles.map(c => c.close);
  const rsi = calculateRSI(closes, 14);
  const stoch = calculateStochastic(candles.map(c => c.high), candles.map(c => c.low), closes, 14);
  const sma20 = calculateSMA(closes, 20);
  const sma50 = calculateSMA(closes, 50);
  const signals: EngineSignal[] = [];
  for (let i = 0; i < candles.length; i++) {
    const ri = i - (closes.length - rsi.length);
    const si = i - (closes.length - stoch.k.length);
    const s20i = i - (closes.length - sma20.length);
    const s50i = i - (closes.length - sma50.length);
    if (ri < 0 || si < 0 || s20i < 0 || s50i < 0) { signals.push(h(candles[i].timestamp, symbol, closes[i])); continue; }
    const rsiVal = rsi[ri], stochK = stoch.k[si], stochD = stoch.d[si], m20 = sma20[s20i], m50 = sma50[s50i];
    if (rsiVal === undefined || stochK === undefined || stochD === undefined || m20 === undefined || m50 === undefined) {
      signals.push(h(candles[i].timestamp, symbol, closes[i])); continue;
    }
    const bullTrend = closes[i] > m50 && m20 > m50;
    const bearTrend = closes[i] < m50 && m20 < m50;
    if (bullTrend && stochK > stochD && stochK > 30 && stochK < 85 && rsiVal > 52 && rsiVal < 75)
      signals.push(b(candles[i].timestamp, symbol, closes[i], 0.85));
    else if (bearTrend && stochK < stochD && stochK < 30 && rsiVal < 40)
      signals.push(s(candles[i].timestamp, symbol, closes[i], 0.8));
    else signals.push(h(candles[i].timestamp, symbol, closes[i]));
  }
  return signals;
}

// ============================================================================
// Strategy 9: Hurst Exponent Regime
// ============================================================================
function strategyHurstRegime(candles: OHLCV[], symbol: string): EngineSignal[] {
  const closes = candles.map(c => c.close);
  const signals: EngineSignal[] = [];
  let lastHurst = "random";
  let lastMom = 0;
  const STEP = 5;
  for (let i = 0; i < candles.length; i++) {
    if (i < 100) { signals.push(h(candles[i].timestamp, symbol, closes[i])); continue; }
    if (i % STEP === 0) {
      try {
        const window = closes.slice(i - 100, i + 1);
        const hurst = calculateHurstExponent(window);
        const mom = calculateMomentum(window, 10);
        lastHurst = hurst.interpretation;
        lastMom = mom.momentum;
      } catch {}
    }
    if (lastHurst === "mean-reverting" && lastMom < 0)
      signals.push(b(candles[i].timestamp, symbol, closes[i]));
    else if (lastHurst === "trending" && lastMom > 0)
      signals.push(b(candles[i].timestamp, symbol, closes[i]));
    else if (lastHurst === "trending" && lastMom < 0)
      signals.push(s(candles[i].timestamp, symbol, closes[i]));
    else signals.push(h(candles[i].timestamp, symbol, closes[i]));
  }
  return signals;
}

// ============================================================================
// Strategy 10: Quantum Entropy (Shannon entropy)
// ============================================================================
function strategyQuantumEntropy(candles: OHLCV[], symbol: string): EngineSignal[] {
  const closes = candles.map(c => c.close);
  const signals: EngineSignal[] = [];
  const lb = 20;
  let lastPiSignal = 1;
  let lastEntropy = 1.0;
  const STEP = 10;
  for (let i = 0; i < candles.length; i++) {
    if (i < lb + 1) { signals.push(h(candles[i].timestamp, symbol, closes[i])); continue; }
    if (i % STEP === 0) {
      const changes: number[] = [];
      for (let j = i - lb + 1; j <= i; j++) {
        changes.push(closes[j] - closes[j - 1]);
      }
      const amplitudes = diffusionOperator(changes.map(c => Math.abs(c)));
      lastEntropy = calculateEntropy(amplitudes);
      const initState = { amplitude: changes.map(c => Math.abs(c)), phase: changes.map(() => 0) };
      const finalState = { amplitude: changes.map(c => Math.abs(c) * 0.9), phase: changes.map(() => Math.PI / 4) };
      const pathIntegral = quantumPathIntegral(initState, finalState, 10);
      const piScore = pathIntegral.probability * (pathIntegral.action > 0 ? 1 : -1);
      lastPiSignal = piScore > 0 ? 1 : -1;
    }
    if (lastEntropy < 1.5 && closes[i] > closes[i - 1] && lastPiSignal > 0)
      signals.push(b(candles[i].timestamp, symbol, closes[i]));
    else if (lastEntropy < 1.5 && closes[i] < closes[i - 1] && lastPiSignal < 0)
      signals.push(s(candles[i].timestamp, symbol, closes[i]));
    else signals.push(h(candles[i].timestamp, symbol, closes[i]));
  }
  return signals;
}

// ============================================================================
// Strategy 11: Order Flow Delta (Smoothed 10-Bar Cumulative Volume Delta)
// ============================================================================
function strategyOrderFlowDelta(candles: OHLCV[], symbol: string): EngineSignal[] {
  const closes = candles.map(c => c.close);
  const volumes = candles.map(c => c.volume);
  const sma50 = calculateSMA(closes, 50);
  const signals: EngineSignal[] = [];
  for (let i = 0; i < candles.length; i++) {
    const si = i - (closes.length - sma50.length);
    if (i < 15 || si < 0) { signals.push(h(candles[i].timestamp, symbol, closes[i])); continue; }
    let buyVol = 0, sellVol = 0;
    for (let j = i - 9; j <= i; j++) {
      const range = Math.max(1e-9, candles[j].high - candles[j].low);
      const buyRatio = (candles[j].close - candles[j].low) / range;
      buyVol += volumes[j] * buyRatio;
      sellVol += volumes[j] * (1 - buyRatio);
    }
    const delta = calcOrderDelta(buyVol, sellVol);
    const imb = calculateOrderImbalance(buyVol, sellVol);
    const uptrend = closes[i] > (sma50[si] ?? closes[i]);
    if (delta.netDelta > 0 && imb.imbalanceRatio > 0.08 && uptrend)
      signals.push(b(candles[i].timestamp, symbol, closes[i], Math.min(1, imb.imbalanceRatio * 3)));
    else if (delta.netDelta < 0 && imb.imbalanceRatio < -0.10 && !uptrend)
      signals.push(s(candles[i].timestamp, symbol, closes[i], Math.min(1, Math.abs(imb.imbalanceRatio) * 3)));
    else signals.push(h(candles[i].timestamp, symbol, closes[i]));
  }
  return signals;
}

// ============================================================================
// Strategy 12: Volatility Breakout (ATR-based)
// ============================================================================
function strategyVolatilityBreakout(candles: OHLCV[], symbol: string): EngineSignal[] {
  const closes = candles.map(c => c.close);
  const highs = candles.map(c => c.high);
  const lows = candles.map(c => c.low);
  const atr = calculateATR(highs, lows, closes, 14);
  const signals: EngineSignal[] = [];
  const offset = closes.length - atr.length - 1;
  for (let i = 0; i < candles.length; i++) {
    const ai = i - offset;
    if (ai < 0 || ai >= atr.length || i < 1) {
      signals.push(h(candles[i].timestamp, symbol, closes[i])); continue;
    }
    const range = closes[i] - closes[i - 1];
    if (range > atr[ai] * 1.5) signals.push(b(candles[i].timestamp, symbol, closes[i]));
    else if (range < -atr[ai] * 1.5) signals.push(s(candles[i].timestamp, symbol, closes[i]));
    else signals.push(h(candles[i].timestamp, symbol, closes[i]));
  }
  return signals;
}

// ============================================================================
// Strategy 13: ATR Channel Breakout
// ============================================================================
function strategyATRChannel(candles: OHLCV[], symbol: string): EngineSignal[] {
  const closes = candles.map(c => c.close);
  const highs = candles.map(c => c.high);
  const lows = candles.map(c => c.low);
  const atr = calculateATR(highs, lows, closes, 14);
  const signals: EngineSignal[] = [];
  const offset = closes.length - atr.length - 1;
  for (let i = 0; i < candles.length; i++) {
    const ai = i - offset;
    if (ai < 0 || ai >= atr.length || i < 20) {
      signals.push(h(candles[i].timestamp, symbol, closes[i])); continue;
    }
    let sma20 = 0;
    for (let j = i - 19; j <= i; j++) sma20 += closes[j];
    sma20 /= 20;
    const upper = sma20 + atr[ai] * 2;
    const lower = sma20 - atr[ai] * 2;
    if (closes[i] > upper) signals.push(b(candles[i].timestamp, symbol, closes[i]));
    else if (closes[i] < lower) signals.push(s(candles[i].timestamp, symbol, closes[i]));
    else signals.push(h(candles[i].timestamp, symbol, closes[i]));
  }
  return signals;
}

// ============================================================================
// Strategy 14: ADX Strength + DI Direction
// ============================================================================
function strategyADXStrength(candles: OHLCV[], symbol: string): EngineSignal[] {
  const closes = candles.map(c => c.close);
  const highs = candles.map(c => c.high);
  const lows = candles.map(c => c.low);
  const adxResult = calculateADX(highs, lows, closes, 14);
  const { adx, plusDI, minusDI } = adxResult;
  const signals: EngineSignal[] = [];
  for (let i = 0; i < candles.length; i++) {
    const ai = i - (closes.length - adx.length);
    if (ai < 0 || ai >= adx.length) {
      signals.push(h(candles[i].timestamp, symbol, closes[i])); continue;
    }
    const a = adx[ai], pdi = plusDI[ai], mdi = minusDI[ai];
    if (a === undefined || pdi === undefined || mdi === undefined) {
      signals.push(h(candles[i].timestamp, symbol, closes[i])); continue;
    }
    if (a > 25 && pdi > mdi) signals.push(b(candles[i].timestamp, symbol, closes[i]));
    else if (a > 25 && mdi > pdi) signals.push(s(candles[i].timestamp, symbol, closes[i]));
    else signals.push(h(candles[i].timestamp, symbol, closes[i]));
  }
  return signals;
}

// ============================================================================
// Strategy 15: Pattern Detection (Head & Shoulders, Double Top/Bottom)
// ============================================================================
function strategyPatternDetection(candles: OHLCV[], symbol: string): EngineSignal[] {
  const closes = candles.map(c => c.close);
  const patterns = detectPatterns(closes);
  const signals: EngineSignal[] = [];
  for (let i = 0; i < candles.length; i++) {
    const activePatterns = patterns.filter(p => i >= p.startIndex && i <= p.endIndex);
    const hasBearish = activePatterns.some(p => p.type === "head-and-shoulders" || p.type === "double-top");
    const hasBullish = activePatterns.some(p => p.type === "double-bottom" || p.type === "triangle");
    if (hasBullish) signals.push(b(candles[i].timestamp, symbol, closes[i]));
    else if (hasBearish) signals.push(s(candles[i].timestamp, symbol, closes[i]));
    else signals.push(h(candles[i].timestamp, symbol, closes[i]));
  }
  return signals;
}

// ============================================================================
// Strategy 16: Z-Score Reversion (quantitative)
// ============================================================================
function strategyZScoreReversion(candles: OHLCV[], symbol: string): EngineSignal[] {
  const closes = candles.map(c => c.close);
  const sma50 = calculateSMA(closes, 50);
  const signals: EngineSignal[] = [];
  for (let i = 0; i < candles.length; i++) {
    if (i < 50) { signals.push(h(candles[i].timestamp, symbol, closes[i])); continue; }
    const si = i - (closes.length - sma50.length);
    const sma = si >= 0 ? sma50[si] : undefined;
    const uptrend = sma !== undefined && closes[i] > sma;
    try {
      const window = closes.slice(i - 20, i + 1);
      const mr = calculateMeanReversion(window);
      if ((mr.signal === "oversold" && uptrend && closes[i] > closes[i - 1]) || (uptrend && mr.zScore > 0.3 && mr.zScore < 1.5 && closes[i] > closes[i - 3]))
        signals.push(b(candles[i].timestamp, symbol, closes[i], 0.8));
      else if ((mr.signal === "overbought" && !uptrend) || (!uptrend && mr.zScore < -1.0 && closes[i] < closes[i - 2]))
        signals.push(s(candles[i].timestamp, symbol, closes[i], 0.75));
      else signals.push(h(candles[i].timestamp, symbol, closes[i]));
    } catch { signals.push(h(candles[i].timestamp, symbol, closes[i])); }
  }
  return signals;
}

// ============================================================================
// Strategy 17: Momentum Divergence (RSI vs Price)
// ============================================================================
function strategyMomentumDivergence(candles: OHLCV[], symbol: string): EngineSignal[] {
  const closes = candles.map(c => c.close);
  const rsi = calculateRSI(closes, 14);
  const sma50 = calculateSMA(closes, 50);
  const signals: EngineSignal[] = [];
  for (let i = 0; i < candles.length; i++) {
    const ri = i - (closes.length - rsi.length);
    const si = i - (closes.length - sma50.length);
    if (i < 20 || ri < 5 || ri >= rsi.length || si < 0) {
      signals.push(h(candles[i].timestamp, symbol, closes[i])); continue;
    }
    const sma = sma50[si];
    if (sma === undefined) { signals.push(h(candles[i].timestamp, symbol, closes[i])); continue; }
    const uptrend = closes[i] > sma;
    const priceHigher = closes[i] > closes[i - 5];
    const rsiHigher = rsi[ri] > rsi[ri - 5];
    if (uptrend && priceHigher && rsiHigher && rsi[ri] > 52 && rsi[ri] < 72)
      signals.push(b(candles[i].timestamp, symbol, closes[i], 0.8));
    else if (!priceHigher && rsiHigher && rsi[ri] < 42 && uptrend)
      signals.push(b(candles[i].timestamp, symbol, closes[i], 0.85));
    else if (priceHigher && !rsiHigher && rsi[ri] > 68 && !uptrend)
      signals.push(s(candles[i].timestamp, symbol, closes[i], 0.8));
    else if (!uptrend && !priceHigher && !rsiHigher && rsi[ri] < 45)
      signals.push(s(candles[i].timestamp, symbol, closes[i], 0.75));
    else signals.push(h(candles[i].timestamp, symbol, closes[i]));
  }
  return signals;
}

// ============================================================================
// Strategy 18: Risk-Adjusted Entry (Kelly + Volatility)
// ============================================================================
function strategyRiskAdjustedEntry(candles: OHLCV[], symbol: string): EngineSignal[] {
  const closes = candles.map(c => c.close);
  const rsi = calculateRSI(closes, 14);
  const sma50 = calculateSMA(closes, 50);
  const sma20 = calculateSMA(closes, 20);
  const returns: number[] = [];
  for (let i = 1; i < closes.length; i++) returns.push((closes[i] - closes[i - 1]) / closes[i - 1]);
  const signals: EngineSignal[] = [];
  for (let i = 0; i < candles.length; i++) {
    const ri = i - (closes.length - rsi.length);
    const s50i = i - (closes.length - sma50.length);
    const s20i = i - (closes.length - sma20.length);
    if (ri < 0 || s50i < 0 || s20i < 0 || i < 20) {
      signals.push(h(candles[i].timestamp, symbol, closes[i])); continue;
    }
    const r = rsi[ri], sma50v = sma50[s50i], sma20v = sma20[s20i];
    if (r === undefined || sma50v === undefined || sma20v === undefined) {
      signals.push(h(candles[i].timestamp, symbol, closes[i])); continue;
    }
    const uptrend = closes[i] > sma50v && sma20v > sma50v;
    const downtrend = closes[i] < sma50v && sma20v < sma50v;
    const recentReturns = returns.slice(Math.max(0, i - 20), i);
    const wins = recentReturns.filter(x => x > 0);
    const losses = recentReturns.filter(x => x < 0);
    const winRate = wins.length / Math.max(recentReturns.length, 1);
    const avgWin = wins.length > 0 ? wins.reduce((a, b) => a + b, 0) / wins.length : 0;
    const avgLoss = losses.length > 0 ? Math.abs(losses.reduce((a, b) => a + b, 0) / losses.length) : 1;
    const kelly = calculateKellyCriterion(winRate, avgWin, avgLoss);
    if (kelly > 0.1 && (r < 35 || (r < 50 && uptrend)))
      signals.push(b(candles[i].timestamp, symbol, closes[i]));
    else if (kelly > 0.1 && r > 70 && downtrend)
      signals.push(s(candles[i].timestamp, symbol, closes[i]));
    else if (uptrend && r < 50 && rsi[Math.max(0, ri - 1)] !== undefined && rsi[ri - 1] !== undefined && r > (rsi[ri - 1] ?? 50))
      signals.push(b(candles[i].timestamp, symbol, closes[i]));
    else signals.push(h(candles[i].timestamp, symbol, closes[i]));
  }
  return signals;
}

// ============================================================================
// Strategy 19: SuperTrend + Parabolic SAR + DEMA/TEMA Confluence
// ============================================================================
function strategySuperTrendPSAR(candles: OHLCV[], symbol: string): EngineSignal[] {
  const closes = candles.map(c => c.close);
  const ohlcv = candles.map(c => ({ open: c.open, high: c.high, low: c.low, close: c.close, volume: c.volume }));
  const signals: EngineSignal[] = [];
  if (candles.length < 30) {
    return candles.map(c => h(c.timestamp, symbol, c.close));
  }
  const st = SuperTrend(ohlcv, 10, 3);
  const psar = ParabolicSAR(ohlcv);
  const dema = DEMA(closes, 20);
  const tema = TEMA(closes, 20);

  const stOffset = candles.length - st.length;
  const psarOffset = candles.length - psar.length;
  const demaOffset = candles.length - dema.length;
  const temaOffset = candles.length - tema.length;

  for (let i = 0; i < candles.length; i++) {
    const si = i - stOffset;
    const pi = i - psarOffset;
    const di = i - demaOffset;
    const ti = i - temaOffset;
    if (si < 0 || pi < 0 || di < 0 || ti < 0) {
      signals.push(h(candles[i].timestamp, symbol, closes[i]));
      continue;
    }
    const stUp = closes[i] >= st[si];
    const psarUp = closes[i] > psar[pi];
    const emaBull = tema[ti] > dema[di] && closes[i] > dema[di];
    const emaBear = tema[ti] < dema[di] && closes[i] < dema[di];

    if (stUp && psarUp && emaBull) {
      signals.push(b(candles[i].timestamp, symbol, closes[i], 0.85));
    } else if (!stUp && !psarUp && emaBear) {
      signals.push(s(candles[i].timestamp, symbol, closes[i], 0.85));
    } else {
      signals.push(h(candles[i].timestamp, symbol, closes[i]));
    }
  }
  return signals;
}

// ============================================================================
// Strategy 20: Kalman Filter + TimeSeries (ARIMA/HoltWinters) Velocity
// ============================================================================
function strategyKalmanTimeSeries(candles: OHLCV[], symbol: string): EngineSignal[] {
  const closes = candles.map(c => c.close);
  const signals: EngineSignal[] = [];
  if (candles.length < 20) return candles.map(c => h(c.timestamp, symbol, c.close));

  const sma20 = calculateSMA(closes, 20);
  const sma50 = calculateSMA(closes, 50);

  for (let i = 0; i < candles.length; i++) {
    const s20i = i - (closes.length - sma20.length);
    const s50i = i - (closes.length - sma50.length);
    if (i < 30 || s20i < 0 || s50i < 0) {
      signals.push(h(candles[i].timestamp, symbol, closes[i]));
      continue;
    }
    // Scale-invariant normalized Kalman filter on recent 25-bar window
    const base = closes[i - 20] || 1;
    const kf = new KalmanFilter({
      F: [[1, 1], [0, 1]],
      H: [[1, 0]],
      Q: [[0.0005, 0], [0, 0.0001]],
      R: [[0.001]],
      x0: [[1], [0]],
      P0: [[0.01, 0], [0, 0.01]],
    });
    let estNorm = 1;
    let velNorm = 0;
    for (let j = i - 20; j <= i; j++) {
      kf.predict();
      const st = kf.update(closes[j] / base);
      estNorm = st?.[0]?.[0] ?? (closes[j] / base);
      velNorm = st?.[1]?.[0] ?? 0;
    }
    const currNorm = closes[i] / base;
    const m20 = sma20[s20i] ?? closes[i];
    const m50 = sma50[s50i] ?? closes[i];

    if (currNorm > estNorm && velNorm > 0.003 && closes[i] > m50 && m20 > m50) {
      signals.push(b(candles[i].timestamp, symbol, closes[i], Math.min(1, velNorm * 80)));
    } else if (currNorm < estNorm && velNorm < -0.004 && closes[i] < m50 && m20 < m50) {
      signals.push(s(candles[i].timestamp, symbol, closes[i], Math.min(1, Math.abs(velNorm) * 80)));
    } else {
      signals.push(h(candles[i].timestamp, symbol, closes[i]));
    }
  }
  return signals;
}

// ============================================================================
// Strategy 21: Multi-Agent Swarm (Momentum + MeanReversion + Technical Agents)
// ============================================================================
function strategyMultiAgentSwarm(candles: OHLCV[], symbol: string): EngineSignal[] {
  const closes = candles.map(c => c.close);
  const rsi = calculateRSI(closes, 14);
  const sma20 = calculateSMA(closes, 20);
  const sma50 = calculateSMA(closes, 50);
  const stoch = calculateStochastic(candles.map(c => c.high), candles.map(c => c.low), closes, 14);
  const momAgent = new MomentumAgent("swarm-mom", 10000);
  const mrAgent = new MeanReversionAgent("swarm-mr", 10000);
  const techAgent = new TechnicalAgent("swarm-tech", 10000);
  const signals: EngineSignal[] = [];

  for (let i = 0; i < candles.length; i++) {
    const ri = i - (closes.length - rsi.length);
    const s20i = i - (closes.length - sma20.length);
    const s50i = i - (closes.length - sma50.length);
    const sti = i - (closes.length - stoch.k.length);
    if (ri < 0 || s20i < 0 || s50i < 0 || sti < 0 || i < 50) {
      signals.push(h(candles[i].timestamp, symbol, closes[i]));
      continue;
    }
    const win20 = closes.slice(i - 19, i + 1);
    const mean20 = sma20[s20i] ?? closes[i];
    const std20 = Math.sqrt(win20.reduce((s, v) => s + (v - mean20) ** 2, 0) / 20) || 1;
    const zScore = (closes[i] - mean20) / std20;
    const momPct = ((closes[i] - closes[i - 10]) / Math.max(1e-9, closes[i - 10])) * 100;
    const macdSig = (mean20 - (sma50[s50i] ?? closes[i])) / Math.max(1, closes[i]);

    const md = {
      symbol,
      timestamp: new Date(candles[i].timestamp),
      open: candles[i].open,
      high: candles[i].high,
      low: candles[i].low,
      close: candles[i].close,
      volume: candles[i].volume,
      indicators: {
        rsi: rsi[ri] ?? 50,
        sma20: mean20,
        sma50: sma50[s50i] ?? closes[i],
        macd: macdSig,
        macdSignal: macdSig,
        momentum: momPct,
        zScore,
        stochastic: stoch.k[sti] ?? 50,
      },
    };
    const d1 = momAgent.decide(md);
    const d2 = mrAgent.decide(md);
    const d3 = techAgent.decide(md);
    const buyCount = [d1, d2, d3].filter(d => d.action === "buy").length;
    const sellCount = [d1, d2, d3].filter(d => d.action === "sell").length;
    const uptrend = closes[i] > (sma50[s50i] ?? closes[i]);
    if (buyCount >= 2 || (d1.action === "buy" && uptrend && (rsi[ri] ?? 50) > 50))
      signals.push(b(candles[i].timestamp, symbol, closes[i], Math.max(0.65, buyCount / 3)));
    else if (sellCount >= 2 && !uptrend)
      signals.push(s(candles[i].timestamp, symbol, closes[i], Math.max(0.65, sellCount / 3)));
    else signals.push(h(candles[i].timestamp, symbol, closes[i]));
  }
  return signals;
}

// ============================================================================
// Strategy 22: Adaptive Analytics (CCI + MFI + Williams%R + CMF + Keltner/Donchian)
// ============================================================================
function strategyAdaptiveAnalytics(candles: OHLCV[], symbol: string): EngineSignal[] {
  const closes = candles.map(c => c.close);
  const ohlcv = candles.map(c => ({ open: c.open, high: c.high, low: c.low, close: c.close, volume: c.volume }));
  const signals: EngineSignal[] = [];
  if (candles.length < 30) return candles.map(c => h(c.timestamp, symbol, c.close));

  const cci = CCI(ohlcv, 20);
  const mfi = MFI(ohlcv, 14);
  const wr = WilliamsR(ohlcv, 14);
  const cmf = ChaikinMoneyFlow(ohlcv, 20);
  const dc = DonchianChannels(ohlcv, 20);

  const cciOff = candles.length - cci.length;
  const mfiOff = candles.length - mfi.length;
  const wrOff = candles.length - wr.length;
  const cmfOff = candles.length - cmf.length;
  const dcOff = candles.length - dc.length;

  for (let i = 0; i < candles.length; i++) {
    const ci = i - cciOff;
    const mi = i - mfiOff;
    const wi = i - wrOff;
    const cmi = i - cmfOff;
    const dci = i - dcOff;
    if (ci < 0 || mi < 0 || wi < 0 || cmi < 0 || dci < 0) {
      signals.push(h(candles[i].timestamp, symbol, closes[i]));
      continue;
    }
    const cciVal = cci[ci];
    const mfiVal = mfi[mi];
    const wrVal = wr[wi];
    const cmfVal = cmf[cmi];
    const dcMid = dc[dci].middle;

    if ((cciVal > 50 || (cciVal < -100 && cmfVal > 0)) && mfiVal < 75 && closes[i] > dcMid && cmfVal > 0.02) {
      signals.push(b(candles[i].timestamp, symbol, closes[i], 0.8));
    } else if (cciVal < -80 && mfiVal > 65 && wrVal > -25 && closes[i] < dcMid && cmfVal < -0.05) {
      signals.push(s(candles[i].timestamp, symbol, closes[i], 0.8));
    } else {
      signals.push(h(candles[i].timestamp, symbol, closes[i]));
    }
  }
  return signals;
}

// ============================================================================
// Strategy 23: Upstream Hybrid (Freqtrade + Hummingbot Reservation Skew)
// ============================================================================
function strategyUpstreamHybrid(candles: OHLCV[], symbol: string): EngineSignal[] {
  const closes = candles.map(c => c.close);
  const signals: EngineSignal[] = [];
  const ema12 = calculateEMA(closes, 12);
  const ema26 = calculateEMA(closes, 26);
  const rsi14 = calculateRSI(closes, 14);
  const e26Off = closes.length - ema26.length;
  const e12Off = closes.length - ema12.length;
  const rsiOff = closes.length - rsi14.length;

  for (let i = 0; i < candles.length; i++) {
    const i12 = i - e12Off;
    const i26 = i - e26Off;
    const ir = i - rsiOff;
    if (i12 < 0 || i26 < 0 || ir < 0 || i < 30) {
      signals.push(h(candles[i].timestamp, symbol, closes[i]));
      continue;
    }
    const vol = Math.abs(closes[i] - closes[i - 1]) / Math.max(1e-9, closes[i - 1]);
    const hb = hummingbotInspiredQuote(closes[i], 0, vol);
    const e12 = ema12[i12];
    const e26 = ema26[i26];
    const r = rsi14[ir];

    if (e12 > e26 && r > 42 && r < 72 && hb.reservationPrice >= closes[i] * 0.999) {
      signals.push(b(candles[i].timestamp, symbol, closes[i], 0.75));
    } else if (e12 < e26 && r < 45 && hb.askSpread > 0.0005) {
      signals.push(s(candles[i].timestamp, symbol, closes[i], 0.75));
    } else {
      signals.push(h(candles[i].timestamp, symbol, closes[i]));
    }
  }
  return signals;
}

// ============================================================================
// Strategy 24: Deep RL GAE Momentum Advantage
// ============================================================================
function strategyDeepRLMomentum(candles: OHLCV[], symbol: string): EngineSignal[] {
  const closes = candles.map(c => c.close);
  const sma50 = calculateSMA(closes, 50);
  const signals: EngineSignal[] = [];
  const returns: number[] = [0];
  for (let i = 1; i < closes.length; i++) {
    returns.push((closes[i] - closes[i - 1]) / Math.max(1e-9, closes[i - 1]));
  }

  for (let i = 0; i < candles.length; i++) {
    const si = i - (closes.length - sma50.length);
    if (i < 20 || si < 0) {
      signals.push(h(candles[i].timestamp, symbol, closes[i]));
      continue;
    }
    const winRets = returns.slice(i - 10, i + 1);
    const vals = winRets.map(r => r * 0.7);
    const dones = winRets.map((_, idx) => idx === winRets.length - 1);
    const gae = calculateGAE(winRets, vals, dones, 0.98, 0.92);
    const adv = gae[gae.length - 1] ?? 0;
    const uptrend = closes[i] > (sma50[si] ?? closes[i]);

    if (adv > 0.004 && uptrend) {
      signals.push(b(candles[i].timestamp, symbol, closes[i], Math.min(1, adv * 50)));
    } else if (adv < -0.008 && !uptrend) {
      signals.push(s(candles[i].timestamp, symbol, closes[i], Math.min(1, Math.abs(adv) * 50)));
    } else {
      signals.push(h(candles[i].timestamp, symbol, closes[i]));
    }
  }
  return signals;
}

// ============================================================================
// Ensemble Builder (24 Strategies + Full Lib Integration)
// ============================================================================

export function precomputeAllStrategySignals(candles: OHLCV[], symbol: string): EngineSignal[][] {
  return [
    strategyMeanReversion(candles, symbol),
    strategyMomentumBreakout(candles, symbol),
    strategyMACDCrossover(candles, symbol),
    strategyTrendFollower(candles, symbol),
    strategyVolumeProfile(candles, symbol),
    strategyMultiTimeframe(candles, symbol),
    strategyIchimokuCloud(candles, symbol),
    strategyStochasticRSI(candles, symbol),
    strategyHurstRegime(candles, symbol),
    strategyQuantumEntropy(candles, symbol),
    strategyOrderFlowDelta(candles, symbol),
    strategyVolatilityBreakout(candles, symbol),
    strategyATRChannel(candles, symbol),
    strategyADXStrength(candles, symbol),
    strategyPatternDetection(candles, symbol),
    strategyZScoreReversion(candles, symbol),
    strategyMomentumDivergence(candles, symbol),
    strategyRiskAdjustedEntry(candles, symbol),
    strategySuperTrendPSAR(candles, symbol),
    strategyKalmanTimeSeries(candles, symbol),
    strategyMultiAgentSwarm(candles, symbol),
    strategyAdaptiveAnalytics(candles, symbol),
    strategyUpstreamHybrid(candles, symbol),
    strategyDeepRLMomentum(candles, symbol),
  ];
}

export function combineSignalsWithWeights(
  allSignals: EngineSignal[][],
  candles: OHLCV[],
  symbol: string,
  weights: Record<string, number>,
  threshold: number,
  precomputedRegimeMultipliers?: number[]
): EngineSignal[] {
  const totalWeight = STRATEGY_NAMES.reduce((s, n) => s + (weights[n] ?? STRATEGY_WEIGHTS[n]), 0);
  const closes = candles.map(c => c.close);
  const regimeMultipliers: number[] = precomputedRegimeMultipliers ?? [];

  if (regimeMultipliers.length !== candles.length) {
    let curMult = 1.0;
    for (let i = 0; i < candles.length; i++) {
      if (i >= 100 && i % 5 === 0) {
        try {
          const hurst = calculateHurstExponent(closes.slice(i - 100, i + 1));
          if (hurst.interpretation === "trending") curMult = 1.25;
          else if (hurst.interpretation === "mean-reverting") curMult = 0.85;
          else curMult = 0.70;
        } catch {}
      }
      regimeMultipliers[i] = curMult;
    }
  }

  const combined: EngineSignal[] = [];
  for (let i = 0; i < candles.length; i++) {
    let score = 0;
    let weightedStrength = 0;
    let activeWeightSum = 0;
    for (let idx = 0; idx < STRATEGY_NAMES.length; idx++) {
      const sig = allSignals[idx]?.[i];
      const vote = sig ? signalToVote(sig) : 0;
      const w = weights[STRATEGY_NAMES[idx]] ?? STRATEGY_WEIGHTS[STRATEGY_NAMES[idx]];
      score += vote * w;
      if (sig && sig.type !== "HOLD") {
        weightedStrength += Math.abs(vote) * w;
        activeWeightSum += w;
      }
    }
    if (totalWeight > 0) score /= totalWeight;

    const regimeMultiplier = regimeMultipliers[i] ?? 1.0;
    const avgStrength = activeWeightSum > 0 ? weightedStrength / activeWeightSum : 0;
    const strengthMultiplier = 0.65 + avgStrength * 0.45;
    const adjustedScore = score * regimeMultiplier * strengthMultiplier;

    let type: EngineSignal["type"] = "HOLD";
    let strength = 0;
    if (adjustedScore > threshold) {
      type = "BUY";
      strength = Math.min(1, adjustedScore / Math.max(0.05, threshold * 2));
    } else if (adjustedScore < -threshold) {
      type = "SELL";
      strength = Math.min(1, -adjustedScore / Math.max(0.05, threshold * 2));
    }
    combined.push({ timestamp: candles[i].timestamp, type, symbol, price: candles[i].close, strength });
  }
  return combined;
}

export function buildEnsembleSignals(candles: OHLCV[], symbol: string): EngineSignal[] {
  const allSignals = precomputeAllStrategySignals(candles, symbol);
  return combineSignalsWithWeights(allSignals, candles, symbol, STRATEGY_WEIGHTS, ENSEMBLE_THRESHOLD);
}

export { runFullLibPipeline, CONNECTED_LIB_MODULES, type FullLibAnalysisOutput };

// ============================================================================
// Utility helpers
// ============================================================================

export function toMarketData(candles: OHLCV[]): Array<{ timestamp: Date; symbol: string; open: number; high: number; low: number; close: number; volume: number }> {
  return candles.map(c => ({
    timestamp: new Date(c.timestamp), symbol: "BTC/USDT",
    open: c.open, high: c.high, low: c.low, close: c.close, volume: c.volume,
  }));
}

export function computeSMAHelper(data: number[], period: number): (number | null)[] {
  return computeSMA(data, period);
}

// ============================================================================
// Risk Management Helpers
// ============================================================================

export function getRiskManagement() {
  return {
    stopLossMultiplier: STOP_LOSS_ATR_MULT,
    takeProfitMultiplier: TAKE_PROFIT_ATR_MULT,
    positionSizePct: POSITION_SIZE_PCT,
    maxConcurrentPositions: MAX_CONCURRENT_POSITIONS,
    trailingStopPct: TRAILING_STOP_PCT,
    ensembleThreshold: ENSEMBLE_THRESHOLD,
  };
}

// ============================================================================
// StrategyEngine class (compatible with original)
// ============================================================================

export type { BacktestConfig, MarketData, Strategy, BacktestResult, Signal as BTSignal } from "../../api/lib/backtesting/backtestEngine";
import {
  BacktestEngine,
  type BacktestConfig,
  type MarketData,
  type Strategy as BTStrategy,
  type Signal as BTSignal,
} from "../../api/lib/backtesting/backtestEngine";

export class StrategyEngine {
  private symbol: string;
  private timeframe: string;
  private candles: OHLCV[];
  constructor(symbol: string, timeframe: string, candles: OHLCV[]) {
    this.symbol = symbol;
    this.timeframe = timeframe;
    this.candles = candles;
  }
  getSignals(): EngineSignal[] {
    return buildEnsembleSignals(this.candles, this.symbol);
  }
  getStrategy(): BTStrategy {
    const ensembleSignals = buildEnsembleSignals(this.candles, this.symbol);
    const btSignals: BTSignal[] = ensembleSignals.map(s => ({
      timestamp: new Date(s.timestamp),
      type: s.type === "BUY" ? "buy" : s.type === "SELL" ? "sell" : "close",
      symbol: this.symbol,
      price: s.price,
    }));
    return {
      name: "Advanced Multi-Strategy Ensemble",
      parameters: { strategyNames: STRATEGY_NAMES, weights: STRATEGY_WEIGHTS, ensembleThreshold: ENSEMBLE_THRESHOLD },
      generateSignals: () => btSignals,
    };
  }
  getRiskManagement() { return getRiskManagement(); }
}

// ============================================================================
// Re-exports for compatibility
// ============================================================================

export const NAMES = STRATEGY_NAMES;
export const STOP_LOSS_ATR_MULT_EXP = STOP_LOSS_ATR_MULT;
export const TAKE_PROFIT_ATR_MULT_EXP = TAKE_PROFIT_ATR_MULT;
export const POSITION_SIZE_PCT_EXP = POSITION_SIZE_PCT;
export const MAX_CONCURRENT_POSITIONS_EXP = MAX_CONCURRENT_POSITIONS;
