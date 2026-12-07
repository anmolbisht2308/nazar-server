// Scans every F&O stock: pulls 5m candles (5 sessions) and daily candles, runs the engine,
// ranks the boards and rolls up sector flow. Refreshes on demand (stale-while-revalidate)
// so it also works on a scale-to-zero host; set ALWAYS_ON=1 to refresh on a timer.
import { readFileSync } from "node:fs";
import { analyze, dayOf, type Analysis, type Bar } from "./engine.ts";
import { marketStatus, type MarketStatus } from "./market.ts";
import { fetchChart, pool } from "./yahoo.ts";

type Stock = { symbol: string; name: string; industry: string; lot: number | null };
const universe: Stock[] = JSON.parse(readFileSync(new URL("./data/universe.json", import.meta.url), "utf8")).stocks;
export const symbols = new Map(universe.map((s) => [s.symbol, s]));

const INDICES = [
  { id: "NIFTY", yahoo: "^NSEI", name: "Nifty 50" },
  { id: "BANKNIFTY", yahoo: "^NSEBANK", name: "Bank Nifty" },
  { id: "INDIAVIX", yahoo: "^INDIAVIX", name: "India VIX" },
];

type Cache = { bars: Bar[]; daily: Bar[]; dailyDay: number; price: number; time: number; analysis: Analysis | null };
const cache = new Map<string, Cache>();

export type BoardRow = {
  symbol: string; name: string; industry: string;
  ltp: number; chgPct: number; score: number; strength: number; bias: Analysis["bias"];
  rvol: number; tags: string[]; spark: number[];
  ob: { top: number; bottom: number; kind: "bull" | "bear" } | null;
  support: number | null; resistance: number | null;
  liquidityAbove: number | null; liquidityBelow: number | null;
};
export type Sector = { industry: string; count: number; medChg: number; avgChg: number; avgScore: number; adv: number; dec: number; leader: string; laggard: string };
export type IndexQuote = { id: string; name: string; price: number; chgPct: number; spark: number[] };
export type Board = {
  updatedAt: number; // ms
  dataTime: number; // newest candle time, unix s
  market: MarketStatus;
  indices: IndexQuote[];
  breadth: { bullish: number; bearish: number; choppy: number; adv: number; dec: number };
  sectors: Sector[];
  rows: BoardRow[];
  failed: string[];
};

/** Today's path of every stock, as % from the previous close on a shared 5-minute grid. */
export type Flow = {
  updatedAt: number;
  open: number; // unix s of 09:15 IST on the session shown
  step: number; // seconds between points
  nifty: number[];
  stocks: { s: string; p: number[] }[];
};

/** Returns over four windows for every stock and Nifty, for the sector map. */
export type Returns = [number, number, number, number]; // today, 1 week, 1 month, 3 months (%)
export type SectorData = {
  updatedAt: number;
  windows: ["1D", "1W", "1M", "3M"];
  nifty: { r: Returns; d30: number | null };
  stocks: { s: string; ind: string; r: Returns; d30: number | null }[];
};
const SESSIONS = [5, 21, 63]; // trading sessions back for 1W, 1M, 3M
let sectorData: SectorData | null = null;
let niftyDaily: { day: number; bars: Bar[] } | null = null;

/** % returns for today and the last 5 / 21 / 63 sessions, ending at `ltp`. */
function windowReturns(daily: Bar[], day: number, ltp: number, chgPct: number): Returns {
  const hist = daily.filter((b) => dayOf(b.t) < day);
  const back = (n: number) => {
    const ref = hist[hist.length - n]?.c;
    return ref ? (ltp / ref - 1) * 100 : NaN;
  };
  return [chgPct, back(SESSIONS[0]), back(SESSIONS[1]), back(SESSIONS[2])].map((x) => Math.round(x * 100) / 100) as Returns;
}

/** Day change as it stood 30 minutes ago (6 five-minute bars back), or null early in the day. */
function chg30(bars: Bar[], day: number, prevClose: number): number | null {
  const t = bars.filter((b) => dayOf(b.t) === day);
  return t.length > 6 && prevClose ? Math.round((t[t.length - 7].c / prevClose - 1) * 10000) / 100 : null;
}

let board: Board | null = null;
let flow: Flow | null = null;

const SESSION_OPEN = 33300; // 09:15 IST, seconds after IST midnight
const STEP = 300;

/** Point 0 is the previous close at 09:15; point k is the close of the k-th 5-minute bar. Gaps carry forward. */
function pathOf(bars: Bar[], prevClose: number, open: number, len: number): number[] {
  const out: number[] = new Array(len).fill(NaN);
  out[0] = 0;
  for (const b of bars) {
    const k = Math.round((b.t - open) / STEP) + 1;
    if (k >= 1 && k < len) out[k] = (b.c / prevClose - 1) * 100;
  }
  for (let k = 1; k < len; k++) if (Number.isNaN(out[k])) out[k] = out[k - 1];
  return out.map((x) => Math.round(x * 100) / 100);
}
let inflight: Promise<Board> | null = null;

