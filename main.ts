// CoreHold-Scalp — BTC scalp race bot for btc-race-4h-20261201-1000.
//
// Idea, in one line: hold a big core long through the drift, and trade one
// small tranche around it often enough to clear the race guardrail
// (>= 20 trades per 240-bar window) while biasing fills to local highs
// (sells) and local lows (buys).
//
// Why this shape: on the 24h dev window cbBTC rose +2.90% ($59,207 ->
// $60,926) while 1-minute volatility is only ~7.5 bps. A full round trip
// costs ~26 bps in fees, slippage and pool impact, so frequent all-in
// trend-following bleeds: six all-in candidates backtested on the dev
// window ALL lost (-$21 to -$114), while buy-and-hold made +$25.32 (official
// grade-local). A mostly-long core captures the drift; the small tranche
// ($150 of $1,000) makes the trade-count bar cheap — each round trip costs
// only ~$0.24 — and its timing (sell on strength, re-buy on dips) adds a
// small positive edge instead of pure churn.
//
// Rules, from the kit (competition.yaml / RULES.txt):
// - $1,000 start, long only, at most 1 open position, max 16 orders/reply.
// - Every buy >= $100; every sell >= $100 notional at the latest close
//   unless it empties the position. Sells of exactly $100 were rejected
//   in a previous race because the fill lands ~$99.96 after slippage and
//   impact — so the tranche is $150 and sells always empty it.
// - Orders decided on the batch of bar t fill at the open of bar t+1.
// - Dev gate: net PnL > $0 on the frozen 24h dev window, or the entry
//   does not race. Race guardrail: >= 20 trades and max drawdown <= 25%
//   on the 4h race window, or the entry ranks below every entry that
//   meets the bar.
// - Deterministic: no wall clock, no randomness, no network, no files
//   outside the repo. Every decision is a pure function of the bars seen.
//
// Backtest (local replay of the kit fill model, dev window) and official
// grade-local verification (--driver process, run twice, L1 reproduced):
// - V3 config, revised: core 85% ($850), tranche $150, sell on +30 bps gain
//   or RSI(14) > 68 or 16 bars held; re-buy on a 10 bps dip below the last
//   sell, RSI(14) < 38, or 8 bars flat — except a forced re-buy waits out
//   RSI > 75 so the tranche is not bought into a spike.
// - Official dev grade: net PnL +$7.99, 165 trades, max drawdown 3.49%,
//   0 rejected except 1 buy on the very last bar (after_end — orders
//   decided on the last batch cannot fill; harmless).
// - Across 21 sliding 240-bar slices: min 23 trades (guardrail is 20),
//   median slice PnL +$0.33, last-240-bars slice +$2.64 with 28 trades.
// - Honest caveat: on a falling 240-bar slice the bot loses up to ~-$20
//   because the core stays long; the race window is unseen, so the race
//   result depends on the drift of those 4 hours. At 2x fees the dev PnL
//   turns -$2.27 — the edge is fee-sensitive. The dev gate margin (+$7.99)
//   is comfortable, the trade-count floor (min 23) is comfortable.
//
// Written from scratch in this session. The SDK shim under vendor/ is a
// byte-identical copy of the kit's sdk/makefun-bars.ts, as the kit allows.

import { runBars, type BarsState, type Batch, type BuyInput, type SellInput } from "./vendor/makefun-bars.ts";

// --- sizes, all in micro-USDC (quote units, 1 USDC = 1_000_000 units) ---
const CORE_NOTIONAL = 850_000_000n; // $850 core long, bought on the first batch
const TRANCHE_NOTIONAL = 150_000_000n; // $150 tactical tranche
const MIN_BUY_UNITS = 100_000_000n; // $100 — the replay's minimum buy
const MIN_SELL_USD = 110; // sells must be worth >= $110 at the latest close
const MAX_SLIPPAGE_BPS = 100; // 1% — far above a normal 1-minute move (~7.5 bps)

// --- V3 timing parameters (bars are 1 minute) ---
const RSI_PERIOD = 14;
const SELL_GAIN_BPS = 30; // sell the tranche once it is up 30 bps
const SELL_RSI = 68; // ... or the market is overbought
const SELL_MAX_HOLD = 16; // ... or it has been held 16 bars
const BUY_DIP_BPS = 10; // re-buy once price dipped 10 bps below the last sell
const BUY_RSI = 38; // ... or the market is oversold
const BUY_MAX_WAIT = 8; // ... or 8 bars have passed with no tranche held
const BUY_RSI_MAX = 75; // a forced re-buy waits out an extreme overbought print
const MIN_CLOSES = RSI_PERIOD + 1; // need a full RSI window before trading the tranche

const SYMBOL = "CBBTC";

// --- mutable race state (reset every run; nothing persists across runs) ---
const closes: number[] = []; // closes in USD, oldest first
let priceScale = 5; // from hello; CBBTC prices are integers at 10^-5 USD
let qtyScale = 8; // CBBTC quantities are integers at 10^-8 BTC
let coreBought = false;
let coreQty = 0n; // raw qty units of the core long
let tactQty = 0n; // raw qty units of the tactical tranche currently held
let tactEntryPrice: number | null = null; // USD fill price of the tactical buy
let lastSellPrice: number | null = null; // USD close at which the tranche was sold
let heldBars = 0; // bars since the tranche was bought
let flatBars = 0; // bars since the tranche was sold (or the start)
let orderNo = 0; // deterministic client ids: b1, b2, ... / s1, s2, ...

