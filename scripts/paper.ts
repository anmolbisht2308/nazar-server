// Paper-trading log: a forward test of one fixed rule, on trading days the backtest never saw.
//
// Rule (v1, frozen on 2026-12-07):
//   At 10:15 and 11:30 IST, read Nazar's board using only 5-minute candles that had closed by then.
//   If Nifty is above yesterday's close: buy the 5 highest-scoring Bullish stocks.
//   If Nifty is below yesterday's close: short the 5 most negative Bearish stocks.
//   Enter at the next candle's open, exit at the 15:20 candle's close. One trade per stock per day.
//   Cost: 0.06% per round trip. The unfiltered board picks are logged too, for comparison.
//
// Rule v2 (added on 2026-12-08, logged beside v1 from the same date):
//   The same picks as v1, plus a stop 3 x the stock's 5-minute ATR from the entry. If a candle touches the
//   stop the trade exits there (or at that candle's open, if it gapped through). Otherwise exit at 15:20.
//   Chosen on 38 build days and checked on 17 held-back days in scripts/v2.ts.
//
// Runs once a day after the close (GitHub Actions). Each run fills in every finished session since
// START that isn't in the log yet, so a missed day is picked up next time. Nothing is ever rewritten.
//
//   node scripts/paper.ts
//
// Research only. No orders are placed. Not investment advice.
import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { analyze, dayOf, type Analysis, type Bar } from "../src/engine.ts";
import { fetchChart, pool } from "../src/yahoo.ts";

const RULES = ["v1", "v2"] as const;
const STOP_ATR = 3; // v2
const START = process.env.PAPER_START ?? "2026-12-08"; // first session after the backtest window: the log is out of sample
const CHECKS = ["10:15", "11:30"];
const COST = 0.06;
const PICKS = 5;
const EXIT = 15 * 3600 + 20 * 60;
const IST = 19800;
const DIR = process.env.PAPER_DIR ?? new URL("../paper/", import.meta.url).pathname; // overrides are for dry runs only
const LOG = DIR + "trades.jsonl";

type Trade = {
  date: string; check: string; symbol: string; side: "long" | "short"; score: number;
  entry: number; exit: number; retPct: number; niftyPct: number; inRule: boolean; rules: string;
  stop?: number; stopped?: boolean; // v2 only
};

const universe: { symbol: string }[] = JSON.parse(readFileSync(new URL("../src/data/universe.json", import.meta.url), "utf8")).stocks;
const secOfDay = (t: number) => (t + IST) % 86400;
const dateOf = (day: number) => new Date(day * 86400 * 1000).toISOString().slice(0, 10);
const hm = (s: string) => s.split(":").map(Number).reduce((h, m) => h * 3600 + m * 60);
const r2 = (x: number) => Math.round(x * 100) / 100;

/** Hold from the next candle's open to 15:20. With a stop, a candle that touches it exits there, or at its
 *  open if it gapped through. The stop is checked before the 15:20 close, so the worse outcome is assumed. */
function simulate(bars: Bar[], i0: number, side: 1 | -1, stop?: number) {
  const entry = bars[i0].o;
  for (let i = i0; i < bars.length; i++) {
    const b = bars[i];
    if (secOfDay(b.t) > EXIT) return { entry, exit: bars[i - 1].c, stopped: false };
    if (stop != null && (side === 1 ? b.l <= stop : b.h >= stop)) return { entry, exit: side === 1 ? Math.min(stop, b.o) : Math.max(stop, b.o), stopped: true };
    if (secOfDay(b.t) === EXIT) return { entry, exit: b.c, stopped: false };
  }
  return { entry, exit: bars[bars.length - 1].c, stopped: false };
}

const logged = new Set<string>(); // "v1:2026-12-08"
if (existsSync(LOG)) for (const line of readFileSync(LOG, "utf8").split("\n").filter(Boolean)) {
  const t = JSON.parse(line) as Trade;
  logged.add(`${t.rules}:${t.date}`);
}
const missing = (date: string) => RULES.filter((r) => !logged.has(`${r}:${date}`));

// Data: a month of 5-minute candles (enough history for the engine) and a year of daily candles.
const data: Record<string, { m5: Bar[]; d1: Bar[] }> = {};
let failed = 0;
await pool([...universe.map((u) => u.symbol), "^NSEI"], 6, async (sym) => {
  try {
    const [m5, d1] = await Promise.all([fetchChart(sym, "5m", "1mo"), fetchChart(sym, "1d", "1y")]);
    data[sym] = { m5: m5.bars, d1: d1.bars };
  } catch {
    failed++;
  }
});
if (!data["^NSEI"] || failed > universe.length * 0.1) {
  console.error(`Price source failed for ${failed} symbols: not logging, the next run will retry.`);
  process.exit(1);
}

