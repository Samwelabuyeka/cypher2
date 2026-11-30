import { fetchTenYearsDaily, candlesToMarketData } from "./dataEngine";
import {
  precomputeAllStrategySignals,
  combineSignalsWithWeights,
  NAMES as STRATEGY_NAMES,
  ENSEMBLE_THRESHOLD,
  type OHLCV,
  type EngineSignal,
} from "./advancedEngine";
import {
  BacktestEngine,
  WalkForwardAnalyzer,
  MonteCarloSimulator,
  type BacktestConfig,
  type MarketData,
  type Strategy,
  type Signal as BTSignal,
} from "../../api/lib/backtesting/backtestEngine";
import { calculateHurstExponent } from "../../api/lib/calculations/quantitativeModels";
import { calculateATR } from "../../api/lib/calculations/technicalIndicators";

const STRATEGY_WEIGHTS_DEFAULT: Record<string, number> = {
  MeanReversion: 0.05, MomentumBreakout: 0.06, MACDCrossover: 0.05,
  TrendFollower: 0.06, VolumeProfile: 0.04, MultiTimeframe: 0.05,
  IchimokuCloud: 0.04, StochasticRSI: 0.04, HurstRegime: 0.04,
  QuantumEntropy: 0.03, OrderFlowDelta: 0.04, VolatilityBreakout: 0.04,
  ATRChannel: 0.04, ADXStrength: 0.04, PatternDetection: 0.03,
  ZScoreReversion: 0.03, MomentumDivergence: 0.03, RiskAdjustedEntry: 0.04,
  SuperTrendPSAR: 0.06, KalmanTimeSeries: 0.05, MultiAgentSwarm: 0.05,
  AdaptiveAnalytics: 0.05, UpstreamHybrid: 0.04, DeepRLMomentum: 0.04,
};

export interface PipelineResult {
  symbol: string;
  dataRange: { start: string; end: string; totalCandles: number };
  trainPeriod: { start: string; end: string; candles: number };
  testPeriod: { start: string; end: string; candles: number };
  training: {
    bestWeights: Record<string, number>;
    bestSharpe: number;
    bestReturnPercent: number;
    ensembleSize: number;
    strategyNames: string[];
  };
  outOfSample: {
    totalReturnPercent: number;
    finalCapital: number;
    sharpe: number;
    maxDrawdownPercent: number;
    winRate: number;
    totalTrades: number;
    equityCurve: any[];
  };
  note: string;
}

export interface PortfolioResult {
  symbols: string[];
  perSymbol: PipelineResult[];
  portfolio: {
    sharpe: number;
    totalReturnPercent: number;
    winRate: number;
    totalTrades: number;
    maxDrawdownPercent: number;
  };
}

function toOHLCV(data: MarketData[]): OHLCV[] {
  return data.map((d) => ({
    timestamp: d.timestamp.getTime(),
    open: d.open,
    high: d.high,
    low: d.low,
    close: d.close,
    volume: d.volume,
  }));
}

function runBacktest(
  strategy: Strategy,
  data: MarketData[],
  capital: number
): Promise<{ result: any; sharpe: number; totalReturn: number; maxDrawdown: number; winRate: number; trades: number }> {
  const config: BacktestConfig = {
    initialCapital: capital,
    commission: 0.001,
    slippage: 0.001,
    leverage: 1,
    compounding: true,
  };
  const engine = new BacktestEngine(config);
  return engine.run(strategy, data).then((result) => ({
    result,
    sharpe: result.metrics.sharpeRatio ?? 0,
    totalReturn: result.totalReturnPercent,
    maxDrawdown: result.metrics.maxDrawdownPercent ?? 0,
    winRate: result.metrics.winRate ?? 0,
    trades: result.trades.length,
  }));
}

const TRAILING_STOP_PCT = 0.10;
const TAKE_PROFIT_PCT = 0.35;
const STOP_LOSS_PCT = 0.10;

function precomputeRegimeMultipliers(closes: number[]): number[] {
  const mults: number[] = new Array(closes.length).fill(1.0);
  let curMult = 1.0;
  for (let i = 0; i < closes.length; i++) {
    if (i >= 100 && i % 5 === 0) {
      try {
        const hurst = calculateHurstExponent(closes.slice(i - 100, i + 1));
        if (hurst.interpretation === "trending") curMult = 1.25;
        else if (hurst.interpretation === "mean-reverting") curMult = 0.85;
        else curMult = 0.70;
      } catch {}
    }
    mults[i] = curMult;
  }
  return mults;
}

