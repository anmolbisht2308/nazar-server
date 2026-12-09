// Mutual fund compare. Everything here comes from free, public sources:
//   - AMFI's daily NAV file (every scheme, its category and fund house): the search list
//   - mfapi.in: full NAV history per AMFI scheme code
//   - Kuvera's public fund data (by ISIN): expense ratio, AUM, managers, risk, turnover
//   - holdings: Kuvera's public portfolio data for every fund (same month and sector labels for both sides),
//     with the AMCs' own files (SBI, PPFAS) as a fallback: see holdings.ts
// Nothing is personal advice: the page shows facts side by side.
import { getHoldings, type Holdings } from "./holdings.ts";

const UA = "Mozilla/5.0";
const DAY = 86_400_000;

async function get(url: string, ms = 12_000): Promise<Response> {
  const res = await fetch(url, { headers: { "user-agent": UA, accept: "application/json,text/plain,*/*" }, redirect: "follow", signal: AbortSignal.timeout(ms) });
  if (!res.ok) throw new Error(`${new URL(url).host}: HTTP ${res.status}`);
  return res;
}

/** A tiny TTL cache that also shares one in-flight request between callers. */
function cached<K, V>(ttl: number, load: (k: K) => Promise<V>, max = 300) {
  const m = new Map<K, { at: number; p: Promise<V> }>();
  return (k: K): Promise<V> => {
    const hit = m.get(k);
    if (hit && Date.now() - hit.at < ttl) return hit.p;
    if (m.size >= max) m.delete(m.keys().next().value as K);
    const p = load(k);
    m.set(k, { at: Date.now(), p });
    p.catch(() => m.delete(k));
    return p;
  };
}

// ---------- The scheme list (AMFI) ----------

export type Scheme = {
  code: number;
  isin: string | null;
  name: string; // "Parag Parikh Flexi Cap Fund"
  plan: "Direct" | "Regular";
  house: string; // "PPFAS Mutual Fund"
  category: string; // "Flexi Cap Fund"
  type: string; // "Equity", "Debt", "Hybrid", "Index Funds", "ETF", ...
  nav: number;
  navDate: string;
};

/** "Equity Schemes - Flexi Cap Fund" → { type: "Equity", category: "Flexi Cap Fund" } */
function splitCategory(s: string) {
  const [head, ...rest] = s.split(" - ");
  const tail = rest.join(" - ").trim();
  const type = head.replace(/Scheme(s)?/i, "").replace(/\(ETFs\)/, "").trim() || head;
  return { type: /Exchange Traded/i.test(type) ? "ETF" : type, category: tail || head.trim() };
}

const schemes = cached(12 * 3600_000, async () => {
  const text = await (await get("https://portal.amfiindia.com/spages/NAVAll.txt", 25_000)).text();
  const out: Scheme[] = [];
  let section = { type: "", category: "" };
  let house = "";
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const sec = line.match(/^Open Ended Schemes\s*\((.+)\)$/);
    if (sec) { section = splitCategory(sec[1]); continue; }
    if (/^(Close|Interval) Ended Schemes/.test(line)) { section = { type: "", category: "" }; continue; }
    const f = line.split(";");
    if (f.length < 6) { if (!/^Scheme Code/.test(line)) house = line; continue; }
    if (!section.type) continue; // closed-ended and interval schemes are left out
    const [code, isinA, isinB, name, plan, option, nav, date] = f.length >= 8 ? f : [f[0], f[1], f[2], f[3], "", "", f[4], f[5]];
    const full = `${name} ${plan} ${option}`;
    if (!/growth/i.test(full) || /idcw|dividend|bonus/i.test(option ?? "")) continue; // one row per fund and plan: Growth
    const isDirect = /direct/i.test(full);
    out.push({
      code: Number(code),
      isin: [isinA, isinB].find((x) => /^IN[A-Z0-9]{10}$/.test(x ?? "")) ?? null,
      name: tidy(name.replace(/\s*-\s*(Direct|Regular)\s*Plan.*$/i, "").replace(/\s*-\s*Growth.*$/i, "").replace(/\s+/g, " ").trim()),
      plan: isDirect ? "Direct" : "Regular",
      house,
      category: section.category,
      type: section.type,
      nav: Number(nav),
      navDate: date,
    });
  }
  return out;
});

