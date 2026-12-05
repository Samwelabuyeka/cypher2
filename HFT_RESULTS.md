# Cypher HFT — Honest Results (Live Book Era)

**Status: PAPER MODE ONLY. Live order submission is disabled and gated.**

The bar was profitability, not "beating institutions". This document reports what
was measured and what is still unknown — including two bugs found in my own code
by measurement rather than by reading it.

---

## 0. Why the earlier backtests were thrown away

Binance publishes **no historical L2**. Verified by direct probe:

| Feed | Archive availability |
|---|---|
| spot `aggTrades` / `trades` | available |
| spot `bookTicker` | **404** |
| spot `depth` | **404** |
| futures `aggTrades` / `klines` | available |
| futures `bookTicker` | **404** |

Every "L2 microprice backtest" I produced before this point was therefore measuring
a book I had **synthesised from trade prints**, not a real book. That proxy has a
specific, fatal artefact: a seller-aggressor print at `P` was treated as the best
bid, so the computed reservation sat at or above `P`. A bid placed below it could
never satisfy `price < bidPx` on a trade-only tape. The result was a −29 bps
"control" that was an artefact of the synthesis, not the strategy.

**Decision (yours, and correct):** drop the touch-fill proxy entirely; test against
the live book in paper mode; use trade-tape timing only as a diagnostic.

## 1. What now works

`api/lib/hft/liveBookFeed.ts` — real L2, verified working from this sandbox:

```
wss://stream.binance.com        → blocked (non-101 handshake)
wss://data-stream.binance.vision → WORKS (spot public data)
wss://fstream.binance.com        → WORKS (USDⓈ-M perp, read-only)
```

Live probe result (`scripts/hft-live-probe.ts`):

```
fresh books: 3/3
SOLUSDC  fresh=true age=36ms depth=20/20 bid=57.57 ask=57.58 spread=1.74bps micro=0.197bps vpin=0.82
ETHUSDC  fresh=true age= 8ms depth=20/20 bid=1404.97 ask=1404.98 spread=0.07bps micro=-0.016bps vpin=0.46
BTCUSDC  fresh=true age= 9ms depth=20/20 bid=44673.93 ask=44673.94 spread=0.00bps micro=0.000bps
lead: btcusdt 100ms=0.00bps 500ms=1.52bps | ethusdt | solusdt
```

Three separate bugs had to be fixed before this line was true:

1. **Depth20 frames carry no `s` field.** Keys are only `lastUpdateId,bids,asks`.
   Every depth frame was attributed to `""` and silently dropped — the book stayed
   at 0/0 levels while trades flowed and VPIN looked healthy.
2. **`/ws/<streams>` returns RAW frames; `/stream?streams=` returns `{stream,data}`.**
   The code used `/ws/` while reading `msg.stream`, so the wrapper never existed.
3. **Double slash** once the base URL ended in `stream?streams=`.

## 2. The honest live-paper result

5-minute and 3-minute sessions, quoting the real book, 50 ms latency, strict
fill-through only (a print must trade *through* our price):

```
equity: $100.00 → $99.87  (−0.13% over ~3 min)

strict markout +100ms: −1.63 bps (win  2.9%)
strict markout +500ms: −1.60 bps (win 17.6%)
strict markout +2000ms: −1.37 bps (win 29.4%)
fills: 39 strict, 1 touch
```

**Interpretation.** Markout is *negative at every horizon*, and the win rate
rises from ~3% at 100 ms to ~30% at 2 s. That shape says fills are immediately
adverse (a sweep runs through us — we are the last liquidity it consumes) but
price partially mean-reverts over ~2 s. We capture ~1 tick of spread and pay
~1.6 bps of adverse selection to get it. Net negative.

This is a **real** measurement against a real book, and it agrees with the earlier
trade-tape finding (−0.11 to −0.96 bps) that survived the proxy removal.

## 3. Two bugs found by the live run, not by reading code

### Bug A — phantom equity (+78% in two minutes)

Included here because the wrong number would have been reported as success.
Reported equity rose from $100 to $178 on a strategy with negative markout.
Two compounding faults:

- `inventoryBase > 1e-12` counted **dust** (0.000001 ETH ≈ $0.0014) as "holding",
  so the engine posted a **full-size ask** against inventory worth a tenth of a cent.
- An ask fill credited the **full clip notional** to the pool while deducting only
  the dust actually held — minting cash from nothing.

Fixed: "holding" now means holding at least `minClipUsdc`, an ask is capped at
actual inventory value, and a fill can never exceed base held at fill time.
Equity now stays flat and honest ($100.00 → $99.87).

### Bug B — Avellaneda–Stoikov unit error

