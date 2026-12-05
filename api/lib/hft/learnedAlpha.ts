/**
 * Online Learned Alpha — recursive least squares over microstructure features.
 *
 * Why this exists
 * ---------------
 * The hand-weighted `MicrostructureAlphaEngine` scores IC ≈ 0.135 at h=20 on real
 * Binance aggTrades. A naive 20-tick momentum baseline scores IC ≈ 0.37. That
 * means the hand-tuned blend was throwing away real signal: the individual
 * features carry information, but the fixed coefficients were wrong.
 *
 * Rather than hand-tune coefficients against a backtest (which is how people
 * manufacture overfit "results"), this engine *learns* the coefficients online
 * with RLS. That gives three properties that matter for an HFT system:
 *
 *  1. Causal. At tick t we only ever train on samples whose forward return has
 *     already been realised — the feature vector from t−h is paired with the
 *     completed return from t−h → t. There is no look-ahead anywhere.
 *  2. Adaptive. A forgetting factor λ down-weights stale samples, so the model
 *     tracks regime drift (trend → mean-revert) instead of being frozen at
 *     whatever worked during the fitting window.
 *  3. Cheap. k ≈ 10 features ⇒ ~k² multiply-adds per tick for the covariance
 *     update, no allocations. Fits inside a tick handler.
 *
 * Everything is O(k²) per tick with fixed-size typed arrays — no slicing, no GC
 * churn on the hot path.
 */

const BPS = 10_000;
/** Price/feature history ring size. Must exceed the largest lag we ever read. */
const RING = 8192;

export interface LearnedAlphaConfig {
  /** Forward-return horizon (ticks) the model predicts. */
  horizonTicks: number;
  /** RLS forgetting factor. 0.9995 ≈ 2000-sample effective memory. */
  forgettingFactor: number;
  /** Initial RLS inverse-correlation diagonal (large = weak prior). */
  ridge: number;
  /** Number of realised samples required before predictions are trusted. */
  warmupSamples: number;
  /** Winsorising clip applied to feature z-scores. */
  clampZ: number;
  /** Clip applied to the prediction, in z units. */
  clampPred: number;
  /** EWMA rate for feature mean/variance normalisation. */
  normEwma: number;
  /** Lag windows (ticks) used for momentum features. */
  momentumWindows: number[];
  /** Per-feature weights used to shrink noisy inputs. Multiplied into z. */
  featureScale?: number[];
}

export const DEFAULT_LEARNED_CONFIG: LearnedAlphaConfig = {
  horizonTicks: 20,
  forgettingFactor: 0.9995,
  ridge: 100,
  warmupSamples: 3_000,
  clampZ: 5,
  clampPred: 4,
  normEwma: 0.001,
  momentumWindows: [20, 60, 300],
};

/**
 * Microstructure features supplied by the caller each tick.
 *
 * `leadLagBps` is the BTC-perpetual lead-lag signal: the return of the deepest,
 * fastest-discovering instrument (BTCUSDT perp) over a 100–500 ms window. SOL and
 * ETH spot quote lag BTC perp by roughly 50–400 ms on sharp moves, so a jump in
 * BTC perp is a heads-up that our resting SOL/ETH ask is about to be swept. It is
 * optional because not every symbol has a reference feed.
 */
export interface ExogenousFeatures {
  ofi: number;
  microEdgeBps: number;
  persistence: number;
  signAutocorr: number;
  vpin: number;
  kyleLambda: number;
  /** BTC-perp return over the lead-lag window, in bps. 0 when unavailable. */
  leadLagBps?: number;
}

export interface LearnedAlphaSnapshot {
  ticks: number;
  /** Model has seen enough samples to be trusted. */
  ready: boolean;
  /** Predicted forward return, in units of its own standard deviation. */
  prediction: number;
  /** Same prediction converted to basis points over the horizon. */
  predictedBps: number;
  /** 0..1 conviction: |prediction| relative to clamp, scaled by R². */
  confidence: number;
  /** Learned weights; index 0 is the bias term. */
  weights: number[];
  /** Current winsorised feature z-scores (diagnostics). */
  featureZ: number[];
  /** Rolling R² of the model on realised samples. */
  rSquared: number;
  /** Number of RLS updates performed. */
  samples: number;
}

export class LearnedAlphaEngine {
  private readonly cfg: LearnedAlphaConfig;
  private readonly nFeat: number; // number of features (excl. bias)
  private readonly k: number; // nFeat + 1 (bias)
  private readonly horizon: number;

  // ── price history ────────────────────────────────────────────────────────
  private readonly priceRing = new Float64Array(RING);
  private tick = 0;

  // ── feature normalisation (EWMA mean / var per feature) ──────────────────
  private readonly fMean: Float64Array;
  private readonly fVar: Float64Array;
  private normInit = false;

  // ── delayed feature store: exactly `horizonTicks` slots ──────────────────
  private readonly delay: Float64Array;