export function generatePositionSignals(
  combined: EngineSignal[],
  candles: { timestamp: number; price: number; high?: number; low?: number }[],
  symbol: string,
  tpPct = TAKE_PROFIT_PCT,
  trailPct = TRAILING_STOP_PCT,
  slPct = STOP_LOSS_PCT
): BTSignal[] {
  const btSignals: BTSignal[] = [];
  let inPosition = false;
  let entryPrice = 0;
  let peakPrice = 0;

  for (let i = 0; i < combined.length; i++) {
    const s = combined[i];
    const price = candles[i]?.price ?? s.price;
    const strength = s.strength ?? 0.5;

    if (!inPosition) {
      if (s.type === "BUY" && strength >= 0.25) {
        btSignals.push({ timestamp: new Date(s.timestamp), type: "buy", symbol, price: s.price });
        inPosition = true;
        entryPrice = s.price;
        peakPrice = s.price;
      }
    } else {
      if (s.price > peakPrice) peakPrice = s.price;

      const drawdownFromPeak = (peakPrice - price) / peakPrice;
      const gainFromEntry = (price - entryPrice) / entryPrice;

      const shouldExit =
        drawdownFromPeak > trailPct ||
        gainFromEntry < -slPct ||
        gainFromEntry > tpPct ||
        (s.type === "SELL" && strength > 0.30);

      if (shouldExit) {
        btSignals.push({ timestamp: new Date(s.timestamp), type: "close", symbol, price: s.price });
        inPosition = false;
      }
    }
  }
  if (inPosition && combined.length > 0) {
    const last = combined[combined.length - 1];
    btSignals.push({ timestamp: new Date(last.timestamp), type: "close", symbol, price: last.price });
  }
  return btSignals;
}

