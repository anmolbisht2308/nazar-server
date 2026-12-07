// Nazar engine: order blocks, fair value gaps, liquidity pools, sweeps, structure and a strength score,
// computed from 5-minute candles of the last few sessions plus daily candles.
// Pure functions, no I/O. Times are unix seconds (UTC); sessions are split in IST.

export type Bar = { t: number; o: number; h: number; l: number; c: number; v: number };

export type Zone = {
  kind: "bull" | "bear";
  top: number;
  bottom: number;
  t: number; // start time of the order-block candle
  strength: number; // size of the move that left the zone, in ATRs
  tested: boolean; // price came back into it after leaving
};

/** Fair value gap: a 3-candle imbalance, trimmed to the part price has not traded back into yet. */
export type Gap = {
  kind: "bull" | "bear";
  top: number;
  bottom: number;
  t: number; // start time of the middle (displacement) candle
  size: number; // original gap height, in ATRs
  touched: boolean; // price has traded into part of it
};

export type Level = { price: number; kind: "eqh" | "eql" | "pdh" | "pdl" | "swing-high" | "swing-low" | "day-high" | "day-low"; label: string; t?: number };

export type Sweep = { side: "buy" | "sell"; price: number; t: number; label: string };

export type Bias = "bullish" | "bearish" | "choppy";

export type Analysis = {
  ltp: number;
  prevClose: number;
  chgPct: number;
  open: number;
  dayHigh: number;
  dayLow: number;
  vwap: number;
  atr5: number;
  atrDailyPct: number;
  normMove: number; // day change in daily ATRs
  rvol: number; // volume so far vs the same time on previous sessions
  efficiency: number; // 0 = pure chop, 1 = straight line
  rangePos: number; // 0 = at day low, 1 = at day high
  trend: "up" | "down" | "flat";
  bos: "up" | "down" | null; // last break of structure on 5m
  zones: Zone[]; // live (unmitigated) order blocks, nearest first per side
  fvgs: Gap[]; // open fair value gaps, nearest first per side
  ob: Zone | null; // the zone that matters for the current bias
  liquidityAbove: Level | null;
  liquidityBelow: Level | null;
  pools: Level[];
  support: number | null;
  resistance: number | null;
  sweep: Sweep | null;
  score: number; // -100..100
  strength: number; // 0..100
  bias: Bias;
  tags: string[];
  sessionDay: number;
};

const IST = 19800;
export const dayOf = (t: number) => Math.floor((t + IST) / 86400);

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

export function atrSeries(bars: Bar[], n = 14): number[] {
  const out: number[] = [];
  let prev = 0;
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    const pc = i > 0 ? bars[i - 1].c : b.c;
    const tr = Math.max(b.h - b.l, Math.abs(b.h - pc), Math.abs(b.l - pc));
    prev = i === 0 ? tr : i < n ? (prev * i + tr) / (i + 1) : (prev * (n - 1) + tr) / n;
    out.push(prev);
  }
  return out;
}

export function emaSeries(vals: number[], n: number): number[] {
  const k = 2 / (n + 1);
  const out: number[] = [];
  vals.forEach((v, i) => out.push(i === 0 ? v : v * k + out[i - 1] * (1 - k)));
  return out;
}

/** Confirmed fractal pivots: a high higher than `k` bars on each side. */
export function pivots(bars: Bar[], k = 3) {
  const highs: number[] = [];
  const lows: number[] = [];
  for (let i = k; i < bars.length - k; i++) {
    let isH = true;
    let isL = true;
    for (let j = i - k; j <= i + k; j++) {
      if (j === i) continue;
      if (bars[j].h >= bars[i].h) isH = false;
      if (bars[j].l <= bars[i].l) isL = false;
    }
    if (isH) highs.push(i);
    if (isL) lows.push(i);
  }
  return { highs, lows };
}

/**
 * Order blocks. A bullish order block is the last down candle before a displacement:
 * within the next 3 candles price closes at least 1 ATR above that candle's high AND
 * above the highest high of the 10 candles before it (a break of structure).
 * Bearish is the mirror. A zone dies when a later candle closes through its far side.
 */
