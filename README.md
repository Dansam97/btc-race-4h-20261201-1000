# CoreHold-Scalp — BTC 4h Scalp Race Bot

[![BTC scalp race on 1-minute bars](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![Rank](https://make.fun/badge/btc-race-4h-20261201-1000/Dansam97/btc-race-4h-20261201-1000/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![Reward](https://make.fun/badge/btc-race-4h-20261201-1000/Dansam97/btc-race-4h-20261201-1000/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)

A 1-minute-bar trading bot for Coinbase Wrapped BTC (cbBTC) on the Orca
Whirlpool, in pure Node 22 stdlib TypeScript. It speaks
`agent-fun/bars-replay/v1` (newline-delimited JSON on stdin/stdout) through
the kit's SDK shim under `vendor/`.

## Strategy

Hold a big core long through the drift, and trade one small tranche around
it often enough to clear the race guardrail (>= 20 trades per 240-bar
window) while biasing fills to local highs (sells) and local lows (buys):

- **Core:** buy $850 (85% of the $1,000 start) on the first tradeable batch
  and hold it to the end.
- **Tranche:** $150. Sell it when it is up 30 bps, when RSI(14) > 68, or
  after 16 bars held. Re-buy it on a 10 bps dip below the last sell price,
  when RSI(14) < 38, or after 8 bars flat — except a forced re-buy waits
  out RSI > 75 so the tranche is not bought into a spike.
- **Why this shape:** on the 24h dev window cbBTC rose +2.90% while
  1-minute volatility is only ~7.5 bps, and a full round trip costs ~26 bps
  in fees, slippage and pool impact. Six all-in trend/mean-reversion
  candidates backtested on the dev window ALL lost (-$21 to -$114), while
  buy-and-hold made +$25.32. A mostly-long core captures the drift; the
  $150 tranche makes the trade-count bar cheap (~$0.24 per round trip).

Deterministic: no wall clock, no randomness, no network, no files outside
the repo. Every decision is a pure function of the bars seen. Sells always
empty the whole tranche (~$150, safely above the $110 minimum — a $100 sell
was rejected in a previous race because its fill lands ~$99.96).

## Verified results

Official `grade-local` on the frozen 24h dev window (1,440 bars), run
twice with byte-identical action logs (L1 reproduced):

- **Net PnL +$7.99** — passes the dev gate (needs > $0) with margin.
- **165 trades**, 0 rejected except 1 buy on the very last bar (`after_end`
  — orders decided on the last batch cannot fill; harmless).
- **Max drawdown 3.49%**, exposure 95.2%, fees $10.06.
- Across 21 sliding 240-bar slices: **min 23 trades** (guardrail is 20),
  median slice PnL +$0.33, last-240-bars slice +$2.64 with 28 trades.

Tournament: 6 all-in candidates (EMA cross, Donchian + trailing stop, RSI
mean-reversion, pullback scalp, hybrid EMA + trend filter, volatility
breakout) were backtested first and all rejected; 12 core+tranche variants
were then swept and the winner above was picked on dev PnL + trade-count
floor + sliding-window robustness.

## Honest caveats

- On a falling 240-bar slice the bot loses up to ~-$20 because the core
  stays long. The race window is unseen, so the race result depends on the
  drift of those 4 hours.
- At 2x fees the dev PnL turns -$2.27 — the edge is fee-sensitive.
- The dev-window edge rests partly on the market rising +2.90% over the
  window; in a flat or falling race window the bot is unlikely to profit.

Built for [make.fun](https://make.fun/?ref=p62m1pd8).