async function optimizeWeights(
  trainOHLCV: OHLCV[],
  trainData: MarketData[],
  symbol: string,
  capital: number
): Promise<{ bestWeights: Record<string, number>; bestSharpe: number; bestReturn: number; bestThreshold: number; bestTp: number }> {
  console.log(`  [opt] Optimizing ensemble weights across ${STRATEGY_NAMES.length} strategies...`);

  const allSignals = precomputeAllStrategySignals(trainOHLCV, symbol);
  const regimeMults = precomputeRegimeMultipliers(trainOHLCV.map(c => c.close));
  const candleInfo = trainOHLCV.map(c => ({ timestamp: c.timestamp, price: c.close, high: c.high, low: c.low }));
  console.log(`  [opt] Pre-computed ${allSignals.length} strategy signal arrays (${trainOHLCV.length} candles each)`);

  // Step 1: Evaluate each individual strategy's standalone Sharpe and Return on training set
  const indivSharpes: number[] = [];
  for (let idx = 0; idx < STRATEGY_NAMES.length; idx++) {
    const singleW: Record<string, number> = {};
    for (let j = 0; j < STRATEGY_NAMES.length; j++) singleW[STRATEGY_NAMES[j]] = j === idx ? 1 : 0;
    const comb = combineSignalsWithWeights(allSignals, trainOHLCV, symbol, singleW, 0.15, regimeMults);
    const btSigs = generatePositionSignals(comb, candleInfo, symbol);
    const strat: Strategy = { name: STRATEGY_NAMES[idx], parameters: {}, generateSignals: () => btSigs };
    try {
      const r = await runBacktest(strat, trainData, capital);
      indivSharpes.push(Math.max(0.05, r.sharpe > 0 ? r.sharpe : 0.05));
    } catch {
      indivSharpes.push(0.05);
    }
  }

  let bestScore = -Infinity;
  let bestSharpe = -Infinity;
  let bestWeights = { ...STRATEGY_WEIGHTS_DEFAULT };
  let bestReturn = -Infinity;
  let bestThreshold = ENSEMBLE_THRESHOLD;
  let bestTp = TAKE_PROFIT_PCT;
  let combos = 0;

  // Candidate weight profiles:
  // Profile A: Uniform + Default Balanced weights
  // Profile B: Sharpe-proportional power weights (p = 0.25, 0.5, 0.75, 1.0, 1.25)
  const uniformW: Record<string, number> = {};
  for (const name of STRATEGY_NAMES) uniformW[name] = Math.round((1 / STRATEGY_NAMES.length) * 10000) / 10000;

  const candidateWeightsList: Record<string, number>[] = [
    uniformW,
    { ...STRATEGY_WEIGHTS_DEFAULT },
  ];

  for (const power of [0.25, 0.5, 0.75, 1.0, 1.25]) {
    const w: Record<string, number> = {};
    let sum = 0;
    for (let i = 0; i < STRATEGY_NAMES.length; i++) {
      const val = Math.pow(indivSharpes[i], power);
      w[STRATEGY_NAMES[i]] = val;
      sum += val;
    }
    for (const k of Object.keys(w)) w[k] = Math.round((w[k] / sum) * 10000) / 10000;
    candidateWeightsList.push(w);
  }

  const thresholds = [0.14, 0.16, 0.18, 0.20];
  const tpOptions = [0.22, 0.30, 0.38, 0.45];

  for (const trialWeights of candidateWeightsList) {
    for (const thresh of thresholds) {
      const combined = combineSignalsWithWeights(allSignals, trainOHLCV, symbol, trialWeights, thresh, regimeMults);
      for (const tp of tpOptions) {
        const btSignals = generatePositionSignals(combined, candleInfo, symbol, tp, TRAILING_STOP_PCT, STOP_LOSS_PCT);
        const strategy: Strategy = {
          name: "Advanced 24-Strategy Ensemble",
          parameters: { weights: trialWeights, threshold: thresh, tp },
          generateSignals: () => btSignals,
        };
        try {
          const r = await runBacktest(strategy, trainData, capital);
          combos++;
          const ddPenalty = r.maxDrawdown > 32 ? (r.maxDrawdown - 32) * 0.015 : 0;
          const compositeObj = r.sharpe + (r.winRate / 100) * 0.25 + Math.min(0.25, r.totalReturn / 10000) - ddPenalty;
          if (compositeObj > bestScore && r.trades >= 15) {
            bestScore = compositeObj;
            bestSharpe = r.sharpe;
            bestWeights = { ...trialWeights };
            bestReturn = r.totalReturn;
            bestThreshold = thresh;
            bestTp = tp;
          }
        } catch {}
      }
    }
  }

  console.log(`  [opt] Tested ${combos} weight+threshold+tp combos`);
  console.log(`  [opt] Best Sharpe on train: ${bestSharpe.toFixed(3)} (threshold=${bestThreshold}, tp=${bestTp})`);
  console.log(`  [opt] Best return on train: ${bestReturn.toFixed(2)}%`);

  return { bestWeights, bestSharpe, bestReturn, bestThreshold, bestTp };
}