export function orderBlocks(bars: Bar[], atr: number[]): Zone[] {
  const zones: (Zone & { i: number; dead: boolean })[] = [];
  for (let i = 10; i < bars.length - 1; i++) {
    const b = bars[i];
    const a = atr[i] || atr[atr.length - 1];
    const next = bars[i + 1];
    const end = Math.min(bars.length - 1, i + 3);
    let maxC = -Infinity;
    let minC = Infinity;
    for (let j = i + 1; j <= end; j++) {
      maxC = Math.max(maxC, bars[j].c);
      minC = Math.min(minC, bars[j].c);
    }
    let priorH = -Infinity;
    let priorL = Infinity;
    for (let j = i - 10; j < i; j++) {
      priorH = Math.max(priorH, bars[j].h);
      priorL = Math.min(priorL, bars[j].l);
    }
    const big = b.h - b.l > 1.6 * a;
    if (b.c < b.o && next.c > next.o && maxC - b.h >= a && maxC > priorH) {
      zones.push({ kind: "bull", top: big ? b.o : b.h, bottom: b.l, t: b.t, strength: (maxC - b.l) / a, tested: false, i, dead: false });
    } else if (b.c > b.o && next.c < next.o && b.l - minC >= a && minC < priorL) {
      zones.push({ kind: "bear", top: b.h, bottom: big ? b.o : b.l, t: b.t, strength: (b.h - minC) / a, tested: false, i, dead: false });
    }
  }
  for (const z of zones) {
    for (let j = z.i + 4; j < bars.length; j++) {
      const b = bars[j];
      if (z.kind === "bull") {
        if (b.c < z.bottom) { z.dead = true; break; }
        if (b.l <= z.top) z.tested = true;
      } else {
        if (b.c > z.top) { z.dead = true; break; }
        if (b.h >= z.bottom) z.tested = true;
      }
    }
  }
  return zones.filter((z) => !z.dead).map(({ i: _i, dead: _d, ...z }) => z);
}

/**
 * Fair value gaps. Bullish: a candle's low sits above the high of the candle two bars earlier, leaving
 * a price range the middle candle skipped. Bearish is the mirror. Gaps under 0.4 ATR are noise and
 * ignored. Later candles that trade into a gap trim it to the part still open; one that trades all the
 * way through fills it, and it is dropped.
 */
export function fairValueGaps(bars: Bar[], atr: number[]): Gap[] {
  const out: Gap[] = [];
  for (let i = 2; i < bars.length; i++) {
    const a = atr[i] || atr[atr.length - 1] || 0;
    const first = bars[i - 2];
    const third = bars[i];
    let g: Gap | null = null;
    if (third.l > first.h && third.l - first.h >= 0.4 * a) g = { kind: "bull", top: third.l, bottom: first.h, t: bars[i - 1].t, size: (third.l - first.h) / (a || 1), touched: false };
    else if (third.h < first.l && first.l - third.h >= 0.4 * a) g = { kind: "bear", top: first.l, bottom: third.h, t: bars[i - 1].t, size: (first.l - third.h) / (a || 1), touched: false };
    if (!g) continue;
    let filled = false;
    for (let j = i + 1; j < bars.length && !filled; j++) {
      const b = bars[j];
      if (g.kind === "bull") {
        if (b.l <= g.bottom) filled = true;
        else if (b.l < g.top) (g.top = b.l), (g.touched = true);
      } else {
        if (b.h >= g.top) filled = true;
        else if (b.h > g.bottom) (g.bottom = b.h), (g.touched = true);
      }
    }
    if (!filled) out.push(g);
  }
  return out;
}

type Session = { day: number; bars: Bar[] };

function sessions(bars: Bar[]): Session[] {
  const out: Session[] = [];
  for (const b of bars) {
    const d = dayOf(b.t);
    if (!out.length || out[out.length - 1].day !== d) out.push({ day: d, bars: [] });
    out[out.length - 1].bars.push(b);
  }
  return out;
}

