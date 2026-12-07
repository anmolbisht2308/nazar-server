// v2 candidates for the paper-trading rule: better exits and risk limits, tested honestly.
//
// Base (v1): at 10:15 and 11:30, trade the top 5 of the Bullish board when Nifty is above yesterday's
// close, the top 5 of the Bearish board when below; out at 15:20.
//
// Declared up front, before any result was seen:
//   Exits  X1 stop 1.5 ATR · X2 stop 3 ATR · X3 stop 3 ATR + breakeven at 1R + trail 3 ATR
//          X4 = X3 + half off at the next liquidity level · X5 = X3 + time stop (90 min without +0.5R)
//   Picks  P1 at most 2 stocks per sector · P2 skip stocks already moved more than 2x a normal day
//   Pick   the exit with the best average trade on the BUILD days becomes v2's exit; v2 = that + P1 + P2.
//   Judge  only on the HELD-BACK days (the last 30% of sessions), never used for choosing.
//
//   BACKTEST_CACHE=<cache.json from backtest.ts> node scripts/v2.ts
import { readFileSync } from "node:fs";
import { analyze, dayOf, type Analysis, type Bar } from "../src/engine.ts";

const CACHE = process.env.BACKTEST_CACHE ?? new URL("../.backtest-cache.json", import.meta.url).pathname;
const CHECKS = ["10:15", "11:30"];
const EXIT = 15 * 3600 + 20 * 60;
const IST = 19800;
const BUILD_SHARE = 0.7;

type Stock = { symbol: string; industry: string };
const universe: Stock[] = JSON.parse(readFileSync(new URL("../src/data/universe.json", import.meta.url), "utf8")).stocks;
const data: Record<string, { m5: Bar[]; d1: Bar[] }> = JSON.parse(readFileSync(CACHE, "utf8"));
const secOfDay = (t: number) => (t + IST) % 86400;
const hm = (s: string) => s.split(":").map(Number).reduce((h, m) => h * 3600 + m * 60);

type Exit = { stopAtr?: number; breakeven?: boolean; trailAtr?: number; halfAtLiquidity?: boolean; timeStopBars?: number };
type Picks = { maxPerSector?: number; skipExtended?: number };
type Sig = { sym: string; ind: string; a: Analysis; bars: Bar[]; i0: number };

/** One trade, candle by candle. Stops are checked before targets inside a candle (the cautious order),
 *  and a stop only moves after a candle has closed, so no candle sees its own future. Returns gross %. */
function run(s: Sig, side: 1 | -1, x: Exit): { gross: number; risk: number } {
  const { bars, i0, a } = s;
  const entry = bars[i0].o;
  const atr = a.atr5;
  let stop = x.stopAtr ? entry - side * x.stopAtr * atr : null;
  const risk = x.stopAtr ? x.stopAtr * atr : NaN;
  const liq = side === 1 ? a.liquidityAbove?.price : a.liquidityBelow?.price;
  const half = x.halfAtLiquidity && liq != null && (liq - entry) * side > 0 ? liq : null;
  let booked = 0; // % already banked on the first half
  let open = 1; // share of the position still open
  let best = 0; // best favourable excursion so far, in price
  const close = (px: number) => booked + open * ((px / entry - 1) * 100 * side);
  for (let i = i0; i < bars.length; i++) {
    const b = bars[i];
    if (secOfDay(b.t) > EXIT) return { gross: close(bars[i - 1].c), risk };
    if (stop != null && (side === 1 ? b.l <= stop : b.h >= stop)) {
      const fill = side === 1 ? Math.min(stop, b.o) : Math.max(stop, b.o); // a gap fills at the open
      return { gross: close(fill), risk };
    }
    if (half != null && open === 1 && (side === 1 ? b.h >= half : b.l <= half)) {
      booked = 0.5 * ((half / entry - 1) * 100 * side);
      open = 0.5;
    }
    if (secOfDay(b.t) === EXIT) return { gross: close(b.c), risk };
    best = Math.max(best, side === 1 ? b.h - entry : entry - b.l);
    if (x.timeStopBars && i - i0 + 1 >= x.timeStopBars && best < 0.5 * risk) return { gross: close(b.c), risk };
    if (stop != null && x.breakeven && best >= risk) stop = side === 1 ? Math.max(stop, entry) : Math.min(stop, entry);
    if (stop != null && x.trailAtr && best >= risk) {
      const trail = side === 1 ? b.c - x.trailAtr * atr : b.c + x.trailAtr * atr;
      stop = side === 1 ? Math.max(stop, trail) : Math.min(stop, trail);
    }
  }
  return { gross: close(bars[bars.length - 1].c), risk };
}