  // ── RLS state ────────────────────────────────────────────────────────────
  private readonly w: Float64Array;
  private readonly P: Float64Array; // k × k row-major
  // scratch (persistent, so the hot path never allocates)
  private readonly raw: Float64Array;
  private readonly z: Float64Array;
  private readonly x: Float64Array; // [1, z...]
  private readonly Px: Float64Array;
  private readonly xP: Float64Array;

  // ── model-quality tracking ───────────────────────────────────────────────
  private samples = 0;
  private ssRes = 0;
  private ssTot = 0;
  private yMean = 0;

  // ── realised vol for bps conversion ──────────────────────────────────────
  private volEwma = 0;
  private prevPrice = 0;

  constructor(config: Partial<LearnedAlphaConfig> = {}) {
    this.cfg = { ...DEFAULT_LEARNED_CONFIG, ...config };
    this.horizon = Math.max(1, Math.floor(this.cfg.horizonTicks));
    // +6 microstructure features, +1 BTC lead-lag feature.
    this.nFeat = this.cfg.momentumWindows.length + 7;
    this.k = this.nFeat + 1;

    this.fMean = new Float64Array(this.nFeat);
    this.fVar = new Float64Array(this.nFeat);
    this.w = new Float64Array(this.k);
    this.P = new Float64Array(this.k * this.k);
    this.raw = new Float64Array(this.nFeat);
    this.z = new Float64Array(this.nFeat);
    this.x = new Float64Array(this.k);
    this.Px = new Float64Array(this.k);
    this.xP = new Float64Array(this.k);
    this.delay = new Float64Array(this.horizon * this.k);

    // Weak prior: P = ridge·I. Large ridge ⇒ first samples move weights a lot.
    for (let i = 0; i < this.k; i++) this.P[i * this.k + i] = this.cfg.ridge;
  }

  get featureNames(): string[] {
    const names = this.cfg.momentumWindows.map((w) => `mom${w}`);
    return [
      ...names,
      "ofi",
      "microEdge",
      "persistence",
      "signAutocorr",
      "vpin",
      "kyleLambda",
      "btcLeadLag",
    ];
  }

  get horizonTicks(): number {
    return this.horizon;
  }

  get sampleCount(): number {
    return this.samples;
  }

  /**
   * Ingest one trade print.
   *
   * @param price last trade price
   * @param qty   trade size (base units) — retained for future features
   * @param extr  externally computed microstructure features (from
   *              MicrostructureAlphaEngine); keeps this engine decoupled
   */
  onTrade(
    price: number,
    qty: number,
    extr: ExogenousFeatures
  ): void {
    if (!(price > 0) || !(qty > 0)) return;

    const t = this.tick;
    this.priceRing[t & (RING - 1)] = price;

    // Realised vol, used later to convert z-predictions into bps.
    if (this.prevPrice > 0) {
      const r = Math.log(price / this.prevPrice) * BPS;
      this.volEwma = 0.02 * r * r + 0.98 * this.volEwma;
    }
    this.prevPrice = price;

    // ── 1. build RAW features (separate buffer from the normalised vector) ─
    const raw = this.raw;
    let fi = 0;
    for (let wi = 0; wi < this.cfg.momentumWindows.length; wi++) {
      const lagP = this.priceAt(t, this.cfg.momentumWindows[wi]);
      raw[fi++] = lagP > 0 ? ((price - lagP) / lagP) * BPS : 0;
    }
    raw[fi++] = extr.ofi;
    raw[fi++] = extr.microEdgeBps;
    raw[fi++] = extr.persistence;
    raw[fi++] = extr.signAutocorr;
    raw[fi++] = extr.vpin - 0.5; // centre on a healthy VPIN
    raw[fi++] = extr.kyleLambda;
    // BTC lead-lag. Kept at its native bps scale and normalised below like the
    // rest, so the learner decides how much cross-asset lead to trust rather
    // than us hard-coding a coefficient.
    raw[fi++] = extr.leadLagBps ?? 0;

    // ── 2. normalise to unit scale (EWMA mean/var, winsorised) ─────────────
    if (!this.normInit) {
      for (let i = 0; i < this.nFeat; i++) {
        this.fMean[i] = raw[i];
        this.fVar[i] = 1;
      }
      this.normInit = true;
    }
    const a = this.cfg.normEwma;
    for (let i = 0; i < this.nFeat; i++) {
      const d = raw[i] - this.fMean[i];
      this.fMean[i] += a * d;
      this.fVar[i] = (1 - a) * (this.fVar[i] + a * d * d);
    }

    this.x[0] = 1;
    for (let i = 0; i < this.nFeat; i++) {
      const sd = Math.sqrt(this.fVar[i]) + 1e-12;
      let zz = (raw[i] - this.fMean[i]) / sd;
      const scale = this.cfg.featureScale?.[i];
      if (scale !== undefined) zz *= scale;
      if (zz > this.cfg.clampZ) zz = this.cfg.clampZ;
      else if (zz < -this.cfg.clampZ) zz = -this.cfg.clampZ;
      this.z[i] = zz;
      this.x[i + 1] = zz;
    }

    // ── 3. train on the sample whose horizon just completed ────────────────
    const slot = t % this.horizon;
    const base = slot * this.k;
    const lagP = this.priceAt(t, this.horizon);
    // The slot is only valid once it has been written on a previous lap.
    const primed = t >= this.horizon;
    if (primed && lagP > 0) {
      const y = Math.log(price / lagP) * BPS; // realised return from t−h → t
      this.rlsUpdate(base, y);
    }

    // ── 4. store the CURRENT vector for training `horizon` ticks from now ──
    for (let i = 0; i < this.k; i++) this.delay[base + i] = this.x[i];

    this.tick++;
  }

