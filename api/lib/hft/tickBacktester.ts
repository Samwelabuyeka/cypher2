/**
 * Tick-Level Backtester
 *
 * Replays real exchange trade prints (Binance aggTrades) through the exact same
 * HftExecutionEngine that runs live. There is no separate "backtest model" — the
 * engine is the model, which is what makes the reported numbers comparable to
 * live behaviour instead of a frictionless parallel universe.
 *
 * Parsing is streaming: a 1.7M-trade day is consumed line-by-line from a pipe and
 * never fully materialised, so multi-day replays stay inside a few hundred MB.
 */

import { createReadStream, existsSync, readFileSync, writeFileSync, mkdirSync, statSync } from "node:fs";
import { spawn } from "node:child_process";
import { join, dirname } from "node:path";
import { createInterface } from "node:readline";
import {
  HftExecutionEngine,
  type HftConfig,
  type HftStats,
  type HftTradeResult,
} from "./hftExecutionEngine";
import {
  nowNs,
  nsToMs,
  LatencyHistogram,
  SpscRingBuffer,
  type BenchmarkResult,
  benchmark,
} from "./lowLatencyCore";
import { MicrostructureAlphaEngine } from "../analytics/microstructureAlpha";

export interface TradePrint {
  tsMs: number;
  price: number;
  qty: number;
  /** true when the BUYER was the maker, i.e. the SELLER aggressed. */
  isBuyerMaker: boolean;
}

export interface TickBacktestOptions {
  /** Local path to a Binance aggTrades .zip (or a plain .csv). */
  file: string;
  config?: Partial<HftConfig>;
  /** Stop after this many trades (0 = all). */
  maxTrades?: number;
  /** Skip the first N trades (warm-up from a previous session). */
  skipTrades?: number;
}

export interface TickBacktestResult {
  file: string;
  tradesInFile: number;
  ticksReplayed: number;
  firstTsMs: number;
  lastTsMs: number;
  wallClockMs: number;
  ticksPerSecond: number;
  stats: HftStats;
  /** Per-trade net PnL in bps, for downstream Sharpe/Monte-Carlo work. */
  tradePnlBps: number[];
  exitReasons: Record<string, number>;
}

/**
 * Stream trade prints from a Binance aggTrades zip/csv.
 * Calls `onTrade` for each row; resolves with the row count.
 */
export async function streamAggTrades(
  file: string,
  onTrade: (t: TradePrint) => void,
  opts: { maxTrades?: number; skipTrades?: number } = {}
): Promise<{ count: number; firstTsMs: number; lastTsMs: number }> {
  const maxTrades = opts.maxTrades ?? 0;
  const skipTrades = opts.skipTrades ?? 0;

  let stream: NodeJS.ReadableStream;
  if (file.endsWith(".zip")) {
    const child = spawn("unzip", ["-p", file], { stdio: ["ignore", "pipe", "ignore"] });
    stream = child.stdout;
  } else {
    stream = createReadStream(file);
  }

  const rl = createInterface({ input: stream as any, crlfDelay: Infinity });

  let count = 0;
  let seen = 0;
  let firstTsMs = 0;
  let lastTsMs = 0;

  for await (const line of rl) {
    if (!line || line.charCodeAt(0) === 35 /* '#' */) continue; // header/comment
    const parts = line.split(",");
    if (parts.length < 7) continue;

    const price = Number(parts[1]);
    const qty = Number(parts[2]);
    const tsUs = Number(parts[5]);
    // is_buyer_maker is the 7th column ("True"/"False")
    const isBuyerMaker = parts[6] === "True" || parts[6] === "true" || parts[6] === "1";

    if (!(price > 0) || !(qty > 0) || !(tsUs > 0)) continue;

    seen++;
    if (seen <= skipTrades) continue;

    const tsMs = Math.floor(tsUs / 1000);
    if (count === 0) firstTsMs = tsMs;
    lastTsMs = tsMs;
    count++;

    onTrade({ tsMs, price, qty, isBuyerMaker });
    if (maxTrades > 0 && count >= maxTrades) break;
  }

  return { count, firstTsMs, lastTsMs };
}

/** Replay a tick file through the execution engine and collect statistics. */
export async function runTickBacktest(opts: TickBacktestOptions): Promise<TickBacktestResult> {
  const engine = new HftExecutionEngine(opts.config);
  const wallStart = nowNs();

  const { count, firstTsMs, lastTsMs } = await streamAggTrades(
    opts.file,
    (t) => {
      engine.onTick(t.price, t.qty, t.isBuyerMaker, t.tsMs);
    },
    { maxTrades: opts.maxTrades, skipTrades: opts.skipTrades }
  );

  engine.flatten(lastTsMs || Date.now());
  const wallMs = nsToMs(nowNs() - wallStart);

  const trades = engine.tradeList;
  const exitReasons: Record<string, number> = {};
  for (const t of trades) exitReasons[t.exitReason] = (exitReasons[t.exitReason] ?? 0) + 1;

  return {
    file: opts.file,
    tradesInFile: count,
    ticksReplayed: engine.stats().ticksProcessed,
    firstTsMs,
    lastTsMs,
    wallClockMs: Math.round(wallMs),
    ticksPerSecond: wallMs > 0 ? Math.round(count / (wallMs / 1000)) : 0,
    stats: engine.stats(),
    tradePnlBps: trades.map((t: HftTradeResult) => t.netPnlBps),
    exitReasons,
  };
}

