// A minimal .xlsx reader with no dependencies: enough to read AMC portfolio disclosures.
// Works the same in Node 22 and in browsers (DecompressionStream "deflate-raw", TextDecoder).
// The web app keeps an identical copy in src/xlsx.ts: change both together.

export type Sheet = { name: string; rows: string[][] };

const td = new TextDecoder();

async function inflate(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** name → bytes for the entries we ask for (zip central directory walk). */
async function unzip(buf: Uint8Array, want: (name: string) => boolean): Promise<Map<string, Uint8Array>> {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--) if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error("Not an .xlsx file (no zip directory). Save it as .xlsx and try again.");
  const count = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  const out = new Map<string, Uint8Array>();
  for (let n = 0; n < count; n++) {
    if (dv.getUint32(p, true) !== 0x02014b50) break;
    const method = dv.getUint16(p + 10, true);
    const csize = dv.getUint32(p + 20, true);
    const nameLen = dv.getUint16(p + 28, true), extraLen = dv.getUint16(p + 30, true), commentLen = dv.getUint16(p + 32, true);
    const local = dv.getUint32(p + 42, true);
    const name = td.decode(buf.subarray(p + 46, p + 46 + nameLen));
    p += 46 + nameLen + extraLen + commentLen;
    if (!want(name)) continue;
    const start = local + 30 + dv.getUint16(local + 26, true) + dv.getUint16(local + 28, true);
    const raw = buf.subarray(start, start + csize);
    out.set(name, method === 0 ? raw : method === 8 ? await inflate(raw) : new Uint8Array());
  }
  return out;
}

