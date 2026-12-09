# Nazar API

Live order blocks, liquidity pools and a strength ranking for every NSE F&O stock (218 at the last build). Frontend: [nazar-frontend](https://github.com/anmolbisht2308/nazar-frontend).

Node 22.18+ runs the TypeScript directly. There are no runtime dependencies and no build step.

```bash
npm run dev                  # http://localhost:3700, rescans every 30 s while the market is open
npm start
npm run universe             # refresh the F&O list and sectors from NSE's public files
```

## Endpoints

| Endpoint | What it returns |
|---|---|
| `GET /api/board` | Every stock with score, bias (bullish / bearish / choppy), tags, order block, support / resistance and liquidity; plus sector flow, breadth and Nifty / Bank Nifty / VIX |
| `GET /api/stock/:symbol?tf=5m\|15m\|1h\|1d` | Candles, today's VWAP and the full analysis (zones, liquidity pools, sweep, reading inputs) |
| `GET /api/funds/search?q=` | Mutual fund search over AMFI's scheme list (Growth option, Direct and Regular) |
| `GET /api/funds/compare?a=&b=` | Two funds by AMFI code: NAV, returns (1M–10Y), volatility, worst fall, expense ratio, fund size, managers, growth of ₹10,000, and stock holdings where available |
| `GET /health` | `{ ok: true }` |

`WEB_ORIGIN` is a comma-separated list of the browser origins allowed by CORS.

## Rules (`src/engine.ts`)

All rules run on 5-minute candles from the last 5 sessions.

| Thing | Rule |
|---|---|
| Bullish order block | The last down candle before a move that closes at least 1 ATR above its high and above the 10-candle high (a break of structure). It dies when a candle closes below it. Bearish is the mirror. |
| Liquidity | Unswept 3-bar swing highs and lows, equal highs and lows (within 0.12 ATR), and the previous day's high and low |
| Sweep | In the last 6 candles, a wick through a resting level that closes back inside |
| Score | Today's move in daily ATRs (±40), side of VWAP (±15), 5m EMA trend (±10), last break of structure (±10), position in the day's range (±10), and a recent sweep (±8). This is scaled by relative volume, damped on a choppy path, and soft-capped with tanh. Above +30 is bullish, below −30 is bearish. |

## Data

- Yahoo Finance's public chart endpoint. It is free and live for NSE, but unofficial. Use the short `Mozilla/5.0` user agent: a full browser user agent gets HTTP 429.
- To swap in a broker feed (Upstox, Angel One, Fyers), change only `src/yahoo.ts`.
- Showing live exchange data to paying users needs an NSE data licence.

## Mutual fund data (`src/funds.ts`, `src/holdings.ts`, `src/xlsx.ts`)

All free and public:

- **Scheme list:** AMFI's daily `NAVAll.txt`, cached 12 hours.
- **NAV history:** mfapi.in.
- **Expense ratio, AUM, managers, risk label:** Kuvera's public fund data (via mf.captnemo.in), by ISIN.
- **Holdings:** Kuvera's public portfolio data (`api.kuvera.in/mf/api/v5/fund_portfolio_holdings/<code>.json`) for every AMC, with ISIN, NSE ticker, sector and % of AUM, cached 12 hours. Both funds in a comparison share one portfolio month and one set of sector labels. Kuvera's terms restrict reuse of its data; this is accepted for a free, noindex, personal-use tool.
- **Fallback holdings:** the AMCs' own SEBI monthly files where robots.txt allows fetching them: SBI and PPFAS. `src/xlsx.ts` is a dependency-free .xlsx reader; NSE symbols for these come from NSE's `EQUITY_L.csv`.

## Deploy

```bash
PROJECT_ID=nukkad-city WEB_ORIGIN=https://nazar.anmolbisht.com ./deploy/gcp.sh
```

The deploy is Cloud Run in asia-south1 and stays inside the free tier:

- scales to zero, with at most one instance
- CPU is billed only while a request is being answered
- the board refreshes when a request finds it stale, so the first visit after idle waits about 15 seconds

## Backtest and paper-trading log

- `node scripts/backtest.ts` replays the engine over the last ~60 days of 5-minute candles (no look-ahead) and prints results per strategy.
- `node scripts/v2.ts` tests exit and risk rules: chosen on the first 70% of days, judged on the last 30%.
- `node scripts/paper.ts` is a forward test of two frozen rules. v1 trades the Bullish / Bearish board only in Nifty's direction, at 10:15 and 11:30, out by 15:20. v2 is the same with a stop 3 × the 5-minute ATR away. A GitHub Action runs it after every close and commits the trades to [`paper/`](paper/README.md).

Research only: no orders are placed and nothing here is investment advice.
