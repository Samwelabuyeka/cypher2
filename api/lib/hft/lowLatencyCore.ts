/**
 * Low-Latency Core Primitives for High-Frequency Trading
 *
 * Microsecond-resolution monotonic clock, lock-free ring buffers,
 * HdrHistogram-style latency tracking, and a spin/yield hybrid scheduler.
 *
 * Everything here is allocation-free on the hot path so the decision loop
 * spends its time on arithmetic, not on the garbage collector.
 */

// ── Clock ───────────────────────────────────────────────────────────────────

/** Monotonic nanosecond clock (process.hrtime.bigint — no syscall on Linux). */
export const nowNs = (): bigint => process.hrtime.bigint();

/** Nanoseconds -> microseconds (float). */
export const nsToUs = (ns: bigint | number): number =>
  (typeof ns === "bigint" ? Number(ns) : ns) / 1_000;

/** Nanoseconds -> milliseconds (float). */
export const nsToMs = (ns: bigint | number): number =>
  (typeof ns === "bigint" ? Number(ns) : ns) / 1_000_000;

/** Wall-clock epoch milliseconds, cached per millisecond to avoid Date allocation. */
let _cachedMs = 0;
let _cachedEpoch = 0;
export function epochMs(): number {
  const ms = Number(process.hrtime.bigint() / 1_000_000n);
  if (ms !== _cachedMs) {
    _cachedMs = ms;
    _cachedEpoch = Date.now();
  }
  return _cachedEpoch;
}

// ── Ring Buffer (single-producer / single-consumer) ─────────────────────────

/**
 * Power-of-two SPSC ring buffer using typed arrays.
 * `push` never allocates; `pop` returns false when empty.
 */
export class SpscRingBuffer {
  private readonly buf: Float64Array;
  private readonly mask: number;
  private head = 0; // write index
  private tail = 0; // read index

  /** @param capacity power-of-two capacity (rounded up if not) */
  constructor(capacity = 1 << 16) {
    let cap = 1;
    while (cap < capacity) cap <<= 1;
    this.buf = new Float64Array(cap);
    this.mask = cap - 1;
  }

  get capacity(): number {
    return this.buf.length;
  }

  get size(): number {
    return this.head - this.tail;
  }

  get free(): number {
    return this.buf.length - this.size;
  }

  push(value: number): boolean {
    if (this.size >= this.buf.length) return false;
    this.buf[this.head & this.mask] = value;
    this.head++;
    return true;
  }

  pop(): number | null {
    if (this.head === this.tail) return null;
    const v = this.buf[this.tail & this.mask];
    this.tail++;
    return v;
  }

  clear(): void {
    this.head = 0;
    this.tail = 0;
  }
}

/**
 * Fixed-capacity object ring buffer (for tick structs) — reuses slots in place.
 */
export class ObjectRing<T> {
  private readonly slots: T[];
  private readonly mask: number;
  private head = 0;
  private tail = 0;

  constructor(capacity = 1 << 14, factory?: () => T) {
    let cap = 1;
    while (cap < capacity) cap <<= 1;
    this.slots = new Array(cap);
    if (factory) for (let i = 0; i < cap; i++) this.slots[i] = factory();
    this.mask = cap - 1;
  }

  get size(): number {
    return this.head - this.tail;
  }

  slot(index: number): T {
    return this.slots[(this.tail + index) & this.mask];
  }

  commit(): void {
    this.head++;
  }

  advance(): void {
    this.tail++;
  }
}

// ── Latency Histogram ───────────────────────────────────────────────────────

/**
 * Logarithmic-bucket latency histogram (HdrHistogram style).
 * ~1% relative error, constant memory, O(1) record.
 */
export class LatencyHistogram {
  private readonly counts: Float64Array;
  private readonly lowestUs: number;
  private readonly logBase: number;
  private totalCount = 0;

  constructor(private readonly maxUs = 10_000_000, buckets = 2048) {
    this.counts = new Float64Array(buckets);
    this.lowestUs = 1;
    this.logBase = Math.pow(maxUs / this.lowestUs, 1 / (buckets - 1));
  }

  record(us: number): void {
    if (!(us > 0)) us = 1e-6;
    let idx = Math.round(Math.log(us / this.lowestUs) / Math.log(this.logBase));
    if (idx < 0) idx = 0;
    if (idx >= this.counts.length) idx = this.counts.length - 1;
    this.counts[idx]++;
    this.totalCount++;
  }

  reset(): void {
    this.counts.fill(0);
    this.totalCount = 0;
  }

  /** Value (µs) below which `p` (0..100) of samples fall. */
  percentile(p: number): number {
    if (this.totalCount === 0) return 0;
    const target = (p / 100) * this.totalCount;
    let acc = 0;
    for (let i = 0; i < this.counts.length; i++) {
      acc += this.counts[i];
      if (acc >= target) {
        return this.lowestUs * Math.pow(this.logBase, i);
      }
    }
    return this.lowestUs * Math.pow(this.logBase, this.counts.length - 1);
  }

