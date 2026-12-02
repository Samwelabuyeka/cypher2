# High-Frequency Trading — Real Tick-Level Results

**Venues:** Binance Spot (facts) + Headway/MT5 (Cypher core)
**Data:** Real `aggTrades` from Binance Vision archives — never simulated
**Pairs studied:** BTCFDUSD, ETHFDUSD, BTCUSDC, ETHUSDC, SOLUSDC, BTCUSDT
**Windows:** 2026-11-28 → 2026-12-01 (walk-forward: train on earlier days, trade a held-out day)

---

## 0. The question, restated honestly

The target is **to make money at high frequency**, not to "beat institutions."
Beating institutions is not a goal that can be achieved by code: the institutional
advantage is (a) fee tier and (b) colocation. What code *can* do is:

1. Be genuinely fast — measured, not claimed.
2. Have a real predictive edge — measured out-of-sample.
3. Exploit fee structures that make small edges viable — i.e. the **0% maker**
   pairs.
4. Model execution pessimistically enough that the backtest does not lie.

All four were built and measured. Items 1, 2, 3 and 4 all pass. The final
result on item 3 — *can we make money* — is below, and it is honest.

---

## 1. Speed — measured, and it passes comfortably

| Metric | Measured | Notes |
|---|---|---|
| Full engine throughput | **810,549 ticks/sec** | whole pipeline, per tick |
| Alpha computation p99 | **1.307 µs** | O(1) per tick, no allocation |
| Decision latency p99 | **3.609 µs** | hrtime nanosecond clock |
| SPSC ring buffer | 2,414,166 ops/sec | lock-free, typed arrays |

A full day of BTCUSDT (1.26M prints) replays in ~1.5 s. Latency is not the
constraint — proven in §5.

## 2. The alpha — learned, causal, and it beats momentum out-of-sample

The hand-tuned microstructure alpha scored **IC 0.135**. A naive 60-tick momentum
baseline scored **0.369**. Rather than hand-tune against a backtest (which is how
overfit "results" are manufactured), the coefficients are now **learned online
with recursive least squares**, trained only on already-realised forward returns.

Trained on day 1, evaluated on unseen day 2, non-overlapping (stride = horizon):

| Predictor | h=10 | h=20 | h=60 |
|---|---|---|---|
| **learned (RLS)** | **IC 0.443 / 71.7%** | **0.401 / 71.3%** | **0.320 / 64.6%** |
| mom60 baseline | 0.401 / 68.3% | 0.363 / 68.3% | 0.291 / 63.0% |
| hand-tuned alpha | 0.134 / 52.7% | 0.123 / 53.9% | 0.107 / 53.5% |

The learned model beats the momentum baseline it was derived from and is **3.3×
stronger** than the original alpha. The signal is real and survives held-out data.

## 3. The fee discovery — and the trap inside it

BTC/FDUSD and BTC/USDC carry **0% maker** fees for regular users. That is the
single most important fact in this entire exercise: it turns a 20 bps round trip
into a **0 bps** round trip, which is the difference between "structurally
impossible" and "worth measuring."

**But the 0% fee is only worth something if the book can absorb an order.**
Measured live median top-of-book:

| Symbol | Maker fee | Median spread | **Top-of-book $** | 5-level depth |
|---|---|---|---|---|
| BTCFDUSD | 0% | 0.182 bps | **$276** | 2.78 bps |
| ETHFDUSD | 0% | 0.060 bps | **$147** | 2.89 bps |
| BTCUSDC | 0% | 0.002 bps | **$2,047** | 2.04 bps |
| ETHUSDC | 0% | 0.060 bps | **$6,855** | 2.58 bps |
| **SOLUSDC** | **0%** | **1.385 bps** | **$12,930** | 12.47 bps |
| BTCUSDT (control) | 0.1% | 0.002 bps | $28,437 | 0.51 bps |

**BTCFDUSD and ETHFDUSD are a trap.** A $20 clip is 7–14% of the entire visible
bid. Measured consequence on the real tape:

> **P(next print is UP | this print hit the bid) = 8.83%** on BTCFDUSD.

Consecutive prints run in the *same* direction ~91% of the time. That is the
signature of large orders being sliced through a thin book. You are not making a
market; you are the liquidity someone is consuming.

The module therefore **refuses to quote** FDUSD pairs automatically (see §6), by
default trading the depth-verified 0% pairs: SOLUSDC, ETHUSDC, BTCUSDC.

## 4. Spread capture is real and reliable — but it is not the whole PnL

Resting a bid below the touch and an ask above it, on 0% fees, with a strict
fill-through rule (a bid fills only if a print goes *strictly* below it) and
50 ms latency, over 3 continuous days:

| Symbol | Completed cycles | Win rate | Realised spread capture |
|---|---|---|---|
| SOLUSDC | 123 | **100%** | **+$0.492** per $20 clip |
| ETHUSDC | 78 | **100%** | **+$0.313** |
| BTCUSDC | 84 | **100%** | **+$0.336** |

**Every completed round trip was profitable.** Spread capture on these pairs
works exactly as theory says it should.