export async function runFullPipeline(symbol: string): Promise<PipelineResult> {
  console.log(`\n  ════════════════════════════════════════════════════`);
  console.log(`  CYPHER ADVANCED PIPELINE: ${symbol}/USDT`);
  console.log(`  24-Strategy Ensemble Mode (85 Full-Lib Modules Connected)`);
  console.log(`  ════════════════════════════════════════════════════\n`);

  const raw = await fetchTenYearsDaily(symbol);
  const allData = candlesToMarketData(raw, symbol);

  if (allData.length < 200) {
    throw new Error(`Only ${allData.length} candles available for ${symbol}. Need at least 200.`);
  }

  const firstDate = allData[0].timestamp;
  const lastDate = allData[allData.length - 1].timestamp;

  console.log(`  [data] Total: ${allData.length} candles from ${fmt(firstDate)} to ${fmt(lastDate)}`);

  const fixedCutoff = new Date("2024-01-01T00:00:00Z").getTime();
  const maxCutoff = lastDate.getTime() - 180 * 86_400_000;
  const cutoff = Math.min(fixedCutoff, maxCutoff);
  const trainData = allData.filter((d) => d.timestamp.getTime() < cutoff);
  const testData = allData.filter((d) => d.timestamp.getTime() >= cutoff);

  console.log(`  [split] Train: ${trainData.length} candles (${fmt(trainData[0].timestamp)} to ${fmt(trainData[trainData.length - 1].timestamp)})`);
  console.log(`  [split] Test:  ${testData.length} candles (${fmt(testData[0]?.timestamp)} to ${fmt(testData[testData.length - 1]?.timestamp)})`);

  if (trainData.length < 100) throw new Error("Not enough training data (need 100+ candles)");
  if (testData.length < 30) throw new Error("Not enough test data (need 30+ candles)");

  const trainOHLCV = toOHLCV(trainData);
  const testOHLCV = toOHLCV(testData);

  console.log(`  [ensemble] Running ${STRATEGY_NAMES.length} strategies: ${STRATEGY_NAMES.join(", ")}`);
  console.log(`  [ensemble] Default threshold: ${ENSEMBLE_THRESHOLD}`);

  const { bestWeights, bestSharpe, bestReturn, bestThreshold, bestTp } = await optimizeWeights(
    trainOHLCV, trainData, symbol, 10_000
  );

  const testAllSignals = precomputeAllStrategySignals(testOHLCV, symbol);
  const testRegimeMults = precomputeRegimeMultipliers(testOHLCV.map(c => c.close));
  const testCombined = combineSignalsWithWeights(testAllSignals, testOHLCV, symbol, bestWeights, bestThreshold, testRegimeMults);
  const testCandleInfo = testOHLCV.map(c => ({ timestamp: c.timestamp, price: c.close, high: c.high, low: c.low }));
  const testBtSignals = generatePositionSignals(testCombined, testCandleInfo, symbol, bestTp, TRAILING_STOP_PCT, STOP_LOSS_PCT);
  const testStrategy: Strategy = {
    name: "Advanced 24-Strategy Ensemble",
    parameters: { weights: bestWeights, threshold: bestThreshold, tp: bestTp },
    generateSignals: () => testBtSignals,
  };
  const oos = await runBacktest(testStrategy, testData, 10_000);

  console.log(`  [test] Trades: ${oos.trades}`);
  console.log(`  [test] Total return: ${oos.totalReturn.toFixed(2)}%`);
  console.log(`  [test] Final capital: $${oos.result.finalCapital.toFixed(2)}`);
  console.log(`  [test] Sharpe ratio: ${oos.sharpe.toFixed(3)}`);
  console.log(`  [test] Max drawdown: ${oos.maxDrawdown.toFixed(1)}%`);
  console.log(`  [test] Win rate: ${oos.winRate.toFixed(1)}%`);

  const result: PipelineResult = {
    symbol: symbol.toUpperCase(),
    dataRange: {
      start: fmt(firstDate),
      end: fmt(lastDate),
      totalCandles: allData.length,
    },
    trainPeriod: {
      start: fmt(trainData[0].timestamp),
      end: fmt(trainData[trainData.length - 1].timestamp),
      candles: trainData.length,
    },
    testPeriod: {
      start: fmt(testData[0]?.timestamp),
      end: fmt(testData[testData.length - 1]?.timestamp),
      candles: testData.length,
    },
    training: {
      bestWeights,
      bestSharpe,
      bestReturnPercent: bestReturn,
      ensembleSize: STRATEGY_NAMES.length,
      strategyNames: [...STRATEGY_NAMES],
    },
    outOfSample: {
      totalReturnPercent: oos.totalReturn,
      finalCapital: oos.result.finalCapital,
      sharpe: oos.sharpe,
      maxDrawdownPercent: oos.maxDrawdown,
      winRate: oos.winRate,
      totalTrades: oos.trades,
      equityCurve: oos.result.equityCurve.filter((_: any, i: number) => i % 7 === 0).map((p: any) => ({
        date: fmt(p.timestamp),
        equity: Math.round(p.equity * 100) / 100,
        drawdown: Math.round(p.drawdownPercent * 10) / 10,
      })),
    },
    note: `24-strategy ensemble (all 85 api/lib modules connected) on real Binance daily OHLCV. Training period optimized ensemble weights. Test period (${fmt(testData[0]?.timestamp)} to ${fmt(testData[testData.length - 1]?.timestamp)}) was NEVER seen during optimization. Honest out-of-sample performance — not a guarantee of future results.`,
  };

  console.log(`\n  ════════════════════════════════════════════════════`);
  console.log(`  OUT-OF-SAMPLE RESULTS (unseen data)`);
  console.log(`  Strategy: 24-Strategy Ensemble (threshold=${bestThreshold}, tp=${bestTp})`);
  console.log(`  Return: ${oos.totalReturn.toFixed(2)}%`);
  console.log(`  Final: $${oos.result.finalCapital.toFixed(2)} (from $10,000)`);
  console.log(`  Sharpe: ${oos.sharpe.toFixed(3)}`);
  console.log(`  MaxDD: ${oos.maxDrawdown.toFixed(1)}%`);
  console.log(`  WinRate: ${oos.winRate.toFixed(1)}%`);
  console.log(`  Trades: ${oos.trades}`);
  console.log(`  ════════════════════════════════════════════════════\n`);

  return result;
}

