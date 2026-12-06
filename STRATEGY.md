# Strategy: invested by default, guarded by trend

The score is final BTC × (1 − worst drawdown), so a deep drawdown is taxed twice: it cuts the equity that
compounds and it multiplies the final balance down. This bot is built around that arithmetic. It stays
invested by default — a three-day window gives no time to wait for a perfect entry — and spends its effort
on a guard that keeps the worst drawdown shallow without churning fees in sideways noise.

## How it decides

All decisions are per asset (ETH, SOL, RAY quoted in BTC), from that asset's closes only.

1. **Initial allocation.** On an asset's first line the bot buys a volatility-tilted share of total holdings:
   ETH 40%, SOL 30%, RAY 29% (99% invested, fills at the next step's opens). The tilt follows the assets'
   usual volatility order — ETH calmest, RAY wildest — so the noisiest asset cannot dominate the drawdown.
2. **Trend guard (exit).** While holding, two triggers watch for a broken trend:
   - a trailing stop: close 6% below the highest close since entry;
   - a slow-EMA break: close more than 1.2% under the 64-step EMA for 12 consecutive steps.
   The first trigger trims 20% of holdings (only when the position is over 22% of holdings); a further
   trigger exits the rest. The wide band plus 12-step confirmation is deliberate: the practice window's
   two flat days whipsawed tighter guards into dozens of fee-burning round trips.
3. **Re-entry.** While flat, the bot re-enters at 60% of holdings as soon as price is above a rising
   24-step EMA (EMA now above its value six steps ago, and above its value two steps ago) — fast
   enough to rejoin a resumed rally, slow enough to stay out of a falling knife. One crash guard
   sits in front of re-entry: a drop of more than 8% inside four steps in any asset locks every
   re-entry for 48 steps. A gap can jump clean through the trailing stop, and without the lockout
   the bot would buy the first green candle of a still-falling market, get stopped again, and burn
   the 0.3% fee on every whipsaw; the lockout plus the six-step rise requirement make it wait for
   a recovery that has actually held.
4. **Momentum add.** Once per holding, if 48-step momentum exceeds +3%, price is above the 24-step EMA,
   the position is under 48% of holdings and free BTC covers it, the bot adds 20%. This re-risks cash
   freed by an earlier trim into a confirmed winner.
5. **Bookkeeping.** The bot mirrors the ledger with the same integer arithmetic (0.3% fee, fills at the
   next candle's open, a missing candle rejects the order). Within a step a later asset's fill is not yet
   known when an earlier asset is decided, so buys are sent only when the spend fits the conservatively
   known BTC balance with a 2% margin — the ledger's sizing can then never reject them.

Signals use closes only (the widened high/low are never fill or mark prices). EMAs are seeded with the
first close and updated with the standard 2/(n+1) recursion. No randomness, no clock: two runs on the
same candles answer byte-for-byte the same.

## Parameters

| Parameter | Value | Role |
| --- | --- | --- |
| Initial weights ETH/SOL/RAY | 40 / 30 / 29 % | volatility-tilted full investment |
| Slow EMA / break band / confirm | 64 steps / 1.2% / 12 steps | confirmed trend-break exit |
| Trailing stop | 6% under post-entry peak | drawdown cap on fast reversals |
| Trim size / min position | 20% of holdings / 22% | first trigger de-risks, second exits |
| Re-entry EMA / size | 24 steps, rising over 6 / 60% | rejoin resumed uptrends |
| Crash lockout | >8% drop in 4 steps → 48 steps | no re-entry whipsaw after a gap |
| Momentum add | +3% over 48 steps, +20% once | re-risk freed cash into winners |

## Practice backtest (1–4 Dec 2026 window, 288 steps)

The practice window was flat for two days, then all three assets rallied 9–12% against BTC on day three.
Scored with a local replica of the ledger engine (verified against the kit baselines: hold = exactly
1,000,000,000,000 pBTC):

| Entry | Score (BTC) | Final BTC | Worst drawdown | Trades |
| --- | --- | --- | --- | --- |
| **This bot** | **1.0577** | 1.0814 | 2.20% | 3 |
| Buy-and-hold 33/33/33 | 1.0544 | 1.0809 | 2.45% | 3 |
| Buy-and-hold ETH only | 1.0689 | 1.0886 | 1.81% | 1 |
| Kit momentum baseline | 0.6209 | 0.7880 | 21.20% | 440 |
| Hold (no trades, no prize) | 1.0000 | 1.0000 | 0.00% | 0 |

In the practice rally the guard never fired — the bot simply held its initial allocation, which is the
point: protection that costs nothing when the trend is intact.

## Why it should survive a different final window

The final window (11–14 Dec) is unknowable, so the parameters were chosen for regime robustness, not
practice fit. Every neighboring parameter set tried (slow EMA 64–96, band 1.0–1.8%, confirm 10–20,
trailing stop 5.5–6.5%) scored within a few tenths of a percent on practice — there is no knife-edge.
Two stress replays of the same candles test the adverse regimes:

- **Mirrored prices** (every move inverted: a sustained alt-vs-BTC downtrend): this bot scores 0.9170
  (final 0.9628 BTC, drawdown 4.76%, 9 trades) against buy-and-hold's 0.8231 — the guard exits, waits,
  and re-enters instead of riding the decline.
- **Time-reversed prices** (rally first, then a hard fall): this bot scores 0.8987 (drawdown 5.74%)
  against buy-and-hold's 0.8263 — the trailing stop and confirmed break cap the give-back.

- **Crash gap** (an instant −18% gap at step 96, then the original shape): the gap jumps the
  trailing stop, so the drawdown itself is unavoidable — but the lockout stops the re-entry
  whipsaw that followed it. Score 0.6654 (final 0.8389 BTC, drawdown 20.69%, 13 trades) against
  0.6363 with 22 trades for the same bot without the lockout, and a 0.8923 gross for holding the
  basket through the gap before any drawdown penalty.
- **Sustained downtrend** (a −0.16%-per-step drift compounding to −37%): score 0.8735 (final
  0.9348 BTC, drawdown 6.56%, 11 trades) against 0.8662 without the lockout and a 0.6884 gross
  for holding the basket. The lockout never trips on the practice window, so the practice score
  is unchanged at 1.0577; on a mirrored-choppy window it costs about a point and a half
  (0.9268 against 0.9420) — the premium for not re-entering a falling knife.

Across 40 bootstrap windows resampled from the practice returns, the bot's median score is 1.040 BTC
with a worst case of 0.901, versus buy-and-hold's median 1.039 and worst case 0.909: comparable upside
capture, with the drawdown guard paying off precisely in the sustained-downtrend regimes the bootstrap
underrepresents. Trade counts stay in single digits to low teens in every regime, so the 0.3% fee never
compounds into the 20-point bleed that sank the kit's candle-momentum baseline.
