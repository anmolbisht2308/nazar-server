// Paper-trading log: a forward test of one fixed rule, on trading days the backtest never saw.
//
// Rule (v1, frozen on 2026-12-07):
//   At 10:15 and 11:30 IST, read Nazar's board using only 5-minute candles that had closed by then.
//   If Nifty is above yesterday's close: buy the 5 highest-scoring Bullish stocks.
//   If Nifty is below yesterday's close: short the 5 most negative Bearish stocks.
//   Enter at the next candle's open, exit at the 15:20 candle's close. One trade per stock per day.
//   Cost: 0.06% per round trip. The unfiltered board picks are logged too, for comparison.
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

const RULES = "v1";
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
};

const universe: { symbol: string }[] = JSON.parse(readFileSync(new URL("../src/data/universe.json", import.meta.url), "utf8")).stocks;
const secOfDay = (t: number) => (t + IST) % 86400;
const dateOf = (day: number) => new Date(day * 86400 * 1000).toISOString().slice(0, 10);
const hm = (s: string) => s.split(":").map(Number).reduce((h, m) => h * 3600 + m * 60);
const r2 = (x: number) => Math.round(x * 100) / 100;

function simulate(bars: Bar[], i0: number) {
  const entry = bars[i0].o;
  let exit = bars[bars.length - 1].c;
  for (let i = i0; i < bars.length; i++) {
    if (secOfDay(bars[i].t) > EXIT) { exit = bars[i - 1].c; break; }
    if (secOfDay(bars[i].t) === EXIT) { exit = bars[i].c; break; }
  }
  return { entry, exit };
}

const logged = new Set<string>();
if (existsSync(LOG)) for (const line of readFileSync(LOG, "utf8").split("\n").filter(Boolean)) logged.add((JSON.parse(line) as Trade).date);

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
const todo = days.filter((d) => dateOf(d) >= START && !logged.has(dateOf(d)) && data["^NSEI"].m5.some((b) => dayOf(b.t) === d && secOfDay(b.t) >= EXIT));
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
        const { entry, exit } = simulate(s.bars, s.i0);
        const gross = side === "long" ? (exit / entry - 1) * 100 : (1 - exit / entry) * 100;
        out.push({ date: dateOf(day), check: at, symbol: s.sym, side, score: s.a.score, entry: r2(entry), exit: r2(exit), retPct: r2(gross - COST), niftyPct, inRule, rules: RULES });
      }
    };
    const bulls = sigs.filter((s) => s.a.bias === "bullish").sort((p, q) => q.a.score - p.a.score).slice(0, PICKS);
    const bears = sigs.filter((s) => s.a.bias === "bearish").sort((p, q) => p.a.score - q.a.score).slice(0, PICKS);
    book(bulls, "long", niftyPct > 0);
    book(bears, "short", niftyPct < 0);
  }
  if (!out.length) continue;
  mkdirSync(DIR, { recursive: true });
  appendFileSync(LOG, out.map((t) => JSON.stringify(t)).join("\n") + "\n");
  const rule = out.filter((t) => t.inRule);
  console.log(`${dateOf(day)}: ${rule.length} rule trades, avg ${rule.length ? r2(rule.reduce((s, t) => s + t.retPct, 0) / rule.length) : 0}%`);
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
const ruleT = all.filter((t) => t.inRule);
const dates = [...new Set(all.map((t) => t.date))].sort().reverse();
const md = `# Nazar paper-trading log

A forward test of one fixed rule on trading days the backtest never saw (from ${START}). Rebuilt automatically after every close. **No real orders. Not investment advice.**

**Rule ${RULES}:** at 10:15 and 11:30 IST, if Nifty is above yesterday's close, buy the 5 highest-scoring stocks on Nazar's Bullish board; if below, short the 5 most negative on the Bearish board. Enter at the next 5-minute candle, exit at 15:20. Cost 0.06% per trade.

## Results so far

| | Days | Trades | Avg / trade | Win rate | Profit factor | Account growth | Worst fall | Edge (t) | Total at ₹1 lakh / trade |
|---|---|---|---|---|---|---|---|---|---|
${row("**Rule: trade with Nifty**", stats(ruleT))}
${row("All board picks (no filter)", stats(all))}
${row("Backtest, 55 days (for reference)", { days: 55, trades: 648, avg: 0.122, win: 51, pf: 1.29, equity: 8.0, maxDD: -2.0, t: 1.79, rupees: 78754 })}

Edge (t) above about 2 means the result is unlikely to be luck. It needs a few months of days before it means much.

## Last sessions

| Date | Nifty at check | Rule trades | Rule avg | All picks avg |
|---|---|---|---|---|
${dates.slice(0, 15).map((d) => {
  const ts = all.filter((t) => t.date === d);
  const rt = ts.filter((t) => t.inRule);
  const avg = (xs: Trade[]) => (xs.length ? f(xs.reduce((s, t) => s + t.retPct, 0) / xs.length) + "%" : "–");
  const nifty = [...new Set(ts.map((t) => `${t.check} ${f(t.niftyPct)}%`))].join(", ");
  return `| ${d} | ${nifty} | ${rt.length} | ${avg(rt)} | ${avg(ts)} |`;
}).join("\n") || "| – | – | 0 | – | – |"}

Every trade is in [trades.jsonl](trades.jsonl), one line each, never edited.
`;
mkdirSync(DIR, { recursive: true });
writeFileSync(DIR + "README.md", md);
console.log(`Log: ${all.length} trades over ${dates.length} sessions.`);
