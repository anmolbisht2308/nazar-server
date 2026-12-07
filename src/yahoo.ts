// Free price data from Yahoo Finance's public chart endpoint (NSE tickers end in .NS).
// One request per symbol; the scanner runs ~10 at a time.
import type { Bar } from "./engine.ts";

// A full browser user-agent without Yahoo cookies gets HTTP 429; the short form is served.
const UA = process.env.YAHOO_UA ?? "Mozilla/5.0";
const HOSTS = ["query1.finance.yahoo.com", "query2.finance.yahoo.com"];

export type Chart = { bars: Bar[]; price: number; prevClose: number | null; time: number; name?: string };

export const yahooSymbol = (nse: string) => (nse.startsWith("^") || nse.endsWith(".NS") ? nse : `${nse}.NS`);

export async function fetchChart(symbol: string, interval: "5m" | "1d", range: string): Promise<Chart> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    const host = HOSTS[attempt % HOSTS.length];
    const url = `https://${host}/v8/finance/chart/${encodeURIComponent(yahooSymbol(symbol))}?interval=${interval}&range=${range}&includePrePost=false`;
    try {
      const res = await fetch(url, { headers: { "user-agent": UA, accept: "application/json" }, signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Error(`${symbol}: HTTP ${res.status}`);
      const json = (await res.json()) as any;
      const r = json?.chart?.result?.[0];
      if (!r?.timestamp) throw new Error(`${symbol}: no data`);
      const q = r.indicators.quote[0];
      const bars: Bar[] = [];
      for (let i = 0; i < r.timestamp.length; i++) {
        const o = q.open[i], h = q.high[i], l = q.low[i], c = q.close[i];
        if (o == null || h == null || l == null || c == null) continue;
        // Yahoo appends a flat, zero-volume 15:30 bar holding the closing-auction price. It isn't a
        // traded candle, and it fakes gaps and sweeps at the close, so intraday series drop it.
        if (interval !== "1d" && (r.timestamp[i] + 19800) % 86400 >= 55800 && o === h && h === l && l === c) continue;
        bars.push({ t: r.timestamp[i], o, h, l, c, v: q.volume[i] ?? 0 });
      }
      return {
        bars,
        price: r.meta.regularMarketPrice ?? bars[bars.length - 1]?.c,
        prevClose: r.meta.previousClose ?? r.meta.chartPreviousClose ?? null,
        time: r.meta.regularMarketTime ?? bars[bars.length - 1]?.t,
        name: r.meta.longName,
      };
    } catch (e) {
      lastErr = e;
      await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
    }
  }
  throw lastErr;
}

export async function pool<T, R>(items: T[], size: number, fn: (x: T) => Promise<R>): Promise<(R | null)[]> {
  const out: (R | null)[] = new Array(items.length).fill(null);
  let i = 0;
  await Promise.all(
    Array.from({ length: size }, async () => {
      while (i < items.length) {
        const k = i++;
        try {
          out[k] = await fn(items[k]);
        } catch {
          out[k] = null;
        }
      }
    }),
  );
  return out;
}