  get count(): number {
    return this.totalCount;
  }

  snapshot() {
    const mean = this.mean();
    return {
      count: this.totalCount,
      p50_us: round3(this.percentile(50)),
      p90_us: round3(this.percentile(90)),
      p99_us: round3(this.percentile(99)),
      p999_us: round3(this.percentile(99.9)),
      p9999_us: round3(this.percentile(99.99)),
      max_us: round3(this.percentile(99.999)),
      mean_us: round3(mean),
    };
  }

  mean(): number {
    if (this.totalCount === 0) return 0;
    let sum = 0;
    for (let i = 0; i < this.counts.length; i++) {
      if (this.counts[i] === 0) continue;
      sum += this.counts[i] * (this.lowestUs * Math.pow(this.logBase, i));
    }
    return sum / this.totalCount;
  }
}

function round3(x: number): number {
  return Math.round(x * 1000) / 1000;
}

// ── Rate Meter ──────────────────────────────────────────────────────────────

/** Sliding-window events-per-second meter, O(1) per tick. */
export class RateMeter {
  private readonly buckets: Float64Array;
  private readonly bucketMs: number;
  private lastBucket = -1;

  constructor(private readonly windowMs = 1000, buckets = 20) {
    this.buckets = new Float64Array(buckets);
    this.bucketMs = windowMs / buckets;
  }

  tick(n = 1): void {
    const b = Math.floor(epochMs() / this.bucketMs);
    if (this.lastBucket < 0) this.lastBucket = b;
    while (this.lastBucket < b) {
      this.lastBucket++;
      this.buckets[this.lastBucket % this.buckets.length] = 0;
    }
    this.buckets[b % this.buckets.length] += n;
  }

  /** Events per second over the sliding window. */
  perSecond(): number {
    let sum = 0;
    for (let i = 0; i < this.buckets.length; i++) sum += this.buckets[i];
    return sum / (this.windowMs / 1000);
  }
}

// ── Scheduler ───────────────────────────────────────────────────────────────

/**
 * Hybrid busy-spin: burns CPU for `spinUs` then yields to the OS.
 * On a dedicated core this removes ~50–200µs of scheduler wake-up jitter.
 */
export async function adaptiveWait(untilNs: bigint, spinUs = 200): Promise<void> {
  const spinNs = BigInt(Math.max(0, Math.floor(spinUs * 1000)));
  const spinUntil = untilNs - spinNs;
  while (nowNs() < spinUntil) {
    // tight loop — intentional
  }
  while (nowNs() < untilNs) {
    await new Promise((r) => setImmediate(r));
  }
}

/** Busy-wait helper for sub-microsecond timing inside a synchronous hot loop. */
export function spinFor(us: number): void {
  const until = nowNs() + BigInt(Math.floor(us * 1000));
  while (nowNs() < until) {
    /* spin */
  }
}

// ── Benchmarks ──────────────────────────────────────────────────────────────

export interface BenchmarkResult {
  operation: string;
  iterations: number;
  total_us: number;
  mean_us: number;
  ops_per_second: number;
  histogram: ReturnType<LatencyHistogram["snapshot"]>;
}

/** Measure a synchronous operation with nanosecond precision. */
export function benchmark(operation: string, iterations: number, fn: (i: number) => void): BenchmarkResult {
  const hist = new LatencyHistogram();
  const t0 = nowNs();
  for (let i = 0; i < iterations; i++) {
    const s = nowNs();
    fn(i);
    hist.record(nsToUs(nowNs() - s));
  }
  const totalUs = nsToUs(nowNs() - t0);
  return {
    operation,
    iterations,
    total_us: round3(totalUs),
    mean_us: round3(totalUs / iterations),
    ops_per_second: Math.round(iterations / (totalUs / 1e6)),
    histogram: hist.snapshot(),
  };
}

/** Measure an async operation (the await cost is included). */
export async function benchmarkAsync(
  operation: string,
  iterations: number,
  fn: (i: number) => Promise<void>
): Promise<BenchmarkResult> {
  const hist = new LatencyHistogram();
  const t0 = nowNs();
  for (let i = 0; i < iterations; i++) {
    const s = nowNs();
    await fn(i);
    hist.record(nsToUs(nowNs() - s));
  }
  const totalUs = nsToUs(nowNs() - t0);
  return {
    operation,
    iterations,
    total_us: round3(totalUs),
    mean_us: round3(totalUs / iterations),
    ops_per_second: Math.round(iterations / (totalUs / 1e6)),
    histogram: hist.snapshot(),
  };
}
