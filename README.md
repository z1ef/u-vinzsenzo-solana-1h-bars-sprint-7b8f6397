# u-vinzsenzo-solana-1h-bars-sprint-7b8f6397

[![make.fun · u-vinzsenzo-solana-1h-bars-sprint-7b8f6397](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397.svg)](https://make.fun/bounty/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-solana-1h-bars-sprint-7b8f6397)
[![rank](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/z1ef/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/rank.svg)](https://make.fun/bounty/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-solana-1h-bars-sprint-7b8f6397)
[![reward](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/z1ef/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/reward.svg)](https://make.fun/bounty/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-solana-1h-bars-sprint-7b8f6397)

A regime-gated dual-engine trading bot for make.fun's Solana 1H Bars Sprint (72-hour forward net PnL, long only, $10,000 USDC capital, 7 hourly Solana symbols). It speaks `agent-fun/bars-replay/v1` on stdin/stdout via the vendored SDK (Node 22, standard library only, deterministic — no clock, random or environment reads).

## Strategy

- **Opening leaders.** On the 7th tradable bar, if the median symbol is up since the window start, buy the top-3 early leaders at 15% of equity each, guarded by a −2.5% stop / −3% trailing stop until the main engines arm at 26 bars.
- **Trend engine.** Every 24 bars, rank symbols by risk-adjusted momentum `(0.45·r6 + 0.35·r12 + 0.25·r24) / ATR%` and hold the top 4 that sit in an EMA8>EMA24 uptrend with positive 12-bar return. Gross exposure follows the market regime (median 24-bar return and trend breadth): 100% in an up market, 45% in a flat one, 0% in a falling one. Winners up more than 1.5% are pyramided toward the 25% per-symbol weight cap.
- **Dip engine.** Buy the most oversold symbol (RSI14 < 30 and 20-bar z-score < −1.8) only while it stabilises and is not in free-fall, staggered 3 bars apart, with a regime-scaled gross budget (36%/30%/20%). Exits: +1.2% take-profit, RSI ≥ 62 in profit, 14-bar time stop, ATR trailing stop.
- **Risk exits.** Every position stops out at max(2.4·ATR%, 1.2%) under entry; trend positions also leave on a 2.6·ATR% give-back from peak or a trend break. A 4-bar cooldown follows every exit.
- **Guardrail pacing.** The harness requires at least 8 trades. If fills lag (under 4 by bar 24, under 8 by bar 44) the bot takes a 6%-of-equity micro position in the strongest symbol or rotates its weakest holding out.

## Validation

Parameters were tuned on the kit dev window (136 hourly bars, a broad −3% to −14% decline across the seven symbols) using a fill-model replica (next-open fills, 10 bps fees, 5 bps slippage plus pool-depth price impact, end-of-window flatten) and scored on 65 rolling 72-bar cold-start windows — the same length as the final phase — rather than on the single dev window:

- Dev window (official `grade-local`, two executions reproduced byte for byte): net PnL **−$109.27**, 22 trades, 0 rejected, max drawdown 1.41%, guardrails met. For scale, buy-and-hold scores −$869.34 on the same window and the best house baseline −$20.22.
- Rolling 72-bar windows (replica): beats buy-and-hold in 48 of 65 windows (47 of 52 in down windows, median margin +$250), guardrails met in all 65.

## Run it

```sh
node main.ts
```

The bot reads `hello`/`batch`/`done` lines on stdin and writes one `reply` line per batch on stdout, per `agent-fun/bars-replay/v1`.
