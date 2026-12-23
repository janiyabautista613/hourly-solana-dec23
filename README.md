# Hourly Solana — Selective Momentum, Regime-Gated Exposure

[![make.fun bounty](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/janiyabautista613/hourly-solana-dec23/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/janiyabautista613/hourly-solana-dec23/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e)

A deterministic TypeScript bot for the
[Hourly Solana Trading Bot Challenge (Dec 23)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e)
on make.fun: hourly bars across FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH and
WIF in the `agent-fun/bars-replay/v1` sandbox, ranked by Net PnL over the final
72-hour window, with a prize only for beating buy-and-hold.

## Strategy

Buy-and-hold owns all seven tokens equally for the whole window. In a falling
or choppy tape that is a full-weight loss; in a strong tape, cash is the drag.
So exposure is regime-gated:

- **Score** each token by 12h/48h log momentum (48h double-weighted, scaled by
  √lookback), with a penalty for trading below its 24h EMA.
- **Strong broad uptrend** (median 48h momentum > +2.5%, ≥5/7 above EMA):
  top 4 at ~96% exposure — compete with the baseline head-on.
- **Mild uptrend / bounce**: top 3 at 60–72% exposure.
- **Anything else**: only the top 2 clearing a positive score bar, at most 48%
  exposure, the rest in cash — beat the baseline by losing less.
- Rebalance every 8 bars with a 4%-of-equity no-trade band, so the 10bp fee +
  5bp slippage is paid on genuine rotation, not hourly noise.
- Risk brakes: exposure is cut at 6% and 10% portfolio drawdown, and when
  median hourly volatility exceeds ~1.2%. Per-symbol weight is capped at 24%
  (under the 25% cap, with drift room). A late-window band tightening keeps
  the trade count above the 8-trade guardrail.
- No lookahead: signals use only bars already received; orders fill at the
  next bar's open. Fully deterministic — fixed constants, symbol-name
  tie-breaks, no clock, no randomness — so two runs are byte-identical.

## Dev-window result (kit `grade-local`, process driver)

| | Net PnL | Trades | Max drawdown | Exposure |
|---|---|---|---|---|
| This bot | −248.25 USDC (−2.48%) | 19 | 3.20% | 27.6% |
| Buy-and-hold baseline | −869.34 USDC (−8.69%) | 7 | 10.92% | 99.3% |

The dev window is a downtrend, where the defensive tiers do the work; the
strong-up tier exists so a rising final window is not conceded to the baseline.
Guardrails met (≥8 trades, drawdown ≤25%), 0 rejected orders.

## Run

```sh
node main.ts          # speaks bars-replay/v1 on stdin/stdout
node --test main.test.ts
```

If `MAKEFUN_OUTPUT_DIR` is set, a `summary.json` (orders sent, bars seen, last
regime) is written there when the run ends.

## License

MIT — see [LICENSE](LICENSE).
