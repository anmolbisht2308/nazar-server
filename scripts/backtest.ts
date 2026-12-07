// Backtest: replay Nazar's own engine over the last ~60 days of 5-minute candles, as if a trader had
// checked the board at fixed times each day and acted on its signals. No look-ahead: each decision sees
// only candles that had closed by then. Every trade is intraday and closes by 15:20 at the latest.
//
//   node scripts/backtest.ts            (fetches data, caches it in BACKTEST_CACHE or ./.backtest-cache.json)
//
// Research only. Not investment advice.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { analyze, dayOf, type Analysis, type Bar } from "../src/engine.ts";
import { fetchChart, pool } from "../src/yahoo.ts";

const CACHE = process.env.BACKTEST_CACHE ?? new URL("../.backtest-cache.json", import.meta.url).pathname;
const COST = 0.06; // % per round trip: brokerage, STT, exchange charges and a little slippage, intraday
const CHECKS = ["10:15", "11:30", "13:00", "14:00"]; // IST times the board is read
const EXIT = 15 * 3600 + 20 * 60; // last exit: the 15:20 candle's close
const IST = 19800;

type Stock = { symbol: string; industry: string };
const universe: Stock[] = JSON.parse(readFileSync(new URL("../src/data/universe.json", import.meta.url), "utf8")).stocks;

type Data = Record<string, { m5: Bar[]; d1: Bar[] }>;
async function load(): Promise<Data> {
  if (existsSync(CACHE)) {
    const cached: Data = JSON.parse(readFileSync(CACHE, "utf8"));
    if (!cached["^NSEI"]) {
      const [m5, d1] = await Promise.all([fetchChart("^NSEI", "5m", "60d"), fetchChart("^NSEI", "1d", "1y")]);
      cached["^NSEI"] = { m5: m5.bars, d1: d1.bars };
      writeFileSync(CACHE, JSON.stringify(cached));
    }
    return cached;
  }
  const out: Data = {};
  let done = 0;
  await pool(universe, 6, async (s) => {
    try {
      const [m5, d1] = await Promise.all([fetchChart(s.symbol, "5m", "60d"), fetchChart(s.symbol, "1d", "1y")]);
      out[s.symbol] = { m5: m5.bars, d1: d1.bars };
    } catch (e) {
      console.error(s.symbol, (e as Error).message);
    }
    if (++done % 40 === 0) console.error(`fetched ${done}/${universe.length}`);
  });
  writeFileSync(CACHE, JSON.stringify(out));
  return out;
}

const secOfDay = (t: number) => (t + IST) % 86400;
const hm = (s: string) => {
  const [h, m] = s.split(":").map(Number);
  return h * 3600 + m * 60;
};

/** The market's direction when the decision was made: Nifty against yesterday's close and against today's open, and breadth. */
type Regime = { nChg: number; nOpen: number; breadth: number };
type Trade = { strat: string; sym: string; day: number; at: string; side: 1 | -1; entry: number; exit: number; ret: number; reason: "target" | "stop" | "close"; r?: number; rg: Regime };

/** Walk forward from the entry candle; stop first if a candle touches both (the cautious assumption). */
function simulate(bars: Bar[], i0: number, side: 1 | -1, stop: number | null, target: number | null) {
  const entry = bars[i0].o;
  for (let i = i0; i < bars.length; i++) {
    const b = bars[i];
    if (secOfDay(b.t) > EXIT) return { entry, exit: bars[i - 1].c, reason: "close" as const };
    if (stop != null && (side === 1 ? b.l <= stop : b.h >= stop)) return { entry, exit: stop, reason: "stop" as const };
    if (target != null && (side === 1 ? b.h >= target : b.l <= target)) return { entry, exit: target, reason: "target" as const };
    if (secOfDay(b.t) === EXIT) return { entry, exit: b.c, reason: "close" as const };
  }
  return { entry, exit: bars[bars.length - 1].c, reason: "close" as const };
}

const data = await load();
const days = [...new Set(Object.values(data).flatMap((d) => d.m5.map((b) => dayOf(b.t))))].sort((a, b) => a - b);
const testDays = days.slice(5); // the first few sessions only warm the engine up
console.error(`${Object.keys(data).length} stocks, ${testDays.length} test sessions`);

const trades: Trade[] = [];
const baseline: { day: number; at: string; ret: number }[] = [];