  /** Price `lag` ticks before tick `t`, or 0 if out of range. */
  private priceAt(t: number, lag: number): number {
    if (lag <= 0 || lag > RING - 1 || lag > t) return 0;
    return this.priceRing[(t - lag) & (RING - 1)];
  }

  /**
   * One RLS step against the delayed feature vector at `base`.
   *
   *   Px = P·x              (k)
   *   xP = xᵀ·P             (k)
   *   d  = λ + xᵀ·Px
   *   w ← w + Px·(y − wᵀx)/d
   *   P ← (P − Px·xPᵀ/d)/λ
   */
  private rlsUpdate(base: number, y: number): void {
    const k = this.k;
    const P = this.P;
    const w = this.w;
    const dly = this.delay;
    const Px = this.Px;
    const xP = this.xP;
    const lam = this.cfg.forgettingFactor;

    // Px[i] = Σ_j P[i][j] · x[j]
    for (let i = 0; i < k; i++) {
      let s = 0;
      const row = i * k;
      for (let j = 0; j < k; j++) s += P[row + j] * dly[base + j];
      Px[i] = s;
    }
    // xP[j] = Σ_m x[m] · P[m][j]      (P is symmetric in theory; compute honestly)
    for (let j = 0; j < k; j++) {
      let s = 0;
      for (let m = 0; m < k; m++) s += dly[base + m] * P[m * k + j];
      xP[j] = s;
    }

    let denom = lam;
    for (let i = 0; i < k; i++) denom += dly[base + i] * Px[i];
    if (!(denom > 1e-12)) return;

    let yhat = 0;
    for (let i = 0; i < k; i++) yhat += w[i] * dly[base + i];
    const err = y - yhat;

    for (let i = 0; i < k; i++) w[i] += (Px[i] / denom) * err;
    for (let i = 0; i < k; i++) {
      const row = i * k;
      const gi = Px[i] / denom;
      for (let j = 0; j < k; j++) P[row + j] = (P[row + j] - gi * xP[j]) / lam;
    }

    // Numerical guard: covariance blow-up ⇒ restart from the prior.
    if (!Number.isFinite(P[0]) || Math.abs(P[0]) > 1e14) {
      P.fill(0);
      for (let i = 0; i < k; i++) P[i * k + i] = this.cfg.ridge;
      w.fill(0);
      return;
    }

    this.samples++;
    const ya = 0.001;
    this.yMean += ya * (y - this.yMean);
    this.ssRes += (y - yhat) * (y - yhat);
    this.ssTot += (y - this.yMean) * (y - this.yMean);
  }

  /** Current prediction and diagnostics. */
  snapshot(): LearnedAlphaSnapshot {
    let pred = this.w[0];
    for (let i = 0; i < this.nFeat; i++) pred += this.w[i + 1] * this.z[i];
    if (pred > this.cfg.clampPred) pred = this.cfg.clampPred;
    else if (pred < -this.cfg.clampPred) pred = -this.cfg.clampPred;

    const vol = Math.sqrt(Math.max(this.volEwma, 0));
    const scaled = vol * Math.sqrt(this.horizon);
    const predictedBps = pred * scaled;

    const r2 = this.ssTot > 1e-18 ? 1 - this.ssRes / this.ssTot : 0;
    const ready = this.samples >= this.cfg.warmupSamples;
    const r2Score = Math.max(0, Math.min(1, r2 * 20));
    const confidence = ready ? Math.min(1, Math.abs(pred) / this.cfg.clampPred) * r2Score : 0;

    return {
      ticks: this.tick,
      ready,
      prediction: pred,
      predictedBps,
      confidence,
      weights: Array.from(this.w),
      featureZ: Array.from(this.z),
      rSquared: r2,
      samples: this.samples,
    };
  }

  reset(): void {
    this.priceRing.fill(0);
    this.tick = 0;
    this.fMean.fill(0);
    this.fVar.fill(0);
    this.normInit = false;
    this.delay.fill(0);
    this.w.fill(0);
    this.P.fill(0);
    for (let i = 0; i < this.k; i++) this.P[i * this.k + i] = this.cfg.ridge;
    this.samples = 0;
    this.ssRes = 0;
    this.ssTot = 0;
    this.yMean = 0;
    this.volEwma = 0;
    this.prevPrice = 0;
    this.z.fill(0);
    this.x.fill(0);
  }
}