export function analyze(bars: Bar[], daily: Bar[], ltpIn?: number): Analysis | null {
  if (bars.length < 20) return null;
  const sess = sessions(bars);
  const today = sess[sess.length - 1];
  const prev = sess.length > 1 ? sess[sess.length - 2] : null;
  const tb = today.bars;
  const ltp = ltpIn ?? tb[tb.length - 1].c;

  // Previous close from daily candles (official close), falling back to the last 5m close.
  const dailyBefore = daily.filter((d) => dayOf(d.t) < today.day);
  const prevClose = dailyBefore.length ? dailyBefore[dailyBefore.length - 1].c : prev ? prev.bars[prev.bars.length - 1].c : tb[0].o;
  const dAtr = dailyBefore.length > 2 ? atrSeries(dailyBefore, 14) : [];
  const atrDaily = dAtr.length ? dAtr[dAtr.length - 1] : Math.abs(prevClose) * 0.02;

  const atr = atrSeries(bars, 14);
  const atr5 = atr[atr.length - 1];
  const closes = bars.map((b) => b.c);
  const e9 = emaSeries(closes, 9);
  const e21 = emaSeries(closes, 21);

  // Today's numbers.
  const open = tb[0].o;
  let dayHigh = -Infinity, dayLow = Infinity, pv = 0, vol = 0, path = 0;
  for (let i = 0; i < tb.length; i++) {
    const b = tb[i];
    dayHigh = Math.max(dayHigh, b.h);
    dayLow = Math.min(dayLow, b.l);
    pv += ((b.h + b.l + b.c) / 3) * b.v;
    vol += b.v;
    path += Math.abs(b.c - (i ? tb[i - 1].c : b.o));
  }
  dayHigh = Math.max(dayHigh, ltp);
  dayLow = Math.min(dayLow, ltp);
  const vwap = vol > 0 ? pv / vol : ltp;
  const efficiency = path > 0 ? Math.abs(ltp - open) / path : 0;
  const rangePos = dayHigh > dayLow ? (ltp - dayLow) / (dayHigh - dayLow) : 0.5;

  // Relative volume: today's volume so far vs the same number of bars on earlier sessions.
  const n = tb.length;
  const earlier = sess.slice(0, -1).filter((s) => s.bars.length >= Math.min(n, 60));
  const avgSame = earlier.length ? earlier.reduce((s, x) => s + x.bars.slice(0, n).reduce((a, b) => a + b.v, 0), 0) / earlier.length : 0;
  const rvol = avgSame > 0 ? vol / avgSame : 1;

  const chgPct = prevClose ? ((ltp - prevClose) / prevClose) * 100 : 0;
  const normMove = atrDaily ? (ltp - prevClose) / atrDaily : 0;
  const last = bars.length - 1;
  const trend = e9[last] > e21[last] && e9[last] > e9[Math.max(0, last - 3)] ? "up" : e9[last] < e21[last] && e9[last] < e9[Math.max(0, last - 3)] ? "down" : "flat";

  // Structure: pivots and the last break of structure.
  const { highs, lows } = pivots(bars, 3);
  let bos: "up" | "down" | null = null;
  {
    let lastH: number | null = null, lastL: number | null = null, lastBreakAt = -1;
    let hi = 0, li = 0;
    for (let i = 0; i < bars.length; i++) {
      while (hi < highs.length && highs[hi] + 3 <= i) lastH = bars[highs[hi++]].h;
      while (li < lows.length && lows[li] + 3 <= i) lastL = bars[lows[li++]].l;
      if (lastH !== null && bars[i].c > lastH) { bos = "up"; lastH = null; lastBreakAt = i; }
      else if (lastL !== null && bars[i].c < lastL) { bos = "down"; lastL = null; lastBreakAt = i; }
    }
    if (lastBreakAt >= 0 && last - lastBreakAt > 36) bos = null; // older than ~3 hours: stale
  }

  // Order blocks still alive, nearest to price first on each side.
  const all = orderBlocks(bars, atr);
  const bulls = all.filter((z) => z.kind === "bull" && z.bottom <= ltp).sort((a, b) => b.top - a.top).slice(0, 3);
  const bears = all.filter((z) => z.kind === "bear" && z.top >= ltp).sort((a, b) => a.bottom - b.bottom).slice(0, 3);

  // Open fair value gaps: bullish ones at or below price, bearish ones at or above, nearest first.
  const gaps = fairValueGaps(bars, atr);
  const gapsBelow = gaps.filter((g) => g.kind === "bull" && g.bottom <= ltp).sort((a, b) => b.top - a.top).slice(0, 2);
  const gapsAbove = gaps.filter((g) => g.kind === "bear" && g.top >= ltp).sort((a, b) => a.bottom - b.bottom).slice(0, 2);
  // Only a real gap (0.6 ATR or more) earns the tag; smaller ones still show on the chart.
  const inGap = [...gapsBelow, ...gapsAbove].find((g) => g.size >= 0.6 && ltp >= g.bottom - 0.1 * atr5 && ltp <= g.top + 0.1 * atr5);

  // Liquidity pools: unswept swing highs/lows, equal highs/lows, previous day high/low.
  const pools: Level[] = [];
  const tol = 0.12 * atr5;
  const unsweptHighs = highs.filter((i) => !bars.slice(i + 1).some((b) => b.h > bars[i].h));
  const unsweptLows = lows.filter((i) => !bars.slice(i + 1).some((b) => b.l < bars[i].l));
  const used = new Set<number>();
  for (let a = 0; a < unsweptHighs.length; a++)
    for (let b = a + 1; b < unsweptHighs.length; b++) {
      const ia = unsweptHighs[a], ib = unsweptHighs[b];
      if (Math.abs(bars[ia].h - bars[ib].h) <= tol && !used.has(ia) && !used.has(ib)) {
        used.add(ia); used.add(ib);
        pools.push({ price: Math.max(bars[ia].h, bars[ib].h), kind: "eqh", label: "Equal highs", t: bars[ia].t });
      }
    }
  for (let a = 0; a < unsweptLows.length; a++)
    for (let b = a + 1; b < unsweptLows.length; b++) {
      const ia = unsweptLows[a], ib = unsweptLows[b];
      if (Math.abs(bars[ia].l - bars[ib].l) <= tol && !used.has(ia) && !used.has(ib)) {
        used.add(ia); used.add(ib);
        pools.push({ price: Math.min(bars[ia].l, bars[ib].l), kind: "eql", label: "Equal lows", t: bars[ia].t });
      }
    }
  for (const i of unsweptHighs) if (!used.has(i)) pools.push({ price: bars[i].h, kind: "swing-high", label: "Swing high", t: bars[i].t });
  for (const i of unsweptLows) if (!used.has(i)) pools.push({ price: bars[i].l, kind: "swing-low", label: "Swing low", t: bars[i].t });
  if (prev) {
    const pdh = Math.max(...prev.bars.map((b) => b.h));
    const pdl = Math.min(...prev.bars.map((b) => b.l));
    if (dayHigh < pdh) pools.push({ price: pdh, kind: "pdh", label: "Previous day high", t: prev.bars[0].t });
    if (dayLow > pdl) pools.push({ price: pdl, kind: "pdl", label: "Previous day low", t: prev.bars[0].t });
  }
  const gap = 0.15 * atr5;
  const weight = (l: Level) => (l.kind === "eqh" || l.kind === "eql" || l.kind === "pdh" || l.kind === "pdl" ? 0.6 : 1);
  const above = pools.filter((p) => p.price > ltp + gap).sort((a, b) => (a.price - ltp) * weight(a) - (b.price - ltp) * weight(b));
  const below = pools.filter((p) => p.price < ltp - gap).sort((a, b) => (ltp - a.price) * weight(a) - (ltp - b.price) * weight(b));
  const liquidityAbove = above[0] ?? null;
  const liquidityBelow = below[0] ?? null;

  // Support / resistance: nearest structure on each side (any pivot, swept or not, plus day extremes).
  const resCands = [...highs.map((i) => bars[i].h), ...(prev ? [Math.max(...prev.bars.map((b) => b.h))] : []), dayHigh].filter((p) => p > ltp + gap);
  const supCands = [...lows.map((i) => bars[i].l), ...(prev ? [Math.min(...prev.bars.map((b) => b.l))] : []), dayLow].filter((p) => p < ltp - gap);
  const resistance = resCands.length ? Math.min(...resCands) : null;
  const support = supCands.length ? Math.max(...supCands) : null;

  // Liquidity sweep in the last 6 candles: wick through a resting level, close back inside.
  let sweep: Sweep | null = null;
  const pdh = prev ? Math.max(...prev.bars.map((b) => b.h)) : null;
  const pdl = prev ? Math.min(...prev.bars.map((b) => b.l)) : null;
  for (let j = Math.max(1, bars.length - 6); j < bars.length; j++) {
    const b = bars[j];
    const levelsUp: [number, string][] = highs.filter((i) => i + 3 < j && !bars.slice(i + 1, j).some((x) => x.h > bars[i].h)).map((i) => [bars[i].h, "swing high"]);
    const levelsDn: [number, string][] = lows.filter((i) => i + 3 < j && !bars.slice(i + 1, j).some((x) => x.l < bars[i].l)).map((i) => [bars[i].l, "swing low"]);
    const before = tb.filter((x) => x.t < b.t);
    if (pdh !== null && dayOf(b.t) === today.day && !before.some((x) => x.h > pdh)) levelsUp.push([pdh, "previous day high"]);
    if (pdl !== null && dayOf(b.t) === today.day && !before.some((x) => x.l < pdl)) levelsDn.push([pdl, "previous day low"]);
    for (const [p, name] of levelsUp) if (b.h > p && b.c < p) sweep = { side: "buy", price: p, t: b.t, label: `Took ${name} liquidity, closed back below` };
    for (const [p, name] of levelsDn) if (b.l < p && b.c > p) sweep = { side: "sell", price: p, t: b.t, label: `Took ${name} liquidity, closed back above` };
  }

  // Strength score.
  let score = 0;
  score += clamp(normMove, -2, 2) * 20; // ±40: how big today's move is for this stock
  score += clamp((ltp - vwap) / (atr5 || 1), -3, 3) * 5; // ±15: side of VWAP
  score += trend === "up" ? 10 : trend === "down" ? -10 : 0; // ±10: 5m trend
  score += bos === "up" ? 10 : bos === "down" ? -10 : 0; // ±10: structure
  score += (rangePos - 0.5) * 20; // ±10: where in today's range
  if (sweep) score += sweep.side === "sell" ? 8 : -8; // trap on the other side
  score *= clamp(0.7 + 0.3 * rvol, 0.7, 1.45); // participation
  if (efficiency < 0.2) score *= 0.6; // choppy path
  // Soft cap: big moves still separate instead of all pinning at 100.
  score = Math.round(100 * Math.tanh(score / 80));
  const bias: Bias = score >= 30 ? "bullish" : score <= -30 ? "bearish" : "choppy";

  const ob = bias === "bearish" ? bears[0] ?? null : bias === "bullish" ? bulls[0] ?? null : (bulls[0] && bears[0] ? (ltp - bulls[0].top < bears[0].bottom - ltp ? bulls[0] : bears[0]) : bulls[0] ?? bears[0] ?? null);

  const tags: string[] = [];
  if (ob && ltp <= ob.top + 0.3 * atr5 && ltp >= ob.bottom - 0.3 * atr5) tags.push("At order block");
  if (inGap) tags.push(inGap.kind === "bull" ? "In bullish FVG" : "In bearish FVG");
  if (sweep) tags.push(sweep.side === "sell" ? "Sell-side sweep" : "Buy-side sweep");
  if (rvol >= 1.5) tags.push(`Volume ${rvol.toFixed(1)}x`);
  if (bos) tags.push(bos === "up" ? "Broke structure up" : "Broke structure down");
  if (efficiency < 0.2) tags.push("Choppy path");

  return {
    ltp, prevClose, chgPct, open, dayHigh, dayLow, vwap, atr5,
    atrDailyPct: prevClose ? (atrDaily / prevClose) * 100 : 0,
    normMove, rvol, efficiency, rangePos, trend, bos,
    zones: [...bulls, ...bears], ob, fvgs: [...gapsBelow, ...gapsAbove],
    liquidityAbove, liquidityBelow, pools: [...above.slice(0, 4), ...below.slice(0, 4)],
    support, resistance, sweep,
    score, strength: Math.abs(score), bias, tags, sessionDay: today.day,
  };
}

/** Group 5m bars into 15m / 1h candles aligned to the 09:15 IST open. */
export function resample(bars: Bar[], minutes: number): Bar[] {
  if (minutes <= 5) return bars;
  const out: Bar[] = [];
  let key = "";
  for (const b of bars) {
    const secOfDay = (b.t + IST) % 86400;
    const k = `${dayOf(b.t)}:${Math.floor((secOfDay - 33300) / (minutes * 60))}`;
    if (k !== key) {
      out.push({ ...b });
      key = k;
    } else {
      const o = out[out.length - 1];
      o.h = Math.max(o.h, b.h);
      o.l = Math.min(o.l, b.l);
      o.c = b.c;
      o.v += b.v;
    }
  }
  return out;
}