for (const day of testDays) {
  const taken = new Set<string>(); // one trade per stock per strategy per day
  for (const at of CHECKS) {
    const cut = hm(at);
    const signals: { sym: string; a: Analysis; bars: Bar[]; i0: number }[] = [];
    for (const s of universe) {
      const d = data[s.symbol];
      if (!d) continue;
      // Candles of the last 5 sessions that had closed by the check time.
      const start = days[Math.max(0, days.indexOf(day) - 4)];
      const seen = d.m5.filter((b) => dayOf(b.t) >= start && (dayOf(b.t) < day || (dayOf(b.t) === day && secOfDay(b.t) + 300 <= cut)));
      const today = d.m5.filter((b) => dayOf(b.t) === day);
      const i0 = today.findIndex((b) => secOfDay(b.t) >= cut);
      if (i0 < 0 || seen.length < 40 || dayOf(seen[seen.length - 1].t) !== day) continue;
      const a = analyze(seen, d.d1.filter((b) => dayOf(b.t) <= day));
      if (a) signals.push({ sym: s.symbol, a, bars: today, i0 });
    }
    if (!signals.length) continue;

    // Market direction at the check time, from candles already closed.
    const nifty = data["^NSEI"];
    const nToday = nifty ? nifty.m5.filter((b) => dayOf(b.t) === day && secOfDay(b.t) + 300 <= cut) : [];
    const nPrev = nifty ? nifty.d1.filter((b) => dayOf(b.t) < day).at(-1)?.c : undefined;
    const nNow = nToday.at(-1)?.c;
    const rg: Regime = {
      nChg: nNow && nPrev ? (nNow / nPrev - 1) * 100 : NaN,
      nOpen: nNow && nToday[0] ? (nNow / nToday[0].o - 1) * 100 : NaN,
      breadth: signals.filter((x) => x.a.chgPct > 0).length / signals.length,
    };

    // Baseline: what simply buying every stock at this time and selling at 15:20 did.
    const all = signals.map(({ bars, i0 }) => simulate(bars, i0, 1, null, null)).map((x) => (x.exit / x.entry - 1) * 100);
    baseline.push({ day, at, ret: all.reduce((s, x) => s + x, 0) / all.length });

    const take = (strat: string, sym: string, a: Analysis, bars: Bar[], i0: number, side: 1 | -1, stop: number | null, target: number | null) => {
      const key = `${strat}:${sym}`;
      if (taken.has(key)) return;
      taken.add(key);
      const x = simulate(bars, i0, side, stop, target);
      const gross = side === 1 ? (x.exit / x.entry - 1) * 100 : (1 - x.exit / x.entry) * 100;
      const risk = stop != null ? Math.abs(x.entry - stop) / x.entry * 100 : null;
      trades.push({ strat, sym, day, at, side, entry: x.entry, exit: x.exit, ret: gross - COST, reason: x.reason, r: risk ? gross / risk : undefined, rg });
    };

    // 1. Top of the Bullish board: the 5 highest scores, held to 15:20.
    signals.filter((s) => s.a.bias === "bullish").sort((p, q) => q.a.score - p.a.score).slice(0, 5)
      .forEach((s) => take("Bullish top 5 (long, hold to close)", s.sym, s.a, s.bars, s.i0, 1, null, null));
    // 2. Top of the Bearish board, shorted.
    signals.filter((s) => s.a.bias === "bearish").sort((p, q) => p.a.score - q.a.score).slice(0, 5)
      .forEach((s) => take("Bearish top 5 (short, hold to close)", s.sym, s.a, s.bars, s.i0, -1, null, null));
    for (const s of signals) {
      const { a } = s;
      const atr = a.atr5;
      // 3. Pullback into a bullish order block while the bias is bullish: stop under the block, target the buy-side liquidity.
      if (a.bias === "bullish" && a.ob?.kind === "bull" && a.tags.includes("At order block")) {
        const stop = a.ob.bottom - 0.1 * atr;
        const target = a.liquidityAbove?.price ?? a.ltp + 2 * (a.ltp - stop);
        take("Order block pullback (long)", s.sym, a, s.bars, s.i0, 1, stop, target);
      }
      if (a.bias === "bearish" && a.ob?.kind === "bear" && a.tags.includes("At order block")) {
        const stop = a.ob.top + 0.1 * atr;
        const target = a.liquidityBelow?.price ?? a.ltp - 2 * (stop - a.ltp);
        take("Order block pullback (short)", s.sym, a, s.bars, s.i0, -1, stop, target);
      }
      // 4. Sweep reversal: sell-side liquidity taken and reclaimed, go long to VWAP / liquidity above.
      if (a.sweep?.side === "sell" && a.bias !== "bearish") {
        const stop = a.sweep.price - 0.5 * atr;
        const target = a.vwap > a.ltp + 0.3 * atr ? a.vwap : a.liquidityAbove?.price ?? a.ltp + 2 * (a.ltp - stop);
        if (target > a.ltp && stop < a.ltp) take("Sweep reversal (long)", s.sym, a, s.bars, s.i0, 1, stop, target);
      }
      if (a.sweep?.side === "buy" && a.bias !== "bullish") {
        const stop = a.sweep.price + 0.5 * atr;
        const target = a.vwap < a.ltp - 0.3 * atr ? a.vwap : a.liquidityBelow?.price ?? a.ltp - 2 * (stop - a.ltp);
        if (target < a.ltp && stop > a.ltp) take("Sweep reversal (short)", s.sym, a, s.bars, s.i0, -1, stop, target);
      }
      // 5. Bullish bias sitting in an open bullish fair value gap.
      const g = a.fvgs.find((x) => x.kind === "bull" && x.size >= 0.6 && a.ltp >= x.bottom && a.ltp <= x.top + 0.1 * atr);
      if (a.bias === "bullish" && g) {
        const stop = g.bottom - 0.2 * atr;
        const target = a.liquidityAbove?.price ?? a.ltp + 2 * (a.ltp - stop);
        take("FVG fill (long)", s.sym, a, s.bars, s.i0, 1, stop, target);
      }
    }
  }
}

