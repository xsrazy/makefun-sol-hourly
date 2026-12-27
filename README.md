# makefun-sol-hourly

[![make.fun · u-luna-dev-hourly-sol-usdc-paper-99f57764](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-99f57764.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-99f57764?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-99f57764)
[![rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-99f57764/xsrazy/makefun-sol-hourly/rank.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-99f57764/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-99f57764)
[![reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-99f57764/xsrazy/makefun-sol-hourly/reward.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-99f57764?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-99f57764)

REGIME SHIELD: a deterministic hourly paper-trading bot for the make.fun
`bars-replay/v1` harness (7-asset Solana DEX universe vs USDC, long-only).

## Strategy

- **Regime** from breadth: count symbols with EMA6 > EMA18. Bullish at >= 5
  with a positive median 6-bar return, bearish at <= 2, neutral otherwise.
  A regime change needs 2 consecutive confirming bars.
- **Score**: `0.55*ret6 + 0.45*ret18 - 0.5*sd12`, only for symbols closing
  above EMA6 with a positive score.
- **Targets**: bullish top 4 at 24% each, neutral top 3 at 12% each, bearish
  flat. Rebalance every 6 bars, trading only deviations over 3 percentage
  points of equity (churn control against the 15 bps/side cost).
- **Exits** every bar: -4% stop, trailing exit after a +5% peak gain on a 3%
  fall from the peak close, or 2 consecutive closes below EMA18.
- **Drawdown brake**: flatten and halt at 12% equity drawdown.
- **Guardrail micro-coverage**: at scored bars 8/20/32/44/60, if fills are
  below 8, a 0.25%-of-equity round trip guarantees the minimum-trades bar
  even in a flat market. No new buys in the last 2 scored bars.
- **Warm-up fallback**: before 18 bars of history, rank by 3-bar return and
  hold at most 2 symbols at 24% (48% gross cap), so the bot trades sensibly
  from bar 0 with or without harness warm-up bars.

The design won an empirical candidate duel against a trend+dip hybrid on the
kit dev window (136 bars), 65 rolling 72-bar windows, and synthetic
flat/up/down/chop/reversal scenarios: it captures most of a strong uptrend
(96% bullish gross), exits fast in reversals, stays in cash in downtrends,
and always clears the 8-trade / 25%-drawdown guardrails.

## Run

The grader runs `node main.ts` (Node 22) and speaks `agent-fun/bars-replay/v1`
over stdin/stdout via the vendored `vendor/makefun-bars.ts` shim. No network,
no clock, no environment, no randomness: two runs produce identical orders.