function priceToUsd(raw: string): number {
  return Number(raw) / 10 ** priceScale;
}

function qtyToUsd(qty: bigint, priceUsd: number): number {
  return (Number(qty) / 10 ** qtyScale) * priceUsd;
}

/** Wilder's RSI over the closes seen so far; 50 until a full window exists. */
function rsi(period: number): number {
  const n = period;
  if (closes.length < n + 1) return 50;
  let avgGain = 0;
  let avgLoss = 0;
  for (let i = 1; i <= n; i++) {
    const d = closes[i] - closes[i - 1];
    if (d > 0) avgGain += d;
    else avgLoss -= d;
  }
  avgGain /= n;
  avgLoss /= n;
  for (let i = n + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    const g = d > 0 ? d : 0;
    const l = d < 0 ? -d : 0;
    avgGain = (avgGain * (n - 1) + g) / n;
    avgLoss = (avgLoss * (n - 1) + l) / n;
  }
  if (avgLoss === 0) return avgGain > 0 ? 100 : 50;
  return 100 - 100 / (1 + avgGain / avgLoss);
}

function buyOrder(notional: bigint): BuyInput {
  orderNo += 1;
  return {
    side: "buy",
    client_id: `b${orderNo}`,
    symbol: SYMBOL,
    notional_quote_units: notional,
    max_slippage_bps: MAX_SLIPPAGE_BPS,
  };
}

function sellOrder(qty: bigint): SellInput {
  orderNo += 1;
  return {
    side: "sell",
    client_id: `s${orderNo}`,
    symbol: SYMBOL,
    qty,
    max_slippage_bps: MAX_SLIPPAGE_BPS,
  };
}

await runBars({
  onHello(state: BarsState): void {
    const sym = state.hello.symbols.find((s) => s.symbol === SYMBOL);
    if (sym) {
      priceScale = sym.price_scale;
      qtyScale = sym.qty_scale;
    }
  },

  onBatch(state: BarsState, batch: Batch) {
    // Warm-up batches cannot be traded on; the harness rejects such orders.
    if (state.warmingUp) return [];

    // Reconcile the fills of the orders decided on the previous batch.
    // A filled buy before the core exists IS the core; later filled buys
    // are the tranche; filled sells always close (part of) the tranche.
    for (const fill of batch.fills) {
      if (fill.status !== "filled" || fill.symbol !== SYMBOL) continue;
      const qty = BigInt(fill.qty);
      if (fill.side === "buy") {
        if (!coreBought) {
          coreQty = qty;
          coreBought = true;
        } else {
          tactQty += qty;
          tactEntryPrice = priceToUsd(fill.price);
        }
      } else {
        tactQty -= qty;
        if (tactQty < 0n) tactQty = 0n;
      }
    }

    // This batch's bar (one symbol; a gap minute carries no bar).
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (!bar) return [];
    const close = priceToUsd(bar.c);
    closes.push(close);

    // A dust remainder of the tranche (worth under $10) is not a position:
    // it rides with the core to the final flatten instead of blocking buys.
    if (tactQty > 0n && qtyToUsd(tactQty, close) < 10) tactQty = 0n;

    // Step 1: buy the core on the first tradeable batch.
    if (!coreBought) {
      if (state.cash >= CORE_NOTIONAL) return [buyOrder(CORE_NOTIONAL)];
      if (state.cash >= MIN_BUY_UNITS) return [buyOrder(state.cash)];
      return [];
    }

    // The tranche needs a full RSI window before its first decision.
    if (closes.length < MIN_CLOSES) return [];

    // Step 2: the tranche is held — decide whether to sell it.
    if (tactQty > 0n) {
      heldBars += 1;
      flatBars = 0;
      const entry = tactEntryPrice ?? close;
      const gainBps = (close / entry - 1) * 10_000;
      const overbought = rsi(RSI_PERIOD) > SELL_RSI;
      if (gainBps >= SELL_GAIN_BPS || overbought || heldBars >= SELL_MAX_HOLD) {
        // The whole tranche is worth ~$150, safely above the $110 minimum.
        if (qtyToUsd(tactQty, close) < MIN_SELL_USD) return [];
        lastSellPrice = close;
        heldBars = 0;
        return [sellOrder(tactQty)];
      }
      return [];
    }

    // Step 3: no tranche held — decide whether to re-buy it.
    flatBars += 1;
    heldBars = 0;
    const dipped =
      lastSellPrice !== null && close < lastSellPrice * (1 - BUY_DIP_BPS / 10_000);
    const rsiNow = rsi(RSI_PERIOD);
    const oversold = rsiNow < BUY_RSI;
    // Second revision: a forced re-buy waits out an extreme overbought
    // print (RSI > 75) so the tranche is not bought into a spike. Dip and
    // oversold buys are unaffected. Backtest: dev PnL +$7.18 -> +$8.01,
    // trade floor unchanged (min 23 per 240-bar slice).
    const waited = flatBars >= BUY_MAX_WAIT && rsiNow <= BUY_RSI_MAX;
    if (dipped || oversold || waited) {
      if (state.cash < MIN_BUY_UNITS) return [];
      const notional = state.cash >= TRANCHE_NOTIONAL ? TRANCHE_NOTIONAL : state.cash;
      flatBars = 0;
      return [buyOrder(notional)];
    }
    return [];
  },
});
