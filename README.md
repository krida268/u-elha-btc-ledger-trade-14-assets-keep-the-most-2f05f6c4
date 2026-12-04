# BTC Ledger: Trade 14 Assets, Keep the Most BTC

[![make.fun · u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![rank](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/krida268/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/rank.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![reward](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/krida268/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/reward.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)

A trading bot for make.fun's BTC Ledger bounty. It starts with 1 BTC of paper money, trades ETH, SOL and
RAY against BTC on 15-minute candles (0.3% fee, fills at the next open), and is scored on final BTC ×
(1 − worst drawdown).

The bot invests by default in a volatility-tilted allocation (ETH 40%, SOL 30%, RAY 29%) and guards it
with a slow trend filter: a 6% trailing stop and a confirmed 64-step EMA break trim, then exit, a broken
position; a rising 24-step EMA re-enters it. See [STRATEGY.md](STRATEGY.md) for the full decision rules,
parameters and practice-window backtests.

Run it with `node main.ts` (Node 22, no dependencies): it reads one candle JSON per line on stdin and
answers one decision JSON per line on stdout.

Join make.fun: https://make.fun/r/enzt809f
