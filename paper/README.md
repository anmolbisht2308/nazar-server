# Nazar paper-trading log

A forward test of two fixed rules on trading days the backtest never saw (from 2026-12-08). Rebuilt automatically after every close. **No real orders. Not investment advice.**

**Rule v1:** at 10:15 and 11:30 IST, if Nifty is above yesterday's close, buy the 5 highest-scoring stocks on Nazar's Bullish board; if below, short the 5 most negative on the Bearish board. Enter at the next 5-minute candle, exit at 15:20. Cost 0.06% per trade.

**Rule v2:** the same picks, with a stop 3 × the stock's 5-minute ATR away from the entry. If it is hit the trade exits there; otherwise at 15:20. On the 17 held-back backtest days it averaged +0.22% a trade against v1's +0.18%, with a smaller worst fall.

## Results so far

| | Days | Trades | Avg / trade | Win rate | Profit factor | Account growth | Worst fall | Edge (t) | Total at ₹1 lakh / trade |
|---|---|---|---|---|---|---|---|---|---|
| **v1: trade with Nifty** | 2 | 15 | -1.14% | 27% | 0.18 | -2.3% | -2.3% | -9.62 | ₹-17,120 |
| **v2: v1 + 3× ATR stop** | 2 | 15 | -0.71% | 27% | 0.26 | -1.4% | -1.4% | -2.32 | ₹-10,710 |
| All board picks (no filter) | 2 | 31 | -0.73% | 39% | 0.23 | -1.4% | -1.4% | -5.57 | ₹-22,490 |
| Backtest, 55 days (for reference) | 55 | 648 | +0.12% | 51% | 1.29 | +8.0% | -2.0% | +1.79 | ₹78,754 |

Edge (t) above about 2 means the result is unlikely to be luck. It needs a few months of days before it means much.

## Last sessions

| Date | Nifty at check | Rule trades | v1 avg | v2 avg | v2 stopped | All picks avg |
|---|---|---|---|---|---|---|
| 2026-12-09 | 10:15 +0.21%, 11:30 -0.09% | 7 | -1.02% | -0.39% | 3 | -0.59% |
| 2026-12-08 | 10:15 +0.33%, 11:30 +0.80% | 8 | -1.25% | -0.99% | 5 | -0.84% |

Every trade is in [trades.jsonl](trades.jsonl), one line each, never edited.