/* ── Report ─────────────────────────────────────────────────────────── */
const fmt = (x: number, d = 2) => (x >= 0 ? "+" : "") + x.toFixed(d);
const stats = (ts: Trade[]) => {
  const n = ts.length;
  const wins = ts.filter((t) => t.ret > 0);
  const losses = ts.filter((t) => t.ret <= 0);
  const gw = wins.reduce((s, t) => s + t.ret, 0);
  const gl = -losses.reduce((s, t) => s + t.ret, 0);
  const avg = n ? ts.reduce((s, t) => s + t.ret, 0) / n : 0;
  const rs = ts.filter((t) => t.r != null).map((t) => t.r!);
  // Equity: equal money in every trade of the day, days compounded.
  const byDay = new Map<number, number[]>();
  for (const t of ts) byDay.set(t.day, [...(byDay.get(t.day) ?? []), t.ret]);
  let eq = 1, peak = 1, dd = 0;
  for (const d of [...byDay.keys()].sort((a, b) => a - b)) {
    const r = byDay.get(d)!;
    eq *= 1 + r.reduce((s, x) => s + x, 0) / r.length / 100;
    peak = Math.max(peak, eq);
    dd = Math.min(dd, eq / peak - 1);
  }
  return {
    trades: n, winRate: n ? (wins.length / n) * 100 : 0, avg, avgWin: wins.length ? gw / wins.length : 0, avgLoss: losses.length ? -gl / losses.length : 0,
    pf: gl ? gw / gl : Infinity, avgR: rs.length ? rs.reduce((s, x) => s + x, 0) / rs.length : null,
    stops: ts.filter((t) => t.reason === "stop").length, targets: ts.filter((t) => t.reason === "target").length,
    equity: (eq - 1) * 100, maxDD: dd * 100, days: byDay.size,
  };
};

const strats = [...new Set(trades.map((t) => t.strat))];
const report = {
  sessions: testDays.length,
  from: new Date(testDays[0] * 86400 * 1000).toISOString().slice(0, 10),
  to: new Date(testDays[testDays.length - 1] * 86400 * 1000).toISOString().slice(0, 10),
  costPct: COST,
  baseline: { avg: baseline.reduce((s, b) => s + b.ret, 0) / (baseline.length || 1), n: baseline.length },
  strategies: Object.fromEntries(strats.map((s) => [s, stats(trades.filter((t) => t.strat === s))])),
  byCheck: Object.fromEntries(strats.map((s) => [s, Object.fromEntries(CHECKS.map((c) => [c, stats(trades.filter((t) => t.strat === s && t.at === c))]))])),
  lastDay: trades.filter((t) => t.day === testDays[testDays.length - 1]).map((t) => ({ ...t, ret: +t.ret.toFixed(2) })),
  trades: trades.map((t) => ({ s: t.strat, sym: t.sym, day: t.day, at: t.at, side: t.side, entry: t.entry, exit: t.exit, ret: +t.ret.toFixed(3), why: t.reason, rg: t.rg })),
  baselineByCheck: baseline,
};

console.log(`\nNazar backtest · ${report.from} to ${report.to} · ${report.sessions} sessions · cost ${COST}% per trade\n`);
console.log(`Baseline (buy every stock at the check time, sell 15:20): ${fmt(report.baseline.avg)}% per trade\n`);
for (const s of strats) {
  const x = report.strategies[s];
  console.log(`${s}\n  trades ${x.trades} · win ${x.winRate.toFixed(0)}% · avg ${fmt(x.avg)}% (win ${fmt(x.avgWin)} / loss ${fmt(x.avgLoss)}) · PF ${x.pf.toFixed(2)}${x.avgR != null ? ` · avg R ${fmt(x.avgR)}` : ""} · stops ${x.stops} targets ${x.targets} · equity ${fmt(x.equity, 1)}% · max DD ${x.maxDD.toFixed(1)}%`);
}
writeFileSync(CACHE.replace(/\.json$/, "-report.json"), JSON.stringify(report, null, 1));
