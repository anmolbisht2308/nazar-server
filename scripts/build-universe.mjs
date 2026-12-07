// Builds src/data/universe.json: every NSE F&O stock with its Nifty 500 industry.
// Sources (both public NSE files): fo_mktlots.csv (F&O lot sizes) and ind_nifty500list.csv.
//   npm run universe
import { writeFileSync } from "node:fs";

const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36";
const get = async (url) => {
  const r = await fetch(url, { headers: { "user-agent": UA } });
  if (!r.ok) throw new Error(`${url} -> ${r.status}`);
  return r.text();
};
const INDICES = new Set(["NIFTY", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY", "NIFTYNXT50"]);

const fo = (await get("https://nsearchives.nseindia.com/content/fo/fo_mktlots.csv")).split(/\r?\n/).slice(1);
const n500 = (await get("https://nsearchives.nseindia.com/content/indices/ind_nifty500list.csv")).split(/\r?\n/).slice(1);

const meta = new Map();
for (const line of n500) {
  const cols = line.split(",");
  if (cols.length < 3) continue;
  const symbol = cols.at(-3).trim(), industry = cols.at(-4).trim(), name = cols.slice(0, -4).join(",").trim();
  meta.set(symbol, { name, industry });
}

const stocks = [];
for (const line of fo) {
  const cols = line.split(",").map((c) => c.trim());
  if (cols.length < 3 || !cols[1] || cols[1] === "Symbol") continue;
  const symbol = cols[1];
  if (INDICES.has(symbol) || symbol.startsWith("NIFTY")) continue;
  const lot = Number(cols[2]) || null;
  const m = meta.get(symbol);
  const name = m?.name ?? titleCase(cols[0]);
  let industry = m?.industry ?? (/\bbank\b/i.test(name) ? "Banks" : "Others");
  if (industry === "Financial Services" && /\bbank\b/i.test(name)) industry = "Banks";
  stocks.push({ symbol, name, industry, lot });
}
stocks.sort((a, b) => a.symbol.localeCompare(b.symbol));

function titleCase(s) {
  return s.toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase());
}

writeFileSync(new URL("../src/data/universe.json", import.meta.url), JSON.stringify({ builtAt: new Date().toISOString(), stocks }, null, 1));
console.log(`${stocks.length} F&O stocks, ${stocks.filter((s) => s.industry === "Others").length} without a Nifty 500 industry`);
