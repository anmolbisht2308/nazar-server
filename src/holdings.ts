// Stock-level holdings for a scheme.
//   1. Kuvera's public portfolio data (api.kuvera.in fund_portfolio_holdings), for every AMC: ISIN, NSE ticker,
//      sector and % of AUM. Both funds in a comparison then share one portfolio month and one set of sector labels.
//      Kuvera's terms restrict reuse of its data; the owner chose to use it for this free, noindex personal tool.
//   2. Fallback when Kuvera has nothing: the AMCs' own SEBI monthly disclosures where robots.txt allows fetching
//      them: SBI (one workbook, a sheet per scheme) and PPFAS (one file per scheme). NSE symbols for those come
//      from NSE's public equity list (ISIN → symbol).
import type { Scheme } from "./funds.ts";
import { parsePortfolio, readXlsx, type Holding, type Portfolio } from "./xlsx.ts";

export type { Holding };
export type Holdings = { asOf: string | null; source: string; items: Holding[] };

const UA = "Mozilla/5.0";
const HOUR = 3600_000;

async function fetchBytes(url: string, ms = 25_000): Promise<Uint8Array | null> {
  const res = await fetch(url, { headers: { "user-agent": UA }, signal: AbortSignal.timeout(ms) });
  if (!res.ok) return null;
  return new Uint8Array(await res.arrayBuffer());
}

function memo<T>(ttl: number, load: () => Promise<T>) {
  let at = 0;
  let p: Promise<T> | null = null;
  return () => {
    if (!p || Date.now() - at > ttl) {
      at = Date.now();
      p = load();
      p.catch(() => { p = null; });
    }
    return p;
  };
}

// ---------- ISIN → NSE symbol ----------

const symbols = memo(24 * HOUR, async () => {
  const res = await fetch("https://nsearchives.nseindia.com/content/equities/EQUITY_L.csv", { headers: { "user-agent": UA }, signal: AbortSignal.timeout(20_000) });
  const m = new Map<string, string>();
  if (!res.ok) return m;
  for (const line of (await res.text()).split(/\r?\n/).slice(1)) {
    const f = line.split(",");
    if (f.length >= 7 && /^IN[A-Z0-9]{10}$/.test(f[6]?.trim())) m.set(f[6].trim(), f[0].trim());
  }
  return m;
});

async function withSymbols(items: Holding[]): Promise<Holding[]> {
  const m = await symbols().catch(() => new Map<string, string>());
  return items.map((h) => ({ ...h, symbol: h.isin ? m.get(h.isin) ?? null : null }));
}

// ---------- Month-ends to try (newest first) ----------

const MONTHS = "january february march april may june july august september october november december".split(" ");
function monthEnds(n: number) {
  const out: { y: number; m: number; d: number }[] = [];
  const now = new Date();
  for (let k = 0; k < n; k++) {
    const last = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - k, 0)); // last day of the previous month, then earlier
    out.push({ y: last.getUTCFullYear(), m: last.getUTCMonth(), d: last.getUTCDate() });
  }
  return out;
}
const ordinal = (d: number) => `${d}${d % 10 === 1 && d !== 11 ? "st" : d % 10 === 2 && d !== 12 ? "nd" : d % 10 === 3 && d !== 13 ? "rd" : "th"}`;

// ---------- SBI ----------

const sbi = memo(12 * HOUR, async (): Promise<{ url: string; list: Portfolio[] }> => {
  for (const { y, m, d } of monthEnds(3)) {
    const url = `https://www.sbimf.com/docs/default-source/scheme-portfolios/all-schemes-monthly-portfolio---as-on-${ordinal(d)}-${MONTHS[m]}-${y}.xlsx`;
    const buf = await fetchBytes(url).catch(() => null);
    if (!buf || buf.length < 10_000) continue;
    const list = (await readXlsx(buf)).map(parsePortfolio).filter((p): p is Portfolio => !!p);
    if (list.length) return { url, list };
  }
  throw new Error("No SBI portfolio file found for the last 3 month-ends");
});

// ---------- PPFAS ----------

const ppfas = memo(12 * HOUR, async (): Promise<{ url: string; list: Portfolio[] }> => {
  const page = await (await fetch("https://amc.ppfas.com/downloads/portfolio-disclosure/", { headers: { "user-agent": UA }, signal: AbortSignal.timeout(20_000) })).text();
  const links = [...page.matchAll(/href="([^"]*\/portfolio-disclosure\/\d{4}\/([A-Z]+)_PPFAS_Monthly_Portfolio_Report_([A-Za-z]+)_(\d+)_(\d{4})\.xlsx)/g)];
  // Newest month first; one file per scheme code.
  const dated = links.map((l) => ({ path: l[1], code: l[2], t: Date.UTC(Number(l[5]), MONTHS.indexOf(l[3].toLowerCase()), Number(l[4])) }));
  const newest = Math.max(...dated.map((x) => x.t));
  const latest = dated.filter((x) => x.t === newest).filter((x, i, a) => a.findIndex((y) => y.code === x.code) === i);
  const list: Portfolio[] = [];
  for (const f of latest) {
    const buf = await fetchBytes(new URL(f.path, "https://amc.ppfas.com").href).catch(() => null);
    if (!buf) continue;
    for (const s of await readXlsx(buf)) { const p = parsePortfolio(s); if (p) list.push(p); }
  }
  if (!list.length) throw new Error("No PPFAS portfolio files found");
  return { url: "https://amc.ppfas.com/downloads/portfolio-disclosure/", list };
});