const ENT: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const unescape = (s: string) =>
  s.replace(/&(#x?[0-9a-f]+|\w+);/gi, (m, e: string) => (e[0] === "#" ? String.fromCodePoint(e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : ENT[e] ?? m));
const texts = (xml: string) => [...xml.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((m) => unescape(m[1])).join("");

function colIndex(ref: string) {
  let n = 0;
  for (const ch of ref.replace(/\d+$/, "")) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

function parseSheet(xml: string, shared: string[]): string[][] {
  const rows: string[][] = [];
  for (const rm of xml.matchAll(/<row\b([^>]*)>([\s\S]*?)<\/row>/g)) {
    const r = Number(/\br="(\d+)"/.exec(rm[1])?.[1] ?? rows.length + 1) - 1;
    const row: string[] = [];
    let next = 0;
    for (const cm of rm[2].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = cm[1];
      const ref = /\br="([A-Z]+\d+)"/.exec(attrs)?.[1];
      const ci = ref ? colIndex(ref) : next;
      next = ci + 1;
      const body = cm[2] ?? "";
      const t = /\bt="(\w+)"/.exec(attrs)?.[1];
      const v = /<v>([\s\S]*?)<\/v>/.exec(body)?.[1];
      let val = "";
      if (t === "s") val = shared[Number(v)] ?? "";
      else if (t === "inlineStr") val = texts(body);
      else if (v != null) val = unescape(v);
      row[ci] = val.trim();
    }
    for (let i = 0; i < row.length; i++) row[i] ??= "";
    rows[r] = row;
  }
  for (let i = 0; i < rows.length; i++) rows[i] ??= [];
  return rows;
}

/** Every sheet of an .xlsx file as rows of strings (numbers stay as their stored text). */
export async function readXlsx(buf: Uint8Array): Promise<Sheet[]> {
  if (buf[0] === 0xd0 && buf[1] === 0xcf) throw new Error("This is an old .xls file. Open it in Excel or Google Sheets, save as .xlsx, and drop that in.");
  const files = await unzip(buf, (n) => n === "xl/workbook.xml" || n === "xl/_rels/workbook.xml.rels" || n === "xl/sharedStrings.xml" || /^xl\/worksheets\/[^/]+\.xml$/.test(n));
  const str = (n: string) => (files.has(n) ? td.decode(files.get(n)) : "");
  const shared = [...str("xl/sharedStrings.xml").matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => texts(m[1]));
  const rels = new Map([...str("xl/_rels/workbook.xml.rels").matchAll(/<Relationship\b[^>]*>/g)].map((m) => [/\bId="([^"]+)"/.exec(m[0])?.[1], /\bTarget="([^"]+)"/.exec(m[0])?.[1]]));
  const sheets: Sheet[] = [];
  for (const m of str("xl/workbook.xml").matchAll(/<sheet\b[^>]*>/g)) {
    const name = unescape(/\bname="([^"]*)"/.exec(m[0])?.[1] ?? "");
    const target = rels.get(/\br:id="([^"]+)"/.exec(m[0])?.[1]);
    if (!target) continue;
    const path = target.startsWith("/") ? target.slice(1) : `xl/${target.replace(/^\.\//, "")}`;
    if (!files.has(path)) continue;
    sheets.push({ name, rows: parseSheet(str(path), shared) });
  }
  return sheets;
}

// ---------- Portfolio disclosure → holdings ----------

export type Holding = { name: string; isin: string | null; symbol: string | null; sector: string | null; weight: number; kind: "equity" | "foreign" | "debt" | "other" };
export type Portfolio = { sheet: string; title: string; asOf: string | null; items: Holding[] };

const ISIN = /^[A-Z]{2}[A-Z0-9]{9}\d$/;

function kindOf(isin: string): Holding["kind"] {
  if (!isin.startsWith("IN")) return "foreign";
  // Indian equity shares: issuer type E (company) and security type 01 (equity shares).
  if (isin[2] === "E" && isin.slice(7, 9) === "01") return "equity";
  if (/^IN[EF]/.test(isin) && isin.slice(7, 9) === "01") return "equity";
  return "debt";
}

const MONTHS = "january february march april may june july august september october november december".split(" ");
const iso = (y: string | number, m: number, d: string | number) => `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
const month = (name: string) => MONTHS.findIndex((x) => x.startsWith(name.toLowerCase().slice(0, 3))) + 1;

/** The statement date from the sheet's top rows: "as on 30th November 2026", "November 30, 2026",
    "30.11.2026", or an Excel date serial in the cell after an "as on" label. */
function findAsOf(rows: string[][]): string | null {
  for (const row of rows.slice(0, 15))
    for (let i = 0; i < row.length; i++) {
      const s = row[i];
      let m = s.match(/(\d{1,2})(?:st|nd|rd|th)?[\s,-]+([A-Za-z]{3,9})[\s,-]+(\d{4})/);
      if (m && month(m[2]) > 0) return iso(m[3], month(m[2]), m[1]);
      m = s.match(/([A-Za-z]{3,9})\s+(\d{1,2}),?\s+(\d{4})/);
      if (m && month(m[1]) > 0) return iso(m[3], month(m[1]), m[2]);
      m = s.match(/(\d{1,2})[./-](\d{1,2})[./-](\d{4})/);
      if (m && /as on|as at|portfolio|statement/i.test(s)) return iso(m[3], Number(m[2]), m[1]);
      if (/as on|as at/i.test(s)) {
        const next = row.slice(i + 1).find(Boolean);
        if (next && /^\d{5}(\.\d+)?$/.test(next)) return new Date((Number(next) - 25569) * 86_400_000).toISOString().slice(0, 10);
      }
    }
  return null;
}

/** The scheme's name: the cell after a "Scheme name" label, else the first line that names a fund. */
function findTitle(rows: string[][], fallback: string): string {
  for (const row of rows)
    for (let i = 0; i < row.length; i++)
      if (/scheme name/i.test(row[i])) {
        const next = row.slice(i + 1).find(Boolean);
        if (next) return next;
      }
  return rows.flat().find((c) => /fund|scheme|plan/i.test(c) && !/^\S+ mutual fund$/i.test(c) && c.length < 200) ?? fallback;
}

/** Reads one sheet in the SEBI monthly-portfolio layout: a header row with ISIN, name, industry and "% to NAV". */
export function parsePortfolio(sheet: Sheet): Portfolio | null {
  const { rows } = sheet;
  let hr = -1, cIsin = -1, cName = -1, cInd = -1, cPct = -1;
  for (let r = 0; r < Math.min(rows.length, 40) && hr < 0; r++) {
    const row = rows[r].map((c) => c.toLowerCase().replace(/\s+/g, " "));
    const isin = row.findIndex((c) => /^isin/.test(c) || c === "isin code" || c === "isin no");
    const pct = row.findIndex((c) => /%|percent/.test(c) && /nav|net asset|aum|net assets/.test(c));
    if (isin >= 0 && pct >= 0) {
      hr = r; cIsin = isin; cPct = pct;
      cName = row.findIndex((c) => /name of (the )?(instrument|security|company|issuer)|^instrument|^company|^security|^name/.test(c));
      cInd = row.findIndex((c) => /industry|sector/.test(c));
    }
  }
  if (hr < 0) return null;
  if (cName < 0) cName = Math.max(0, cIsin - 1);
  const items: Holding[] = [];
  // Some files give weights as fractions (0.0859), most as percents (8.59): detect from the total.
  const raw: { name: string; isin: string; ind: string; w: number }[] = [];
  for (const row of rows.slice(hr + 1)) {
    const isin = (row[cIsin] ?? "").toUpperCase().replace(/\s/g, "");
    if (!ISIN.test(isin)) continue;
    const w = Number(String(row[cPct] ?? "").replace(/[%,\s]/g, ""));
    if (!Number.isFinite(w) || w <= 0) continue;
    raw.push({ name: row[cName] ?? isin, isin, ind: cInd >= 0 ? row[cInd] ?? "" : "", w });
  }
  if (!raw.length) return null;
  const total = raw.reduce((s, x) => s + x.w, 0);
  const scale = total < 2 ? 100 : 1;
  // The same ISIN can repeat (e.g. partly paid lines): merge.
  const byIsin = new Map<string, Holding>();
  for (const x of raw) {
    const prev = byIsin.get(x.isin);
    if (prev) { prev.weight += x.w * scale; continue; }
    const h: Holding = { name: x.name.replace(/\s+/g, " ").trim(), isin: x.isin, symbol: null, sector: x.ind.trim() || null, weight: x.w * scale, kind: kindOf(x.isin) };
    byIsin.set(x.isin, h);
    items.push(h);
  }
  for (const h of items) h.weight = Math.round(h.weight * 100) / 100;
  return { sheet: sheet.name, title: findTitle(rows.slice(0, hr), sheet.name).replace(/\s*\(.*$/, "").trim(), asOf: findAsOf(rows.slice(0, hr + 1)), items: items.sort((a, b) => b.weight - a.weight) };
}
