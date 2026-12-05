/**
 * Diagnostic for the zero-fill problem in hft-quoteengine-bench.ts.
 *
 * Prints per-tick counters instead of guessing: how often the run gate arms, how
 * often an order actually gets posted, and how far the posted price sits from the
 * trade price that would have to cross it.
 */
import { streamAggTrades } from "../../api/lib/hft/tickBacktester";
import {
  computeFairValue,
  avellanedaStoikov,
  VpinTracker,
  RunTracker,
  DEFAULT_QUOTE_CONFIG,
} from "../../api/lib/hft/quoteEngine";

const BPS = 10_000;
const cap = 24;

async function main() {
  const cfg = DEFAULT_QUOTE_CONFIG;
  const px: number[] = [], q: number[] = [], sell: number[] = [];
  let head = 0, n = 0;
  let ticks = 0, armedTicks = 0, posted = 0, fills = 0, fairNull = 0;
  let gapSum = 0, gapN = 0, halfSum = 0;
  let bidPx = 0, bidAt = -1e18;
  const vpin = new VpinTracker(cfg);
  const runs = new RunTracker(cfg);
  const gapHist = new Map<string, number>();

  await streamAggTrades("data/ticks/SOLUSDC-aggTrades-2026-12-01.zip", (t) => {
    ticks++;
    if (n < cap) n++;
    px[head] = t.price; q[head] = t.qty; sell[head] = t.isBuyerMaker ? 1 : 0;
    head = (head + 1) % cap;

    vpin.onTrade(t.qty, t.isBuyerMaker);
    runs.onTrade(t.isBuyerMaker, t.tsMs);

    // fill check
    if (bidPx > 0 && t.tsMs >= bidAt + 50 && t.price < bidPx) {
      fills++; bidPx = 0; bidAt = -1e18;
    }

    const bidMap = new Map<number, number>(), askMap = new Map<number, number>();
    for (let i = 0; i < n; i++) {
      const m = sell[i] ? bidMap : askMap;
      m.set(px[i], (m.get(px[i]) ?? 0) + q[i]);
    }
    let bids = Array.from(bidMap, ([price, qty]) => ({ price, qty })).sort((a, b) => b.price - a.price);
    let asks = Array.from(askMap, ([price, qty]) => ({ price, qty })).sort((a, b) => a.price - b.price);
    if (!bids.length && asks.length) { const a = asks[0]; bids = [{ price: a.price * (1 - 1e-4), qty: a.qty }]; }
    if (!asks.length && bids.length) { const b = bids[0]; asks = [{ price: b.price * (1 + 1e-4), qty: b.qty }]; }
    if (bids[0] && asks[0] && bids[0].price >= asks[0].price) bids[0] = { price: asks[0].price * (1 - 5e-5), qty: bids[0].qty };

    const fair = computeFairValue({ bids, asks, tsMs: t.tsMs }, cfg);
    if (!fair) { fairNull++; return; }
    if (vpin.isToxic()) return;

    const rested = bidPx > 0;
    const armed = runs.canBuy(t.tsMs);
    if (armed) armedTicks++;
    if (rested || !armed) return;

    const sigma = Math.max(0.05, Math.abs(fair.spreadBps) / 2);
    const as = avellanedaStoikov(fair.microprice, 0, sigma, cfg);
    const target = as.reservation * (1 - as.halfSpreadBps / BPS);
    bidPx = target; bidAt = t.tsMs; posted++;
    halfSum += as.halfSpreadBps;

    // How far below the current trade price is our bid? Needs a drop > gap to fill.
    const gapBps = ((t.price - target) / t.price) * BPS;
    gapSum += gapBps; gapN++;
    const bucket = `${Math.floor(gapBps)}`;
    gapHist.set(bucket, (gapHist.get(bucket) ?? 0) + 1);
  }, { maxTrades: 3e6 });

  console.log("ticks            ", ticks.toLocaleString());
  console.log("fair==null       ", fairNull.toLocaleString());
  console.log("armed ticks      ", armedTicks.toLocaleString(), `(${((armedTicks / ticks) * 100).toFixed(1)}%)`);
  console.log("orders posted    ", posted.toLocaleString());
  console.log("fills            ", fills.toLocaleString());
  console.log("avg halfSpread   ", (halfSum / Math.max(1, posted)).toFixed(3), "bps");
  console.log("avg bid gap below trade", (gapSum / Math.max(1, gapN)).toFixed(2), "bps");
  const top = [...gapHist.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8);
  console.log("bid-gap distribution (bps bucket: count)", top.map(([k, v]) => `${k}:${v}`).join("  "));
}

main().catch((e) => { console.error(e); process.exit(1); });