// ---------- Matching a scheme to a sheet ----------

const STOP = new Set(["fund", "the", "plan", "scheme", "direct", "regular", "growth", "option", "of", "erstwhile", "known", "as", "formerly", "mutual"]);
const tokens = (s: string) =>
  s.toLowerCase().replace(/&/g, " and ").replace(/\bmid\s*cap\b/g, "midcap").replace(/\bsmall\s*cap\b/g, "smallcap").replace(/\blarge\s*cap\b/g, "largecap").replace(/\bflexi\s*cap\b/g, "flexicap").replace(/\bmulti\s*cap\b/g, "multicap")
    .replace(/[^a-z0-9 ]+/g, " ").split(/\s+/).filter((w) => w && !STOP.has(w));

export function bestMatch(name: string, list: Portfolio[]): Portfolio | null {
  const want = tokens(name);
  let best: Portfolio | null = null, bestScore = 0;
  for (const p of list) {
    const have = tokens(p.title);
    if (!have.length) continue;
    const hit = want.filter((w) => have.includes(w)).length;
    const score = hit / Math.max(want.length, have.length);
    if (score > bestScore) { bestScore = score; best = p; }
  }
  return bestScore >= 0.75 ? best : null;
}

// ---------- Kuvera ----------

type KuveraRow = { portfolio_date: string; sector_name: string | null; company_name: string | null; security_name: string | null; security_asset_class: string | null; percentage_to_aum: number | null; holding_isin: string | null; country_id: string | null; ticker: string | null };

const kuveraCache = new Map<string, { at: number; p: Promise<Holdings | null> }>();

function kuvera(code: string): Promise<Holdings | null> {
  const hit = kuveraCache.get(code);
  if (hit && Date.now() - hit.at < 12 * HOUR) return hit.p;
  if (kuveraCache.size > 400) kuveraCache.delete(kuveraCache.keys().next().value as string);
  const p = (async () => {
    const url = `https://api.kuvera.in/mf/api/v5/fund_portfolio_holdings/${encodeURIComponent(code)}.json`;
    const res = await fetch(url, { headers: { "user-agent": UA, accept: "application/json" }, signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`Kuvera holdings: HTTP ${res.status}`);
    const j = (await res.json()) as Record<string, KuveraRow[]>;
    const rows = j[code] ?? Object.values(j)[0] ?? [];
    const byKey = new Map<string, Holding>();
    let asOf: string | null = null;
    for (const r of rows) {
      const w = Number(r.percentage_to_aum);
      if (!Number.isFinite(w) || w <= 0) continue;
      if (r.portfolio_date && (!asOf || r.portfolio_date > asOf)) asOf = r.portfolio_date;
      const isin = r.holding_isin && /^[A-Z]{2}[A-Z0-9]{9}\d$/.test(r.holding_isin) ? r.holding_isin : null;
      const equity = /^equity$/i.test(r.security_asset_class ?? "");
      const kind: Holding["kind"] = equity ? (r.country_id && r.country_id !== "IND") || (isin && !isin.startsWith("IN")) ? "foreign" : "equity" : isin ? "debt" : "other";
      const name = (r.company_name || r.security_name || isin || "Other").replace(/\s+/g, " ").trim();
      const key = isin ?? `${kind}:${name.toLowerCase()}`;
      const prev = byKey.get(key);
      if (prev) { prev.weight += w; continue; }
      byKey.set(key, { name, isin, symbol: r.ticker?.trim() || null, sector: equity ? r.sector_name || null : null, weight: w, kind });
    }
    const items = [...byKey.values()].map((h) => ({ ...h, weight: Math.round(h.weight * 100) / 100 })).sort((a, b) => b.weight - a.weight);
    return items.length ? { asOf, source: "Kuvera", items } : null;
  })();
  kuveraCache.set(code, { at: Date.now(), p });
  p.catch(() => kuveraCache.delete(code));
  return p;
}

export async function getHoldings(s: Scheme, kuveraCode: string | null): Promise<Holdings | null> {
  if (kuveraCode) {
    const k = await kuvera(kuveraCode).catch(() => null);
    if (k) return k;
  }
  const src = s.house === "SBI Mutual Fund" ? sbi : s.house === "PPFAS Mutual Fund" ? ppfas : null;
  if (!src) return null;
  const { url, list } = await src();
  const p = bestMatch(s.name, list);
  if (!p) return null;
  return { asOf: p.asOf, source: url, items: await withSymbols(p.items) };
}