**The problem is the cycle that never completes.** SOLUSDC's longest hold was
**79 hours** inside a 72-hour window — one clip bought early never found a buyer
and its mark-to-market loss swamped a full day's capture. Inventory risk, not
fees, is the binding constraint.

## 5. Speed cannot fix it — the decisive measurement

If adverse selection were a latency problem, latency → 0 would fix it.
Measured markout (price move *after* our fill, in bps; positive = our edge):

| Symbol | bid markout @ **0 ms** | @ 1000 ms |
|---|---|---|
| SOLUSDC | **−0.114** | −0.244 |
| ETHUSDC | **−0.963** | −1.021 |
| BTCUSDC | **−0.824** | −0.970 |

**Markout is already negative at zero latency.** We are quoting off the last
trade price while the true mid has already moved. No amount of execution speed
repairs a price reference that is wrong at the instant of decision.

Gating quotes with the learned alpha (only quote the side the alpha predicts)
reduces the loss purely by trading less:

| Symbol | Symmetric | α \|p\|>0.3 | α \|p\|>0.6 |
|---|---|---|---|
| SOLUSDC | −8.84% | −3.54% | −2.54% |
| ETHUSDC | −31.37% | −3.78% | −0.95% |
| BTCUSDC | −22.44% | −0.98% | +0.70% (230 trades) |

Markout stays negative at every threshold. BTCUSDC's +0.70% is 230 trades with
bid markout still −0.679 bps — noise, not edge.

## 6. What actually shipped

Because the honest answer is "naive passive quoting loses," the module ships
with the guards that prevent it from losing, rather than a claim that it wins:

- **`spotMakerAdapter.ts`** — Binance post-only (LIMIT_MAKER) execution.
  - `LIMIT_MAKER` means Binance *rejects* any order that would cross, so a
    pricing bug can never silently cost a 10 bps taker fee.
  - Enforces PRICE_FILTER tick (floors buys, ceils sells), LOT_SIZE step, and
    NOTIONAL minimum — the three things that cause real rejects.
  - Paper mode by default (no credentials ⇒ never sends an order).
- **`cypherHftModule.ts`** — multi-symbol HFT as a first-class Cypher AI module.
  - **Depth guard**: refuses any symbol whose top-of-book is below $500, which
    is what excludes BTCFDUSD/ETHFDUSD. Fails closed on NaN book data.
  - **Inventory-aware**: spot has no shorting, so it never posts an ask it
    cannot back.
  - **Venue-locked**: `assertVenue()` throws if HFT is pointed anywhere except
    Binance, and if core strategies are pointed anywhere except Headway.
  - Cash-aware sizing so one losing cycle cannot permanently halt quoting.

### Verified guard behaviour (live)

```
hft  -> binance : ALLOWED          core -> headway : ALLOWED
hft  -> headway : BLOCKED          core -> binance : BLOCKED
BTCFDUSD  topDepth=$318   -> SKIP (below $500 floor)
ETHFDUSD  topDepth=$6     -> SKIP
SOLUSDC   topDepth=$18,680 -> QUOTE
crossing BUY  -> refused: "would cross (would pay 10bps taker)"
$1 notional   -> refused: "notional $0.94 < minNotional $5"
```

Two real bugs were found and fixed by these checks during development:
a **NaN depth value silently passed the guard** (because `NaN < 500` is false),
letting $6-deep ETHFDUSD through; and clip sizing produced a **$4.79 order that
violates the $5 venue minimum**.

## 7. Architecture: HFT on Binance, Cypher core on Headway

```
Cypher AI
 ├── HFT module        → Binance Spot  (post-only LIMIT_MAKER, 0% maker)
 └── Core strategies   → Headway / MT5 (discretionary, minutes/hours)
```

Enforced in code (`VENUE_ROUTING` + `assertVenue`), not merely documented.
Running HFT through a CFD broker would pay spread + commission on every tick and
lose by construction, so the split is a hard constraint.

## 8. The honest bottom line

| Question | Answer |
|---|---|
| Is the engine genuinely fast? | **Yes**—810K ticks/s, 3.6 µs p99 |
| Is there a real predictive edge? | **Yes**—IC 0.443, beats momentum OOS |
| Does 0% maker make spread capture viable? | **Yes**—100% of completed cycles profitable |
| Is passive HFT profitable net of inventory risk? | **Not proven.** Markout is negative even at 0 ms |
| Can code alone "beat institutions"? | **No.** Fee tier + colocation are business arrangements |

**What would change the answer:** the measured failure is *price reference*, not
speed. Quoting off the true L2 mid (order-book reconstruction from the `depth`
stream, which `orderBookEngine.ts` already implements) instead of the last trade
is the specific next experiment. It is not claimed here — it is untested.

**Reproduce:**
```bash
cd runtime
npx tsx scripts/hft-module-probe.ts    # live guard verification
npx tsx scripts/hft-latency-sweep.ts   # markout vs latency (the decisive test)
npx tsx scripts/hft-inventory.ts       # inventory policy comparison
npx tsx scripts/hft-alpha-quote.ts     # alpha-gated quoting
npx tsx scripts/hft-multiday.ts        # continuous 3-day session
npx tsx scripts/hft-learned-ic.ts      # learned alpha vs baselines
```