/** "SBI SMALL CAP FUND" → "SBI Small Cap Fund" (short all-caps words like SBI, ICICI, ELSS stay). */
function tidy(name: string) {
  if (name !== name.toUpperCase()) return name;
  return name.replace(/\b([A-Z])([A-Z&]+)\b/g, (w, a: string, b: string) => (w.length <= 4 && !/^(FUND|CAP|PLAN|AND|THE|MID|TAX)$/.test(w) ? w : a + b.toLowerCase()));
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();

export async function searchFunds(q: string, limit = 12) {
  const list = await schemes(0);
  const words = norm(q).split(" ").filter(Boolean);
  if (!words.length) return [];
  const scored: { s: Scheme; score: number }[] = [];
  for (const s of list) {
    const hay = norm(`${s.name} ${s.house} ${s.category}`);
    if (!words.every((w) => hay.includes(w))) continue;
    const n = norm(s.name);
    let score = 0;
    if (n.startsWith(words.join(" "))) score += 40;
    for (const w of words) if (new RegExp(`\\b${w}`).test(n)) score += 10;
    if (s.plan === "Direct") score += 6;
    if (s.type === "Equity") score += 4;
    score -= n.length / 40;
    scored.push({ s, score });
  }
  return scored
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(({ s }) => ({ code: s.code, name: s.name, plan: s.plan, house: s.house, category: s.category, type: s.type }));
}

export async function schemeByCode(code: number) {
  return (await schemes(0)).find((s) => s.code === code) ?? null;
}

// ---------- NAV history (mfapi.in) ----------

type NavPoint = { t: number; v: number };

const navHistory = cached(6 * 3600_000, async (code: number): Promise<NavPoint[]> => {
  const j = (await (await get(`https://api.mfapi.in/mf/${code}`)).json()) as { data?: { date: string; nav: string }[] };
  const pts: NavPoint[] = [];
  for (const d of j.data ?? []) {
    const [dd, mm, yyyy] = d.date.split("-").map(Number);
    const v = Number(d.nav);
    if (v > 0) pts.push({ t: Date.UTC(yyyy, mm - 1, dd), v });
  }
  return pts.sort((a, b) => a.t - b.t);
});

/** NAV on or just before t (binary search). */
function navAt(pts: NavPoint[], t: number): NavPoint | null {
  let lo = 0, hi = pts.length - 1, best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (pts[mid].t <= t) { best = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return best >= 0 ? pts[best] : null;
}

function stats(pts: NavPoint[]) {
  const last = pts[pts.length - 1];
  const ret = (years: number) => {
    const from = navAt(pts, last.t - years * 365.25 * DAY);
    if (!from || from.t < pts[0].t || last.t - from.t < years * 360 * DAY) return null;
    return years <= 1 ? (last.v / from.v - 1) * 100 : (Math.pow(last.v / from.v, 1 / years) - 1) * 100;
  };
  // Risk over the last 3 years (or all there is), on weekly returns.
  const start = Math.max(pts[0].t, last.t - 3 * 365.25 * DAY);
  const weekly: number[] = [];
  let prev = navAt(pts, start);
  for (let t = start + 7 * DAY; t <= last.t; t += 7 * DAY) {
    const p = navAt(pts, t);
    if (p && prev) weekly.push(p.v / prev.v - 1);
    prev = p;
  }
  const mean = weekly.reduce((a, b) => a + b, 0) / (weekly.length || 1);
  const sd = Math.sqrt(weekly.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, weekly.length - 1));
  let peak = 0, maxDd = 0, ddFrom = 0, ddTo = 0, peakT = 0;
  for (const p of pts) {
    if (p.t < start) continue;
    if (p.v > peak) { peak = p.v; peakT = p.t; }
    const dd = (p.v / peak - 1) * 100;
    if (dd < maxDd) { maxDd = dd; ddFrom = peakT; ddTo = p.t; }
  }
  return {
    returns: { m1: ret(1 / 12), m6: ret(0.5), y1: ret(1), y3: ret(3), y5: ret(5), y10: ret(10) },
    volatility: weekly.length > 20 ? sd * Math.sqrt(52) * 100 : null,
    maxDrawdown: { pct: maxDd, from: ddFrom, to: ddTo },
    since: pts[0].t,
  };
}

// ---------- Fund facts (Kuvera, by ISIN) ----------

type Facts = { kuveraCode: string | null; expenseRatio: number | null; aumCr: number | null; managers: string[]; risk: string | null; launched: string | null; objective: string | null; minSip: number | null; lockInDays: number | null; exitLoad: string | null };

const facts = cached(24 * 3600_000, async (isin: string): Promise<Facts | null> => {
  try {
    const j = (await (await get(`https://mf.captnemo.in/kuvera/${isin}`)).json()) as any[];
    const x = Array.isArray(j) ? j[0] : null;
    if (!x) return null;
    const num = (v: unknown) => (v == null || v === "" || Number.isNaN(Number(v)) ? null : Number(v));
    return {
      kuveraCode: typeof x.code === "string" ? x.code : null,
      expenseRatio: num(x.expense_ratio),
      aumCr: num(x.aum) != null ? Math.round(num(x.aum)! / 10) : null, // Kuvera reports AUM in ₹ million
      managers: String(x.fund_manager ?? "").split(/;\s*/).filter(Boolean),
      risk: x.crisil_rating ?? null,
      launched: x.start_date ?? null,
      objective: x.investment_objective ?? null,
      minSip: num(x.sip_min),
      lockInDays: num(x.lock_in_period),
      exitLoad: x.exit_load ?? null,
    };
  } catch {
    return null;
  }
});

// ---------- Compare ----------

export type FundSide = {
  code: number;
  name: string;
  plan: string;
  house: string;
  category: string;
  type: string;
  isin: string | null;
  nav: { value: number; date: string };
  facts: Facts | null;
  stats: ReturnType<typeof stats> | null;
  holdings: Holdings | null;
};

async function side(code: number): Promise<FundSide | null> {
  const s = await schemeByCode(code);
  if (!s) return null;
  const factsAndHoldings = async () => {
    const f = s.isin ? await facts(s.isin) : null;
    return [f, await getHoldings(s, f?.kuveraCode ?? null).catch(() => null)] as const;
  };
  const [pts, [f, h]] = await Promise.all([navHistory(code).catch(() => []), factsAndHoldings()]);
  const last = pts[pts.length - 1];
  return {
    code,
    name: s.name,
    plan: s.plan,
    house: s.house,
    category: s.category,
    type: s.type,
    isin: s.isin,
    nav: last ? { value: last.v, date: new Date(last.t).toISOString().slice(0, 10) } : { value: s.nav, date: s.navDate },
    facts: f,
    stats: pts.length > 30 ? stats(pts) : null,
    holdings: h,
  };
}

/** ₹10,000 invested in both on the first day both existed (within the window), sampled weekly. */
function growth(a: NavPoint[], b: NavPoint[], years: number | null) {
  if (!a.length || !b.length) return null;
  const end = Math.min(a[a.length - 1].t, b[b.length - 1].t);
  let start = Math.max(a[0].t, b[0].t);
  if (years) start = Math.max(start, end - years * 365.25 * DAY);
  const a0 = navAt(a, start), b0 = navAt(b, start);
  if (!a0 || !b0 || end - start < 30 * DAY) return null;
  const step = end - start > 3 * 365 * DAY ? 7 * DAY : DAY;
  const t: number[] = [], va: number[] = [], vb: number[] = [];
  for (let x = start; x <= end; x += step) {
    const pa = navAt(a, x), pb = navAt(b, x);
    if (!pa || !pb) continue;
    t.push(x);
    va.push(Math.round((10_000 * pa.v) / a0.v));
    vb.push(Math.round((10_000 * pb.v) / b0.v));
  }
  if (t[t.length - 1] !== end) {
    t.push(end);
    va.push(Math.round((10_000 * navAt(a, end)!.v) / a0.v));
    vb.push(Math.round((10_000 * navAt(b, end)!.v) / b0.v));
  }
  return { start, end, t, a: va, b: vb };
}

export async function compareFunds(codeA: number, codeB: number) {
  const [a, b] = await Promise.all([side(codeA), side(codeB)]);
  if (!a || !b) return null;
  const [pa, pb] = await Promise.all([navHistory(codeA).catch(() => []), navHistory(codeB).catch(() => [])]);
  return {
    a,
    b,
    growth: { y1: growth(pa, pb, 1), y3: growth(pa, pb, 3), y5: growth(pa, pb, 5), max: growth(pa, pb, null) },
    time: Date.now(),
  };
}

