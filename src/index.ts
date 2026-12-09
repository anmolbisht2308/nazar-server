// Nazar API. No framework, no runtime dependencies (Node 22 runs the .ts files directly).
//   GET /api/board                 ranked boards, sectors, indices
//   GET /api/flow                  every stock's path today (% from previous close, 5-minute grid)
//   GET /api/sectors               every stock's and Nifty's return over 1D / 1W / 1M / 3M
//   GET /api/stock/:symbol?tf=5m   candles (5m | 15m | 1h | 1d), VWAP and the full analysis
//   GET /api/funds/search?q=       mutual fund search (AMFI list, Growth option)
//   GET /api/funds/compare?a=&b=   two funds side by side (AMFI codes): facts, returns, risk, growth, holdings
//   GET /api/funds/symbols?isin=   NSE symbols for up to 300 ISINs (for holdings read in the browser)
//   GET /health
// WEB_ORIGIN: comma-separated origins allowed to call the API from a browser.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { gzipSync } from "node:zlib";
import { dayOf, resample } from "./engine.ts";
import { compareFunds, searchFunds } from "./funds.ts";
import { symbolsFor } from "./holdings.ts";
import { getBoard, getFlow, getSectors, getStock, startTimer } from "./scanner.ts";

const PORT = Number(process.env.PORT ?? 3700);
const ORIGINS = new Set(
  (process.env.WEB_ORIGIN ?? "http://localhost:5173,http://localhost:4173").split(",").map((s) => s.trim().replace(/\/$/, "")).filter(Boolean),
);

function headers(req: IncomingMessage): Record<string, string> {
  const h: Record<string, string> = { "x-content-type-options": "nosniff" };
  const origin = String(req.headers.origin ?? "");
  if (origin && ORIGINS.has(origin)) {
    h["access-control-allow-origin"] = origin;
    h["access-control-allow-methods"] = "GET, OPTIONS";
    h["access-control-max-age"] = "86400";
    h["vary"] = "origin, accept-encoding";
  }
  return h;
}

// Prices come from Yahoo as float32 noise (4178.7001953125): round every fraction to 2 places.
const round = (_k: string, v: unknown) => (typeof v === "number" && !Number.isInteger(v) ? Math.round(v * 100) / 100 : v);

function json(req: IncomingMessage, res: ServerResponse, status: number, data: unknown) {
  const h: Record<string, string> = { ...headers(req), "content-type": "application/json", "cache-control": "no-store" };
  let out = Buffer.from(JSON.stringify(data, round));
  if (out.length > 1024 && /\bgzip\b/.test(String(req.headers["accept-encoding"] ?? ""))) {
    out = gzipSync(out);
    h["content-encoding"] = "gzip";
  }
  res.writeHead(status, h).end(out);
}

const r2 = (x: number) => Math.round(x * 100) / 100;

async function stockPayload(symbol: string, tf: string) {
  const s = await getStock(symbol);
  if (!s) return null;
  const minutes = tf === "15m" ? 15 : tf === "1h" ? 60 : 5;
  const src = tf === "1d" ? s.daily : resample(s.bars, minutes);
  const candles = src.map((b) => ({ t: b.t, o: r2(b.o), h: r2(b.h), l: r2(b.l), c: r2(b.c), v: b.v }));
  // VWAP for each intraday session in view.
  const vwap: { t: number; v: number }[] = [];
  if (tf !== "1d") {
    let day = -1, pv = 0, vol = 0;
    for (const b of s.bars) {
      const d = dayOf(b.t);
      if (d !== day) { day = d; pv = 0; vol = 0; }
      pv += ((b.h + b.l + b.c) / 3) * b.v;
      vol += b.v;
      if (vol > 0) vwap.push({ t: b.t, v: r2(pv / vol) });
    }
  }
  return { symbol, name: s.meta.name, industry: s.meta.industry, lot: s.meta.lot, tf, candles, vwap: minutes === 5 ? vwap : [], analysis: s.analysis, time: s.time };
}

createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://x");
  try {
    if (req.method === "OPTIONS") return res.writeHead(204, headers(req)).end();
    if (req.method !== "GET" && req.method !== "HEAD") return json(req, res, 405, { error: "Method not allowed" });
    if (url.pathname === "/health" || url.pathname === "/api/health") return json(req, res, 200, { ok: true });
    if (url.pathname === "/api/board") return json(req, res, 200, await getBoard());
    if (url.pathname === "/api/flow") return json(req, res, 200, await getFlow());
    if (url.pathname === "/api/sectors") return json(req, res, 200, await getSectors());
    if (url.pathname === "/api/funds/search") return json(req, res, 200, { results: await searchFunds((url.searchParams.get("q") ?? "").slice(0, 80)) });
    if (url.pathname === "/api/funds/compare") {
      const a = Number(url.searchParams.get("a")), b = Number(url.searchParams.get("b"));
      if (!Number.isInteger(a) || !Number.isInteger(b) || a <= 0 || b <= 0) return json(req, res, 400, { error: "Pick two funds" });
      const c = await compareFunds(a, b);
      return c ? json(req, res, 200, c) : json(req, res, 404, { error: "Fund not found in AMFI's list" });
    }
    if (url.pathname === "/api/funds/symbols") {
      const isins = (url.searchParams.get("isin") ?? "").split(",").map((s) => s.trim().toUpperCase()).filter((s) => /^IN[A-Z0-9]{10}$/.test(s)).slice(0, 300);
      return json(req, res, 200, { symbols: await symbolsFor(isins) });
    }
    const m = url.pathname.match(/^\/api\/stock\/([A-Z0-9&_%-]+)$/i);
    if (m) {
      const tf = ["5m", "15m", "1h", "1d"].includes(url.searchParams.get("tf") ?? "") ? url.searchParams.get("tf")! : "5m";
      const p = await stockPayload(decodeURIComponent(m[1]).toUpperCase(), tf);
      return p ? json(req, res, 200, p) : json(req, res, 404, { error: "Not an F&O stock" });
    }
    if (url.pathname === "/") return json(req, res, 200, { name: "Nazar API", endpoints: ["/api/board", "/api/flow", "/api/sectors", "/api/stock/:symbol?tf=5m|15m|1h|1d", "/api/funds/search?q=", "/api/funds/compare?a=&b=", "/api/funds/symbols?isin="] });
    json(req, res, 404, { error: "Not found" });
  } catch (e) {
    console.error(e);
    json(req, res, 502, { error: "Price source did not answer. Try again in a moment." });
  }
}).listen(PORT, () => {
  console.log(`Nazar API on http://localhost:${PORT} (CORS: ${[...ORIGINS].join(", ") || "none"})`);
  if (process.env.ALWAYS_ON === "1") startTimer();
});