const days = [...new Set(data["^NSEI"].m5.map((b) => dayOf(b.t)))].sort((a, b) => a - b);
const todo = days.filter((d) => dateOf(d) >= START && missing(dateOf(d)).length && data["^NSEI"].m5.some((b) => dayOf(b.t) === d && secOfDay(b.t) >= EXIT));
if (!todo.length) console.log("Nothing new to log.");

for (const day of todo) {
  const out: Trade[] = [];
  const taken = new Set<string>();
  for (const at of CHECKS) {
    const cut = hm(at);
    const start = days[Math.max(0, days.indexOf(day) - 4)];
    const sigs: { sym: string; a: Analysis; bars: Bar[]; i0: number }[] = [];
    for (const { symbol } of universe) {
      const d = data[symbol];
      if (!d) continue;
      const seen = d.m5.filter((b) => dayOf(b.t) >= start && (dayOf(b.t) < day || (dayOf(b.t) === day && secOfDay(b.t) + 300 <= cut)));
      const today = d.m5.filter((b) => dayOf(b.t) === day);
      const i0 = today.findIndex((b) => secOfDay(b.t) >= cut);
      if (i0 < 0 || seen.length < 40 || dayOf(seen[seen.length - 1].t) !== day) continue;
      const a = analyze(seen, d.d1.filter((b) => dayOf(b.t) <= day));
      if (a) sigs.push({ sym: symbol, a, bars: today, i0 });
    }
    const n = data["^NSEI"];
    const nNow = n.m5.filter((b) => dayOf(b.t) === day && secOfDay(b.t) + 300 <= cut).at(-1)?.c;
    const nPrev = n.d1.filter((b) => dayOf(b.t) < day).at(-1)?.c;
    if (!nNow || !nPrev || !sigs.length) continue;
    const niftyPct = r2((nNow / nPrev - 1) * 100);

    const book = (list: typeof sigs, side: "long" | "short", inRule: boolean) => {
      for (const s of list) {
        if (taken.has(`${side}:${s.sym}`)) continue;
        taken.add(`${side}:${s.sym}`);
        const dir = side === "long" ? 1 : -1;
        const base = { date: dateOf(day), check: at, symbol: s.sym, side, score: s.a.score, niftyPct, inRule };
        const ret = (entry: number, exit: number) => r2(((exit / entry - 1) * 100 * dir) - COST);
        const v1 = simulate(s.bars, s.i0, dir);
        out.push({ ...base, entry: r2(v1.entry), exit: r2(v1.exit), retPct: ret(v1.entry, v1.exit), rules: "v1" });
        const stop = s.bars[s.i0].o - dir * STOP_ATR * s.a.atr5;
        const v2 = simulate(s.bars, s.i0, dir, stop);
        out.push({ ...base, entry: r2(v2.entry), exit: r2(v2.exit), retPct: ret(v2.entry, v2.exit), rules: "v2", stop: r2(stop), stopped: v2.stopped });
      }
    };
    const bulls = sigs.filter((s) => s.a.bias === "bullish").sort((p, q) => q.a.score - p.a.score).slice(0, PICKS);
    const bears = sigs.filter((s) => s.a.bias === "bearish").sort((p, q) => p.a.score - q.a.score).slice(0, PICKS);
    book(bulls, "long", niftyPct > 0);
    book(bears, "short", niftyPct < 0);
  }
  const need = missing(dateOf(day));
  const add = out.filter((t) => (need as string[]).includes(t.rules));
  if (!add.length) continue;
  mkdirSync(DIR, { recursive: true });
  appendFileSync(LOG, add.map((t) => JSON.stringify(t)).join("\n") + "\n");
  for (const r of need) {
    const rule = add.filter((t) => t.inRule && t.rules === r);
    console.log(`${dateOf(day)} ${r}: ${rule.length} rule trades, avg ${rule.length ? r2(rule.reduce((s, t) => s + t.retPct, 0) / rule.length) : 0}%`);
  }
}