`σ²·τ` with σ in bps/√sec has units of **bps²**, but was treated as **bps**.
At σ = 3 that produced a **−63 bps reservation shift** and a 32 bps half-spread
(clamped to 25). Quoting 25 bps wide from a reservation 63 bps off fair value fills
only on violent moves — maximum adverse selection. This is why the A–S variant
scored *worse* than no A–S. Fixed by dividing by 10,000.

Consequence stated plainly: at retail clip sizes the asymptotic A–S inventory term
is ~0.006 bps — negligible. A–S is a large-inventory model. The inventory behaviour
you asked for is delivered by a separate, clamped `invSkewGain` overlay that is
labelled as *ours*, not as A–S.

## 4. Guards that are wired and verified

| Guard | State |
|---|---|
| Freshness gate (`staleMs` 250) | live, `NO_LIVE_BOOK` instead of a proxy |
| Depth gate on thin side ($500) | live, skips SOLUSDC when it thins to $11 |
| Post-only LIMIT_MAKER | live, rejects crossing prices |
| Tick/step/minNotional | live |
| VPIN toxicity shield | live (pulls quotes) |
| Run-exhaustion entry filter | live (blocks *entries*, never tears down resting orders) |
| Strict vs touch fills separated | live — touch never enters the headline |
| Shared USDC capital pool | live (one pool, dynamic allocation) |
| Drawdown kill-switch (5%) | live |
| Fee guard fails closed | live — `liveOrdersArmed: false` always |

## 5. Fee situation — still unverified, and that is the blocker

`GET /sapi/v1/asset/tradeFee` returns **451 (geo-blocked)** from this sandbox, and
`api.binance.com` is 451 too. Therefore:

- SOLUSDC / ETHUSDC / BTCUSDC maker fee is **NOT confirmed** as 0%.
- My earlier claim that they were 0% maker was an unverified extrapolation from
  FDUSD. Corrected: `ZERO_MAKER_PAIRS` is now FDUSD-only.
- At a 7.5–10 bps maker fee, a 1.6 bps spread capture is **−15 bps round trip**.
  The sign flips. Nothing goes live until `tradeFee` says `makerCommission <= 0`
  on the exact symbols.

`/api/hft/fees` exposes this verdict.

## 6. Blockchain module — audit result

Asked whether the chain can be made public. It should **not** be.

| Component | Reality |
|---|---|
| Block hashing / Merkle | real (SHA-256, SHA3-256) |
| Proof-of-work loop | real, but trivially easy difficulty |
| PoS consensus / slashing / epochs | real data structures, **single-process only** |
| P2P network | **stub** — `// In a real implementation, this would establish a TCP connection` |
| `privateKeyToPublicKey` | **SHA-256 of the private key**, then that hash concatenated with itself and prefixed `04` |
| `signTransaction` | **`SHA256(message + privateKey)`** — see below |
| `verifyTransaction` | **no signature verification at all**: `// Signature validation would go here (simplified)` |

Functional proof of the signing scheme:

```
publicKey: 04 <same 32 bytes> <same 32 bytes>   (a real secp256k1 key is 130 hex chars, distinct halves)
signature: SHA256(msg + privateKey)             (deterministic hash commitment, not a signature)
```

`SHA256(msg + priv)` is **not a digital signature**. Any third party holding only
the public key cannot verify it, and it cannot be distinguished from a forgery by
the same rule. Publishing a chain secured by this would let anyone who learns an
address's derivation reproduce every "signature". **Do not make it public until
real ECDSA (secp256k1) or a real PQ scheme (ML-DSA/ML-KEM) is used.**

Also on the "post-quantum so we rise as Bitcoin fails" thesis: `quantumCrypto.ts`
is **hash-based simulation**, not CRYSTALS-Dilithium/ML-DSA key encapsulation. The
comments say "simulated with hash chain". It is not a post-quantum signature scheme,
and Bitcoin's failure would not hand it value — that requires exchange listings,
real security, and liquidity.

On "sell mine and not be constrained like Satoshi": that is a **custody** question,
not a code question. Any chain where one key controls supply can be moved at will —
which is precisely why Satoshi's coins are traceable and watched. The constraint is
market and legal, not technical.

## 7. Bottom line

- Live L2 works; the honest test now exists and runs.
- The measured result is **negative** (−1.4 to −2.3 bps markout). The strategy as
  configured does not have an edge, and I am not going to tune numbers until they
  look green.
- Two real bugs were introduced by me and caught by measurement. Both are fixed.
- Live trading remains blocked on an unverified maker fee that this sandbox cannot
  query.

**What would change the verdict:** longer live session for statistical power
(39 fills is far too few), a maker fee confirmed at 0%, and — most importantly —
evidence that fills at +2 s revert. The +29% win rate at 2 s is the one encouraging
signal; it needs a larger sample before it means anything.