/* ── Signals at each check, computed once ─────────────────────────────── */
const nifty = data["^NSEI"];
const days = [...new Set(Object.values(data).flatMap((d) => d.m5.map((b) => dayOf(b.t))))].sort((a, b) => a - b);
const testDays = days.slice(5);
const split = testDays[Math.floor(testDays.length * BUILD_SHARE)];
type Check = { day: number; at: string; niftyPct: number; sigs: Sig[] };
const checks: Check[] = [];
for (const day of testDays) {
  for (const at of CHECKS) {
    const cut = hm(at);
    const start = days[Math.max(0, days.indexOf(day) - 4)];
    const sigs: Sig[] = [];
    for (const s of universe) {
      const d = data[s.symbol];
      if (!d) continue;
      const seen = d.m5.filter((b) => dayOf(b.t) >= start && (dayOf(b.t) < day || (dayOf(b.t) === day && secOfDay(b.t) + 300 <= cut)));
      const today = d.m5.filter((b) => dayOf(b.t) === day);
      const i0 = today.findIndex((b) => secOfDay(b.t) >= cut);
      if (i0 < 0 || seen.length < 40 || dayOf(seen[seen.length - 1].t) !== day) continue;
      const a = analyze(seen, d.d1.filter((b) => dayOf(b.t) <= day));
      if (a) sigs.push({ sym: s.symbol, ind: s.industry, a, bars: today, i0 });
    }
    const nNow = nifty.m5.filter((b) => dayOf(b.t) === day && secOfDay(b.t) + 300 <= cut).at(-1)?.c;
    const nPrev = nifty.d1.filter((b) => dayOf(b.t) < day).at(-1)?.c;
    if (nNow && nPrev && sigs.length) checks.push({ day, at, niftyPct: (nNow / nPrev - 1) * 100, sigs });
  }
}

/* ── One variant over every check ─────────────────────────────────────── */
type T = { day: number; ret: number; gross: number };
function variant(x: Exit, p: Picks): T[] {
  const out: T[] = [];
  const taken = new Set<string>();
  for (const c of checks) {
    const side: 1 | -1 | 0 = c.niftyPct > 0 ? 1 : c.niftyPct < 0 ? -1 : 0;
    if (!side) continue;
    let pool = c.sigs.filter((s) => s.a.bias === (side === 1 ? "bullish" : "bearish"));
    if (p.skipExtended) pool = pool.filter((s) => Math.abs(s.a.normMove) <= p.skipExtended!);
    pool.sort((m, n) => (side === 1 ? n.a.score - m.a.score : m.a.score - n.a.score));
    const perSector = new Map<string, number>();
    let n = 0;
    for (const s of pool) {
      if (n >= 5) break;
      const key = `${c.day}:${side}:${s.sym}`;
      if (taken.has(key)) continue;
      if (p.maxPerSector && (perSector.get(s.ind) ?? 0) >= p.maxPerSector) continue;
      taken.add(key);
      perSector.set(s.ind, (perSector.get(s.ind) ?? 0) + 1);
      n++;
      const r = run(s, side, x);
      out.push({ day: c.day, gross: r.gross, ret: r.gross });
    }
  }
  return out;
}

function stats(ts: T[], cost: number) {
  const x = ts.map((t) => t.gross - cost);
  const byDay = new Map<number, number[]>();
  ts.forEach((t, i) => byDay.set(t.day, [...(byDay.get(t.day) ?? []), x[i]]));
  const dm = [...byDay.values()].map((v) => v.reduce((s, y) => s + y, 0) / v.length);
  const mean = dm.reduce((s, y) => s + y, 0) / (dm.length || 1);
  const sd = dm.length > 1 ? Math.sqrt(dm.reduce((s, y) => s + (y - mean) ** 2, 0) / (dm.length - 1)) : 0;
  let eq = 1, peak = 1, dd = 0;
  for (const d of [...byDay.keys()].sort((a, b) => a - b)) {
    const v = byDay.get(d)!;
    eq *= 1 + v.reduce((s, y) => s + y, 0) / v.length / 100;
    peak = Math.max(peak, eq);
    dd = Math.min(dd, eq / peak - 1);
  }
  const gw = x.filter((y) => y > 0).reduce((s, y) => s + y, 0);
  const gl = -x.filter((y) => y <= 0).reduce((s, y) => s + y, 0);
  return { n: x.length, days: byDay.size, avg: x.length ? x.reduce((s, y) => s + y, 0) / x.length : 0, win: x.length ? (x.filter((y) => y > 0).length / x.length) * 100 : 0, pf: gl ? gw / gl : 0, t: sd ? mean / (sd / Math.sqrt(dm.length)) : 0, eq: (eq - 1) * 100, dd: dd * 100, rs: x.reduce((s, y) => s + y, 0) * 1000 };
}