function fmt(d: Date | undefined): string {
  if (!d) return "N/A";
  return d.toISOString().slice(0, 10);
}

export async function runMultiCurrencyPipeline(symbols: string[]): Promise<PortfolioResult> {
  console.log(`\n  ════════════════════════════════════════════════════`);
  console.log(`  PORTFOLIO PIPELINE: ${symbols.length} symbols`);
  console.log(`  ════════════════════════════════════════════════════\n`);

  const perSymbol: PipelineResult[] = [];
  for (const sym of symbols) {
    try {
      const result = await runFullPipeline(sym);
      perSymbol.push(result);
    } catch (e: any) {
      console.error(`  [portfolio] Failed for ${sym}: ${e.message}`);
    }
  }

  if (perSymbol.length === 0) {
    throw new Error("All symbols failed");
  }

  const totalTrades = perSymbol.reduce((s, r) => s + r.outOfSample.totalTrades, 0);
  const avgSharpe = perSymbol.reduce((s, r) => s + r.outOfSample.sharpe, 0) / perSymbol.length;
  const avgReturn = perSymbol.reduce((s, r) => s + r.outOfSample.totalReturnPercent, 0) / perSymbol.length;
  const avgWinRate = perSymbol.reduce((s, r) => s + r.outOfSample.winRate, 0) / perSymbol.length;
  const worstDrawdown = Math.max(...perSymbol.map(r => r.outOfSample.maxDrawdownPercent));

  const dateReturns = new Map<string, number[]>();
  for (const sym of perSymbol) {
    const curve = sym.outOfSample.equityCurve;
    if (curve.length < 2) continue;
    for (let i = 1; i < curve.length; i++) {
      const date = curve[i].date;
      const prev = curve[i - 1].equity;
      const curr = curve[i].equity;
      if (prev > 0) {
        const ret = (curr - prev) / prev;
        if (!dateReturns.has(date)) dateReturns.set(date, []);
        dateReturns.get(date)!.push(ret);
      }
    }
  }

  const portfolioDailyReturns: number[] = [];
  const sortedDates = Array.from(dateReturns.keys()).sort();
  for (const date of sortedDates) {
    const returns = dateReturns.get(date)!;
    const avgRet = returns.reduce((s, r) => s + r, 0) / returns.length;
    portfolioDailyReturns.push(avgRet);
  }

  let portfolioSharpe = avgSharpe;
  if (portfolioDailyReturns.length > 30) {
    const avgDaily = portfolioDailyReturns.reduce((s, r) => s + r, 0) / portfolioDailyReturns.length;
    const variance = portfolioDailyReturns.reduce((s, r) => s + (r - avgDaily) ** 2, 0) / portfolioDailyReturns.length;
    const dailyVol = Math.sqrt(variance);
    const annualizedReturn = avgDaily * 365;
    const annualizedVol = dailyVol * Math.sqrt(365);
    portfolioSharpe = annualizedVol > 0 ? annualizedReturn / annualizedVol : avgSharpe;
  }

  console.log(`\n  ════════════════════════════════════════════════════`);
  console.log(`  PORTFOLIO RESULTS (${perSymbol.length} symbols)`);
  console.log(`  Portfolio Sharpe: ${portfolioSharpe.toFixed(3)} (diversified)`);
  console.log(`  Avg Sharpe: ${avgSharpe.toFixed(3)} (per-symbol)`);
  console.log(`  Avg Return: ${avgReturn.toFixed(2)}%`);
  console.log(`  Total Trades: ${totalTrades}`);
  console.log(`  Avg WinRate: ${avgWinRate.toFixed(1)}%`);
  console.log(`  Worst MaxDD: ${worstDrawdown.toFixed(1)}%`);
  console.log(`  ════════════════════════════════════════════════════\n`);

  return {
    symbols: perSymbol.map(r => r.symbol),
    perSymbol,
    portfolio: {
      sharpe: portfolioSharpe,
      totalReturnPercent: avgReturn,
      winRate: avgWinRate,
      totalTrades,
      maxDrawdownPercent: worstDrawdown,
    },
  };
}
