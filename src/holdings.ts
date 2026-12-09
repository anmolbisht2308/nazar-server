// Stock-level holdings from the AMCs' own SEBI monthly portfolio disclosures, fetched only where the
// AMC's robots.txt allows it:
//   - SBI Mutual Fund: one workbook with a sheet per scheme (www.sbimf.com/docs/default-source/scheme-portfolios/...)
//   - PPFAS Mutual Fund: one workbook per scheme, linked from amc.ppfas.com/downloads/portfolio-disclosure/
// Every other AMC: the web app reads the AMC's file in the browser (the user drops it in).
// NSE symbols come from NSE's public equity list (ISIN → symbol).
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

export async function symbolsFor(isins: string[]): Promise<Record<string, string>> {
  const m = await symbols().catch(() => new Map<string, string>());
  const out: Record<string, string> = {};
  for (const i of isins) { const s = m.get(i); if (s) out[i] = s; }
  return out;
}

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

export const autoHouses = ["SBI Mutual Fund", "PPFAS Mutual Fund"];

export async function getHoldings(s: Scheme): Promise<Holdings | null> {
  const src = s.house === "SBI Mutual Fund" ? sbi : s.house === "PPFAS Mutual Fund" ? ppfas : null;
  if (!src) return null;
  const { url, list } = await src();
  const p = bestMatch(s.name, list);
  if (!p) return null;
  return { asOf: p.asOf, source: url, items: await withSymbols(p.items) };
}
