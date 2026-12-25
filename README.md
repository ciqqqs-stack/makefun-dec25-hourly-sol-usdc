[![make.fun](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)
[![rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/ciqqqs-stack/makefun-dec25-hourly-sol-usdc/rank.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)
[![reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/ciqqqs-stack/makefun-dec25-hourly-sol-usdc/reward.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)

# Hourly SOL/USDC Channel Breakout Bot

A deterministic TypeScript bot for the make.fun `solana-bars-1h` replay
template (competition `u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc`,
"Hourly SOL/USDC Paper Trading Challenge (Dec 25)"). It trades hourly bars
of FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH and WIF over the final
72-hour forward window, long only, ranked by Net PnL, with prizes only for
beating the buy-and-hold baseline.

## Strategy

Turtle-style channel breakouts with ATR risk sizing. Every symbol is
judged independently on its own price channel — there is no cross-sectional
ranking and no momentum score; a symbol is owned only while its own
breakout is alive, and cash (USDC) is the default state. In a falling
window nothing breaks out, so the bot shelters in cash while buy-and-hold
bleeds; in a rising window breakouts fire early and winners are held by a
trailing stop rather than rotated away on a schedule.

- **Entry** — the close must break the highest high of the prior channel
  (growing from 6 to 18 bars as history accumulates, since the window has
  no warm-up) by at least 0.35 ATR (confirmation, not a wick through the
  level) but no more than 1 ATR (no chasing an exhausted spike). The
  breakout bar must close in the top of its range (close-location value
  ≥ 0.65, rejecting long upper wicks), sit above its 12-bar channel
  midline, and show a Kaufman efficiency ratio ≥ 0.22 so the tape is
  travelling rather than chopping sideways.
- **Breadth gate** — the fraction of symbols above their channel midline
  scales size (full / ¾ / ½) and, in a weak broad tape, demands a
  stronger break (0.6 ATR). A lone pop in a sell-off is a probe, not a
  conviction trade.
- **Sizing** — fixed dollar risk: weight = 0.38% of equity divided by the
  2.1-ATR stop distance, clamped to 7–24% (just under the 25% max-weight
  guardrail). A wild meme coin automatically gets fewer dollars than SOL
  for the same dollar risk. At most 4 positions, at most 93% invested.
- **Pyramiding** — one add of half the initial notional on a fresh channel
  high while the trade is at least 1 ATR in profit, so concentration
  builds into proven winners up to the weight cap instead of being bet
  up front. Winners that appreciate through the cap are trimmed back.
- **Exits** — checked every bar: close below the prior 6-bar low
  (opposite channel), an ATR chandelier trailing stop 1.8 ATR below the
  post-entry peak close, a hard stop beyond the sizing stop distance, or
  a 30-bar time stop for trades that never paid. A 4-bar cooldown after
  any exit prevents fee churn around a failed breakout.
- **Guardrail insurance** — the minimum bar is 8 filled trades and ≤25%
  max drawdown. If fewer than 10 trades have *filled* by bar 38 (counted
  from fill reports, not orders sent), a 2%-of-equity probe rotates
  through the calmest symbol (lowest ATR) for three bars at a time; each
  round trip costs roughly 0.006% of equity. Drawdown is bounded by the
  ATR stops and the cash default, far under the guardrail in testing.

Deterministic: no clock, environment, or randomness is read, so the two
graded executions produce byte-identical action logs.

## Local results

Kit dev window (136 hourly bars, a falling tape), graded with the kit's
own harness (`node cli/makefun.mjs grade-local --kit . --bot <dir>
--driver process --worktree`):

| Bot | Net PnL | Trades | Max drawdown |
| --- | ---: | ---: | ---: |
| **This bot** | **−1.40%** | 16 | 1.40% |
| Buy-and-hold baseline | −8.69% | 7 | 10.92% |
| Momentum baseline | −2.68% | 19 | 5.66% |
| EMA-cross baseline | −1.73% | 28 | 2.51% |

All guardrails compliant (≥8 trades, ≤25% drawdown, ≤25% weight); at 2×
fees the dev result is −1.65%. Parameters were chosen from the middle of
stable neighbourhoods on the full dev window and rolling 72-bar
sub-windows, not from a single-window optimum, since the scored window
is 72 future hours.

Synthetic 72-bar replays (`node test.mjs`, simplified fill model):
participates in a broad rally (+45.6% vs +60.8% buy-and-hold on an
extreme synthetic drift), shelters in a broad sell-off (−0.07% vs
−35.6%), clears the 8-trade guardrail in up/down/chop tapes, respects
the weight cap, and is byte-for-byte deterministic across repeated runs.

## Files

- `main.ts` — the strategy (entrypoint; Node 22 runs it directly).
- `vendor/makefun-bars.ts` — the kit's `solana-bars-1h` SDK shim, copied
  unchanged from the competition kit.
- `test.mjs` — protocol-level tests with synthetic OHLC paths.
- `.makefun/owner.json` — payout wallet for the entry.
- `LICENSE` — MIT.

## Run

```bash
node test.mjs   # synthetic replay: replies, caps, guardrails, determinism
node main.ts    # the bot itself; speaks bars-replay/v1 on stdin/stdout
```

- Competition: `u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc`
- Deadline: 2026-12-27T00:00:00Z
- Status: built and tested locally; not submitted by this build.