const EXITS: Record<string, Exit> = {
  "v1 hold to 15:20": {},
  "X1 stop 1.5 ATR": { stopAtr: 1.5 },
  "X2 stop 3 ATR": { stopAtr: 3 },
  "X3 stop 3 ATR + breakeven + trail": { stopAtr: 3, breakeven: true, trailAtr: 3 },
  "X4 X3 + half off at liquidity": { stopAtr: 3, breakeven: true, trailAtr: 3, halfAtLiquidity: true },
  "X5 X3 + 90-min time stop": { stopAtr: 3, breakeven: true, trailAtr: 3, timeStopBars: 18 },
};
const build = (ts: T[]) => ts.filter((t) => t.day < split);
const hold = (ts: T[]) => ts.filter((t) => t.day >= split);
const f = (x: number, d = 3) => `${x >= 0 ? "+" : ""}${x.toFixed(d)}`;
const line = (name: string, s: ReturnType<typeof stats>) =>
  `${name.padEnd(36)} n=${String(s.n).padStart(3)} avg=${f(s.avg)}% win=${s.win.toFixed(0)}% PF=${s.pf.toFixed(2)} t=${f(s.t, 2)} growth=${f(s.eq, 1)}% maxDD=${s.dd.toFixed(1)}% ₹1L/trade=${Math.round(s.rs).toLocaleString("en-IN")}`;

const toDate = (d: number) => new Date(d * 86400000).toISOString().slice(0, 10);
const nBuild = testDays.filter((d) => d < split).length;
console.log(`Build: ${toDate(testDays[0])} to ${toDate(testDays[nBuild - 1])} (${nBuild} sessions) · Held back: ${toDate(split)} to ${toDate(testDays.at(-1)!)} (${testDays.length - nBuild} sessions) · cost 0.06%\n`);

console.log("BUILD days: exits (picks as v1)");
const res: Record<string, T[]> = {};
for (const [k, x] of Object.entries(EXITS)) {
  res[k] = variant(x, {});
  console.log("  " + line(k, stats(build(res[k]), 0.06)));
}
console.log("BUILD days: pick filters (exit as v1)");
const p1 = variant({}, { maxPerSector: 2 });
const p2 = variant({}, { skipExtended: 2 });
console.log("  " + line("P1 max 2 per sector", stats(build(p1), 0.06)));
console.log("  " + line("P2 skip over-extended", stats(build(p2), 0.06)));

// The declared choice: best average on build days among the exit variants.
const best = Object.keys(EXITS).filter((k) => k !== "v1 hold to 15:20").sort((a, b) => stats(build(res[b]), 0.06).avg - stats(build(res[a]), 0.06).avg)[0];
const v2 = variant(EXITS[best], { maxPerSector: 2, skipExtended: 2 });
console.log(`\nChosen on build days: v2 = ${best} + P1 + P2`);
console.log("  " + line("v2 (build days)", stats(build(v2), 0.06)));

console.log("\nHELD-BACK days: the verdict");
for (const cost of [0.06, 0.12]) {
  console.log(` cost ${cost}% per trade`);
  console.log("  " + line("v1 (current paper rule)", stats(hold(res["v1 hold to 15:20"]), cost)));
  console.log("  " + line("v2", stats(hold(v2), cost)));
}
console.log("\nHELD-BACK days, every variant (shown for openness; not used to choose)");
for (const k of Object.keys(EXITS)) console.log("  " + line(k, stats(hold(res[k]), 0.06)));
console.log("  " + line("P1 max 2 per sector", stats(hold(p1), 0.06)));
console.log("  " + line("P2 skip over-extended", stats(hold(p2), 0.06)));
console.log("\nALL 55 days, cost 0.06%");
console.log("  " + line("v1", stats(res["v1 hold to 15:20"], 0.06)));
console.log("  " + line("v2", stats(v2, 0.06)));

// The exit chosen on build days, kept with v1's picks (the pick filters lowered results on build days too).
console.log(`\n${best} with v1 picks`);
for (const cost of [0.06, 0.12]) {
  console.log("  " + line(`held back, cost ${cost}%`, stats(hold(res[best]), cost)));
  console.log("  " + line(`all 55 days, cost ${cost}%`, stats(res[best], cost)));
}
console.log("  " + line("v1 all 55 days, cost 0.12%", stats(res["v1 hold to 15:20"], 0.12)));