// ── Data acquisition ────────────────────────────────────────────────────────

export const BINANCE_VISION_AGGTRADES =
  "https://data.binance.vision/data/spot/daily/aggTrades";

export function aggTradesUrl(symbol: string, dateIso: string): string {
  const s = symbol.toUpperCase();
  return `${BINANCE_VISION_AGGTRADES}/${s}/${s}-aggTrades-${dateIso}.zip`;
}

/** Download an aggTrades day if not already cached. Returns the local path. */
export async function fetchAggTradesDay(
  symbol: string,
  dateIso: string,
  cacheDir: string
): Promise<string | null> {
  mkdirSync(cacheDir, { recursive: true });
  const out = join(cacheDir, `${symbol.toUpperCase()}-aggTrades-${dateIso}.zip`);
  if (existsSync(out) && statSync(out).size > 1_000_000) return out;

  const url = aggTradesUrl(symbol, dateIso);
  try {
    const resp = await fetch(url);
    if (!resp.ok) return null;
    const buf = Buffer.from(await resp.arrayBuffer());
    if (buf.length < 1000) return null;
    writeFileSync(out, buf);
    return out;
  } catch {
    return null;
  }
}

/** Most recent N calendar days that reliably have published archives. */
export function recentDates(days: number, from = new Date()): string[] {
  const out: string[] = [];
  for (let i = 1; i <= days; i++) {
    const d = new Date(from.getTime() - i * 86_400_000);
    out.push(d.toISOString().slice(0, 10));
  }
  return out.reverse();
}

// ── Micro-benchmarks ───────────────────────────────────────────────────────

export interface HftBenchmarkReport {
  clock: BenchmarkResult;
  ringBuffer: BenchmarkResult;
  alphaEngine: BenchmarkResult;
  executionEngine: BenchmarkResult;
  histogram: BenchmarkResult;
  summary: {
    io_ops_per_second: number;
    alpha_ticks_per_second: number;
    engine_ticks_per_second: number;
    p99_alpha_us: number;
    p99_engine_us: number;
  };
}

/**
 * Measure the real, un-modelled throughput of the hot path on this machine.
 * These are the numbers that decide whether the system can keep up with a feed —
 * not marketing copy.
 */
export function benchmarkHotPath(iterations = 200_000): HftBenchmarkReport {
  const ring = new SpscRingBuffer(1 << 16);
  let sink = 0;
  const clock = benchmark("hrtime.bigint()", iterations * 4, () => {
    sink += Number(nowNs() & 0xffffn);
  });

  const ringBuffer = benchmark("SpscRingBuffer push+pop", iterations, (i) => {
    ring.push(i);
    sink += ring.pop() ?? 0;
  });

  const alpha = new MicrostructureAlphaEngine();
  let p = 60_000;
  const alphaEngine = benchmark("MicrostructureAlphaEngine.onTrade", iterations, (i) => {
    p += ((i & 0xff) - 128) * 0.01;
    alpha.onTrade(p, 0.01 + (i % 7) * 0.001, (i & 1) === 0, 1_700_000_000_000 + i);
  });

  const engine = new HftExecutionEngine({ mode: "adaptive", initialEquity: 10_000 });
  let q = 60_000;
  const executionEngine = benchmark("HftExecutionEngine.onTick", iterations, (i) => {
    q += ((i % 11) - 5) * 0.02;
    engine.onTick(q, 0.02, (i & 3) === 0, 1_700_000_000_000 + i);
  });

  const hist = new LatencyHistogram();
  const histogram = benchmark("LatencyHistogram.record", iterations, (i) => {
    hist.record(1 + (i % 500));
  });

  // Keep the optimiser honest.
  if (sink === Number.MIN_SAFE_INTEGER) console.log(sink);

  return {
    clock,
    ringBuffer,
    alphaEngine,
    executionEngine,
    histogram,
    summary: {
      io_ops_per_second: clock.ops_per_second,
      alpha_ticks_per_second: alphaEngine.ops_per_second,
      engine_ticks_per_second: executionEngine.ops_per_second,
      p99_alpha_us: alphaEngine.histogram.p99_us,
      p99_engine_us: executionEngine.histogram.p99_us,
    },
  };
}

/** Load a previously written result file (helper for the server). */
export function loadHftResult(path: string): any | null {
  try {
    if (!existsSync(path)) return null;
    return JSON.parse(readFileSync(path, "utf-8"));
  } catch {
    return null;
  }
}