/* ── Summary: paper/README.md, rebuilt from the whole log every run ─── */
const all: Trade[] = existsSync(LOG) ? readFileSync(LOG, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
const stats = (ts: Trade[]) => {
  const byDay = new Map<string, number[]>();
  for (const t of ts) byDay.set(t.date, [...(byDay.get(t.date) ?? []), t.retPct]);
  const dm = [...byDay.values()].map((v) => v.reduce((s, x) => s + x, 0) / v.length);
  const mean = dm.length ? dm.reduce((s, x) => s + x, 0) / dm.length : 0;
  const sd = dm.length > 1 ? Math.sqrt(dm.reduce((s, x) => s + (x - mean) ** 2, 0) / (dm.length - 1)) : 0;
  let eq = 1, peak = 1, dd = 0;
  for (const d of [...byDay.keys()].sort()) {
    const v = byDay.get(d)!;
    eq *= 1 + v.reduce((s, x) => s + x, 0) / v.length / 100;
    peak = Math.max(peak, eq);
    dd = Math.min(dd, eq / peak - 1);
  }
  const wins = ts.filter((t) => t.retPct > 0);
  const gw = wins.reduce((s, t) => s + t.retPct, 0);
  const gl = -ts.filter((t) => t.retPct <= 0).reduce((s, t) => s + t.retPct, 0);
  return {
    days: byDay.size, trades: ts.length,
    avg: ts.length ? ts.reduce((s, t) => s + t.retPct, 0) / ts.length : 0,
    win: ts.length ? (wins.length / ts.length) * 100 : 0,
    pf: gl ? gw / gl : 0, equity: (eq - 1) * 100, maxDD: dd * 100,
    t: sd > 0 ? mean / (sd / Math.sqrt(dm.length)) : 0,
    rupees: ts.reduce((s, t) => s + t.retPct, 0) * 1000,
  };
};
const f = (x: number, d = 2) => `${x >= 0 ? "+" : ""}${x.toFixed(d)}`;
const row = (name: string, s: ReturnType<typeof stats>) =>
  `| ${name} | ${s.days} | ${s.trades} | ${f(s.avg)}% | ${s.win.toFixed(0)}% | ${s.pf.toFixed(2)} | ${f(s.equity, 1)}% | ${s.maxDD.toFixed(1)}% | ${f(s.t)} | ₹${Math.round(s.rupees).toLocaleString("en-IN")} |`;
const v1 = all.filter((t) => (t.rules ?? "v1") === "v1");
const v2 = all.filter((t) => t.rules === "v2");
const ruleT = v1.filter((t) => t.inRule);
const ruleT2 = v2.filter((t) => t.inRule);
const dates = [...new Set(all.map((t) => t.date))].sort().reverse();
const md = `# Nazar paper-trading log

A forward test of two fixed rules on trading days the backtest never saw (from ${START}). Rebuilt automatically after every close. **No real orders. Not investment advice.**

**Rule v1:** at 10:15 and 11:30 IST, if Nifty is above yesterday's close, buy the 5 highest-scoring stocks on Nazar's Bullish board; if below, short the 5 most negative on the Bearish board. Enter at the next 5-minute candle, exit at 15:20. Cost 0.06% per trade.

**Rule v2:** the same picks, with a stop 3 × the stock's 5-minute ATR away from the entry. If it is hit the trade exits there; otherwise at 15:20. On the 17 held-back backtest days it averaged +0.22% a trade against v1's +0.18%, with a smaller worst fall.

## Results so far

| | Days | Trades | Avg / trade | Win rate | Profit factor | Account growth | Worst fall | Edge (t) | Total at ₹1 lakh / trade |
|---|---|---|---|---|---|---|---|---|---|
${row("**v1: trade with Nifty**", stats(ruleT))}
${row("**v2: v1 + 3× ATR stop**", stats(ruleT2))}
${row("All board picks (no filter)", stats(v1))}
${row("Backtest, 55 days (for reference)", { days: 55, trades: 648, avg: 0.122, win: 51, pf: 1.29, equity: 8.0, maxDD: -2.0, t: 1.79, rupees: 78754 })}

Edge (t) above about 2 means the result is unlikely to be luck. It needs a few months of days before it means much.

## Last sessions

| Date | Nifty at check | Rule trades | v1 avg | v2 avg | v2 stopped | All picks avg |
|---|---|---|---|---|---|---|
${dates.slice(0, 15).map((d) => {
  const ts = v1.filter((t) => t.date === d);
  const rt = ts.filter((t) => t.inRule);
  const rt2 = v2.filter((t) => t.date === d && t.inRule);
  const avg = (xs: Trade[]) => (xs.length ? f(xs.reduce((s, t) => s + t.retPct, 0) / xs.length) + "%" : "–");
  const nifty = [...new Set(ts.map((t) => `${t.check} ${f(t.niftyPct)}%`))].join(", ");
  return `| ${d} | ${nifty} | ${rt.length} | ${avg(rt)} | ${avg(rt2)} | ${rt2.filter((t) => t.stopped).length} | ${avg(ts)} |`;
}).join("\n") || "| – | – | 0 | – | – | – | – |"}

Every trade is in [trades.jsonl](trades.jsonl), one line each, never edited.
`;
mkdirSync(DIR, { recursive: true });
writeFileSync(DIR + "README.md", md);
console.log(`Log: ${v1.length} v1 and ${v2.length} v2 trades over ${dates.length} sessions.`);
