# Nazar paper-trading log

A forward test of two fixed rules on trading days the backtest never saw (from 2026-12-08). Rebuilt automatically after every close. **No real orders. Not investment advice.**

**Rule v1:** at 10:15 and 11:30 IST, if Nifty is above yesterday's close, buy the 5 highest-scoring stocks on Nazar's Bullish board; if below, short the 5 most negative on the Bearish board. Enter at the next 5-minute candle, exit at 15:20. Cost 0.06% per trade.

**Rule v2:** the same picks, with a stop 3 × the stock's 5-minute ATR away from the entry. If it is hit the trade exits there; otherwise at 15:20. On the 17 held-back backtest days it averaged +0.22% a trade against v1's +0.18%, with a smaller worst fall.

## Results so far

| | Days | Trades | Avg / trade | Win rate | Profit factor | Account growth | Worst fall | Edge (t) | Total at ₹1 lakh / trade |
|---|---|---|---|---|---|---|---|---|---|
| **v1: trade with Nifty** | 16 | 129 | -0.25% | 43% | 0.67 | -4.0% | -4.0% | -1.45 | ₹-32,130 |
| **v2: v1 + 3× ATR stop** | 16 | 129 | -0.18% | 42% | 0.69 | -2.9% | -3.2% | -1.31 | ₹-23,480 |
| All board picks (no filter) | 16 | 264 | -0.15% | 42% | 0.77 | -2.4% | -2.4% | -1.35 | ₹-40,330 |
| Backtest, 55 days (for reference) | 55 | 648 | +0.12% | 51% | 1.29 | +8.0% | -2.0% | +1.79 | ₹78,754 |

Edge (t) above about 2 means the result is unlikely to be luck. It needs a few months of days before it means much.

## Last sessions

| Date | Nifty at check | Rule trades | v1 avg | v2 avg | v2 stopped | All picks avg |
|---|---|---|---|---|---|---|
| 2026-12-30 | 10:15 +0.60%, 11:30 -0.09% | 8 | -0.37% | +0.17% | 4 | -0.19% |
| 2026-12-29 | 10:15 -0.10%, 11:30 -0.41% | 7 | -0.25% | -0.16% | 4 | -0.37% |
| 2026-12-28 | 10:15 -0.29%, 11:30 +0.31% | 8 | -0.74% | -0.69% | 3 | -0.54% |
| 2026-12-24 | 10:15 -0.63%, 11:30 -0.72% | 8 | +0.59% | +0.59% | 0 | -0.01% |
| 2026-12-23 | 10:15 -0.73%, 11:30 -0.83% | 9 | -0.32% | -0.12% | 3 | +0.34% |
| 2026-12-22 | 10:15 -0.55%, 11:30 -0.65% | 9 | -0.75% | -0.61% | 5 | -0.26% |
| 2026-12-21 | 10:15 -0.63%, 11:30 -0.54% | 8 | +0.84% | +0.84% | 0 | +0.10% |
| 2026-12-18 | 10:15 -0.09%, 11:30 +0.32% | 7 | +0.33% | +0.31% | 2 | +0.55% |
| 2026-12-17 | 10:15 -0.60%, 11:30 -0.42% | 8 | -1.61% | -0.99% | 5 | -0.73% |
| 2026-12-16 | 10:15 -0.59%, 11:30 -0.42% | 8 | -0.29% | -0.14% | 3 | -0.14% |
| 2026-12-15 | 10:15 -0.39%, 11:30 -0.14% | 9 | +0.33% | +0.19% | 2 | +0.13% |
| 2026-12-14 | 10:15 -0.02%, 11:30 -0.11% | 9 | +0.10% | +0.10% | 2 | -0.27% |
| 2026-12-11 | 10:15 -0.05%, 11:30 -0.21% | 8 | +0.55% | -0.93% | 6 | +0.78% |
| 2026-12-10 | 10:15 -0.23%, 11:30 -0.42% | 8 | -0.20% | -0.06% | 2 | -0.39% |
| 2026-12-09 | 10:15 +0.21%, 11:30 -0.09% | 7 | -1.02% | -0.39% | 3 | -0.59% |

Every trade is in [trades.jsonl](trades.jsonl), one line each, never edited.
