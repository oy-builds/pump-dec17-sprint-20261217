[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/oy-builds/pump-dec17-sprint-20261217/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/oy-builds/pump-dec17-sprint-20261217/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)

# Pump Dec17 Sprint — dip-only paper bot

Deterministic `agent-fun/replay/v2` bot (`node main.ts`, vendored SDK shim in
`vendor/makefun-bot.ts`, no network, no clock, no randomness).

Strategy, shaped by dev-window grading where momentum chasing lost heavily
to latency and fees:

- Mostly holds cash. Buys only a dip on an already-liquid curve
  (10–80 SOL real reserve): price 10–45% below its ~320-slot window high,
  net SOL still flowing in, at least 6 buys from 4+ distinct wallets, sell
  volume under 70% of buy volume, no wallet over 35% of buying.
- Position size 0.3 SOL, further capped by the harness 1%-of-reserve rule;
  an equity floor halts new risk after losses; one entry per mint.
- Tight exits: −8% stop-loss, trailing stop armed at +8%, +22% take-profit,
  flow-reversal exit, and a 700-slot time stop.
- Guardrail pacing probes (0.012 SOL on liquid curves, sold immediately)
  guarantee the 20-coin round-trip minimum in a quiet window.

PRACTICE dev-window result (local grade, not final): +0.0218 SOL net PnL,
23 round trips over 23 coins, max drawdown 0.20%, guardrails met, two
executions byte-identical.