function median(xs: number[]) {
  const v = [...xs].sort((a, b) => a - b);
  const m = v.length >> 1;
  return v.length ? (v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2) : 0;
}

function spark(bars: Bar[], n = 40): number[] {
  if (!bars.length) return [];
  const step = Math.max(1, Math.ceil(bars.length / n));
  const out: number[] = [];
  for (let i = 0; i < bars.length; i += step) out.push(+bars[i].c.toFixed(2));
  const last = +bars[bars.length - 1].c.toFixed(2);
  if (out[out.length - 1] !== last) out.push(last);
  return out;
}

async function loadStock(s: Stock): Promise<Cache> {
  const prev = cache.get(s.symbol);
  const todayDay = dayOf(Date.now() / 1000);
  const intraday = await fetchChart(s.symbol, "5m", "5d");
  let daily = prev?.daily ?? [];
  let dailyDay = prev?.dailyDay ?? -1;
  if (dailyDay !== todayDay || !daily.length) {
    try {
      daily = (await fetchChart(s.symbol, "1d", "6mo")).bars;
      dailyDay = todayDay;
    } catch {
      /* keep whatever we had */
    }
  }
  const c: Cache = { bars: intraday.bars, daily, dailyDay, price: intraday.price, time: intraday.time, analysis: analyze(intraday.bars, daily, intraday.price) };
  cache.set(s.symbol, c);
  return c;
}

async function build(): Promise<Board> {
  const started = Date.now();
  let niftyBars: { bars: Bar[]; prevClose: number; price: number } | null = null;
  const [results, idx] = await Promise.all([
    pool(universe, 10, loadStock),
    pool(INDICES, 3, async (i) => {
      const ch = await fetchChart(i.yahoo, "5m", "1d");
      const pc = ch.prevClose ?? ch.bars[0]?.o ?? ch.price;
      if (i.id === "NIFTY") {
        niftyBars = { bars: ch.bars, prevClose: pc, price: ch.price };
        const today = dayOf(Date.now() / 1000);
        if (niftyDaily?.day !== today) {
          try {
            niftyDaily = { day: today, bars: (await fetchChart(i.yahoo, "1d", "6mo")).bars };
          } catch {
            /* keep yesterday's */
          }
        }
      }
      return { id: i.id, name: i.name, price: ch.price, chgPct: pc ? ((ch.price - pc) / pc) * 100 : 0, spark: spark(ch.bars, 60) } satisfies IndexQuote;
    }),
  ]);

  const rows: BoardRow[] = [];
  const failed: string[] = [];
  let dataTime = 0;
  universe.forEach((s, i) => {
    const c = results[i] ?? cache.get(s.symbol) ?? null; // fall back to the last good fetch
    const a = c?.analysis;
    if (!c || !a) { failed.push(s.symbol); return; }
    dataTime = Math.max(dataTime, c.time);
    const todayBars = c.bars.filter((b) => dayOf(b.t) === a.sessionDay);
    rows.push({
      symbol: s.symbol, name: s.name, industry: s.industry,
      ltp: a.ltp, chgPct: +a.chgPct.toFixed(2), score: a.score, strength: a.strength, bias: a.bias,
      rvol: +a.rvol.toFixed(2), tags: a.tags, spark: spark(todayBars),
      ob: a.ob ? { top: a.ob.top, bottom: a.ob.bottom, kind: a.ob.kind } : null,
      support: a.support, resistance: a.resistance,
      liquidityAbove: a.liquidityAbove?.price ?? null, liquidityBelow: a.liquidityBelow?.price ?? null,
    });
  });
  rows.sort((a, b) => b.score - a.score);

  const groups = new Map<string, BoardRow[]>();
  for (const r of rows) groups.set(r.industry, [...(groups.get(r.industry) ?? []), r]);
  const sectors: Sector[] = [...groups.entries()].map(([industry, rs]) => {
    const byChg = [...rs].sort((a, b) => b.chgPct - a.chgPct);
    return {
      industry, count: rs.length,
      // The middle stock's change: one outlier can't drag a sector's number around. Nazar uses this
      // same figure on the board, the Flow view and the Sector Map.
      medChg: +median(rs.map((r) => r.chgPct)).toFixed(2),
      avgChg: +(rs.reduce((s, r) => s + r.chgPct, 0) / rs.length).toFixed(2),
      avgScore: Math.round(rs.reduce((s, r) => s + r.score, 0) / rs.length),
      adv: rs.filter((r) => r.chgPct > 0).length, dec: rs.filter((r) => r.chgPct < 0).length,
      leader: byChg[0].symbol, laggard: byChg[byChg.length - 1].symbol,
    };
  }).sort((a, b) => b.medChg - a.medChg);

  board = {
    updatedAt: Date.now(), dataTime, market: marketStatus(),
    indices: idx.filter((x): x is IndexQuote => !!x),
    breadth: {
      bullish: rows.filter((r) => r.bias === "bullish").length,
      bearish: rows.filter((r) => r.bias === "bearish").length,
      choppy: rows.filter((r) => r.bias === "choppy").length,
      adv: rows.filter((r) => r.chgPct > 0).length,
      dec: rows.filter((r) => r.chgPct < 0).length,
    },
    sectors, rows, failed,
  };
  // Flow: every stock's path through the latest session.
  const day = Math.max(0, ...universe.map((u) => cache.get(u.symbol)?.analysis?.sessionDay ?? 0));
  const open = day * 86400 - 19800 + SESSION_OPEN;
  const today = (bars: Bar[]) => bars.filter((b) => dayOf(b.t) === day);
  let last = 0;
  for (const u of universe) for (const b of today(cache.get(u.symbol)?.bars ?? [])) last = Math.max(last, b.t);
  const len = Math.max(2, Math.round((last - open) / STEP) + 2);
  const stocks: Flow["stocks"] = [];
  for (const r of rows) {
    const c = cache.get(r.symbol);
    if (!c?.analysis || c.analysis.sessionDay !== day) continue;
    stocks.push({ s: r.symbol, p: pathOf(today(c.bars), c.analysis.prevClose, open, len) });
  }
  const nb = niftyBars as { bars: Bar[]; prevClose: number; price: number } | null;
  flow = { updatedAt: board.updatedAt, open, step: STEP, nifty: nb ? pathOf(today(nb.bars), nb.prevClose, open, len) : [], stocks };

  // Sector map: every stock's returns over 1D / 1W / 1M / 3M, and Nifty's.
  sectorData = {
    updatedAt: board.updatedAt,
    windows: ["1D", "1W", "1M", "3M"],
    nifty: (() => {
      if (!nb || !nb.bars.length) return { r: [0, NaN, NaN, NaN] as Returns, d30: null };
      const ltp = nb.price ?? nb.bars[nb.bars.length - 1].c;
      return { r: windowReturns(niftyDaily?.bars ?? [], day, ltp, (ltp / nb.prevClose - 1) * 100), d30: chg30(nb.bars, day, nb.prevClose) };
    })(),
    stocks: rows.flatMap((r) => {
      const c = cache.get(r.symbol);
      if (!c?.analysis) return [];
      const a = c.analysis;
      return [{ s: r.symbol, ind: r.industry, r: windowReturns(c.daily, a.sessionDay, a.ltp, a.chgPct), d30: chg30(c.bars, a.sessionDay, a.prevClose) }];
    }),
  };

  console.log(`[scan] ${rows.length} stocks, ${failed.length} failed, ${((Date.now() - started) / 1000).toFixed(1)}s`);
  return board;
}

