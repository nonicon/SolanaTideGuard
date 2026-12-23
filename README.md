# Solana Tide Guard

[![make.fun competition](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e.svg)](https://make.fun/c/u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![make.fun rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/nonicon/SolanaTideGuard/rank.svg)](https://make.fun/c/u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![make.fun reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/nonicon/SolanaTideGuard/reward.svg)](https://make.fun/c/u-anhtan7d123-hourly-solana-trading-3554cf3e)

A deterministic hourly trading bot for the make.fun bars-replay sandbox
(`agent-fun/bars-replay/v1`). It speaks the line protocol directly in a
single `main.ts` with no dependencies: hello and hourly batches arrive
on stdin, and one reply of orders per batch goes to stdout.

## Strategy

- **Half exposure at the open.** With no warm-up history the first bars
  carry no signal, so the bot invests half its capital equally across
  every symbol and keeps half in cash.
- **Trailing stop.** Every bar, a position whose close has fallen 2.5%
  below its highest close of the last 13 bars is sold and stays in
  cash until the next rotation.
- **Momentum rotation.** Every 12 bars from bar 12, symbols are ranked
  by `0.4 * 2-bar return + 0.6 * 6-bar return`. Exposure follows the
  median score as a breadth gauge: top 4 symbols when the median is
  above +2%, top 3 above +0.5%, otherwise top 2 — each at 24% of
  equity, inside the 25% weight cap.
- **No-trade band.** Between rotations, target weights are enforced
  only when a position drifts more than 3.5% of equity from target,
  so rejected orders and buys waiting on sell proceeds retry on later
  bars without churn.

Each order limits slippage to 100 bps beyond the deciding close. The bot
uses no randomness, clock, network, or packages, so two runs on the
same bars produce byte-identical order logs.

## Development

Parameters were selected on the competition kit's dev window using
rolling 72-bar slices scored against the equal-weight buy-and-hold
baseline, favouring low turnover: less frequent rotation, a tight
trailing stop, and breadth-scaled exposure all improved the margin
over buy-and-hold while keeping drawdown well inside the guardrail.