function refresh(): Promise<Board> {
  inflight ??= build().finally(() => (inflight = null));
  return inflight;
}

const maxAge = () => (marketStatus().state === "closed" ? 15 * 60_000 : 30_000);

/** Current board; refreshes in the background when stale, waits only on the very first scan. */
export async function getBoard(): Promise<Board> {
  if (!board) return refresh();
  if (Date.now() - board.updatedAt > maxAge()) {
    // On Cloud Run (K_SERVICE is set) the CPU is throttled once a response is sent, so a
    // background refresh would stall: wait for it instead (~3 s; the page keeps showing old data).
    if (process.env.K_SERVICE) return { ...(await refresh().catch(() => board!)), market: marketStatus() };
    refresh().catch((e) => console.error("[scan]", e));
  }
  return { ...board, market: marketStatus() };
}

/** Returns by window for the sector map, from the same scan as the board. */
export async function getSectors(): Promise<SectorData> {
  await getBoard();
  return sectorData!;
}

/** Today's paths, from the same scan as the board (refreshes it when stale). */
export async function getFlow(): Promise<Flow> {
  await getBoard();
  return flow!;
}

export async function getStock(symbol: string) {
  if (!symbols.has(symbol)) return null;
  let c = cache.get(symbol);
  if (!c || Date.now() / 1000 - c.time > (marketStatus().state === "open" ? 60 : 3600)) c = await loadStock(symbols.get(symbol)!);
  return { meta: symbols.get(symbol)!, ...c };
}

export function startTimer() {
  const tick = () => {
    const st = marketStatus().state;
    if (st !== "closed" || !board) refresh().catch((e) => console.error("[scan]", e));
  };
  tick();
  setInterval(tick, 30_000).unref();
}
