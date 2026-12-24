// Small helpers that copy Python / numpy / pandas behaviour.

/** numpy.round / Python round: half to even. */
export function roundHalfEven(x: number): number {
  if (!isFinite(x)) return x;
  const r = Math.round(x);
  if (Math.abs(x % 1) === 0.5) return 2 * Math.round(x / 2);
  return r;
}
/** Python f"{x:.{d}f}" (exact ties go to even). */
export function fixed(x: number, d: number): string {
  if (!isFinite(x)) return x > 0 ? 'inf' : x < 0 ? '-inf' : 'nan';
  const f = 10 ** d, y = x * f;
  if (Math.abs(y - Math.trunc(y)) === 0.5) return (roundHalfEven(y) / f).toFixed(d);
  return x.toFixed(d);
}
/** Python f"{n:,}" for integers. */
export const commas = (n: number) => Math.round(n).toLocaleString('en-US');
/** Python f"{x:g}". */
export function fmtG(x: number): string {
  if (!isFinite(x)) return String(x);
  return String(Number(x.toPrecision(6)));
}
export function mean(a: ArrayLike<number>): number {
  let s = 0, n = 0;
  for (let i = 0; i < a.length; i++) { const v = a[i]; if (!Number.isNaN(v)) { s += v; n++; } }
  return n ? s / n : NaN;
}
export function median(a: number[]): number {
  const v = a.filter(x => !Number.isNaN(x)).sort((x, y) => x - y);
  if (!v.length) return NaN;
  const m = v.length >> 1;
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}
/** numpy linear quantile of sorted values (numpy's _lerp form). */
export function quantileSorted(v: number[], q: number): number {
  if (!v.length) return NaN;
  const pos = q * (v.length - 1);
  const lo = Math.floor(pos), hi = Math.min(lo + 1, v.length - 1), t = pos - lo;
  const a = v[lo], b = v[hi], diff = b - a;
  return t >= 0.5 ? b - diff * (1 - t) : a + diff * t;
}
/** pandas Series.mode().iat[0] on strings: most frequent, ties -> smallest. */
export function modeStr(vals: string[]): string {
  const c = new Map<string, number>();
  for (const v of vals) c.set(v, (c.get(v) || 0) + 1);
  let best = '', bn = -1;
  for (const [v, n] of c) if (n > bn || (n === bn && v < best)) { best = v; bn = n; }
  return best;
}
export function modeNum(vals: number[]): number {
  const c = new Map<number, number>();
  for (const v of vals) c.set(v, (c.get(v) || 0) + 1);
  let best = NaN, bn = -1;
  for (const [v, n] of c) if (n > bn || (n === bn && v < best)) { best = v; bn = n; }
  return best;
}
export const cmpStr = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

// ---------------------------------------------------------------- periods (year * 12 + month - 1)
export const perStr = (p: number) => `${Math.floor(p / 12)}-${String((p % 12) + 1).padStart(2, '0')}`;
export const mkPer = (y: number, m: number) => y * 12 + m - 1;

const MON: Record<string, number> = { JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6, JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12 };
export const monthOf = (name: string) => MON[name.toUpperCase().replace(/[^A-Z]/g, '').slice(0, 3)];

const yy = (y: number) => (y < 100 ? (y <= 76 ? 2000 + y : 1900 + y) : y);
const ok = (y: number, m: number, d: number) => m >= 1 && m <= 12 && d >= 1 && d <= 31 && y >= 1000 && y <= 9999;
const monWord = (w: string) => MON[w.slice(0, 3).toUpperCase()];

/** Date text -> period (year*12+month-1), or NaN. Covers the formats pandas reads with format="mixed"
 *  for sales exports: ISO, m/d/y, d-Mon-y, Mon d y, Mon y, yyyymmdd, Excel-style "yyyy-mm". */
export function parsePeriod(s: string | null | undefined): number {
  if (s == null) return NaN;
  s = String(s).trim();
  if (!s) return NaN;
  let m: RegExpMatchArray | null;
  if ((m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[ T].*)?$/))) {
    const [y, mo, d] = [+m[1], +m[2], +m[3]];
    return ok(y, mo, d) ? mkPer(y, mo) : NaN;
  }
  if ((m = s.match(/^(\d{4})[-/.](\d{1,2})$/))) return ok(+m[1], +m[2], 1) ? mkPer(+m[1], +m[2]) : NaN;
  if ((m = s.match(/^(\d{4})(\d{2})(\d{2})$/))) return ok(+m[1], +m[2], +m[3]) ? mkPer(+m[1], +m[2]) : NaN;
  if ((m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})(?:[ T].*)?$/))) {
    let a = +m[1], b = +m[2];
    const y = yy(+m[3]);
    if (a > 12 && b <= 12) [a, b] = [b, a]; // day first when the first number cannot be a month
    return ok(y, a, b) ? mkPer(y, a) : NaN;
  }
  if ((m = s.match(/^(\d{1,2})[-\s/.]+([A-Za-z]{3,})\.?[-\s/.,]+(\d{2}|\d{4})(?:[ T].*)?$/))) {
    const mo = monWord(m[2]), y = yy(+m[3]);
    return mo && ok(y, mo, +m[1]) ? mkPer(y, mo) : NaN;
  }
  if ((m = s.match(/^(?:[A-Za-z]+,?\s+)?([A-Za-z]{3,})\.?[-\s/]+(\d{1,2})(?:st|nd|rd|th)?,?[-\s/]+(\d{4})(?:[ T].*)?$/))) {
    const mo = monWord(m[1]);
    return mo && ok(+m[3], mo, +m[2]) ? mkPer(+m[3], mo) : NaN;
  }
  if ((m = s.match(/^([A-Za-z]{3,})\.?[-\s/,]+(\d{4}|\d{2})$/))) {
    const mo = monWord(m[1]), y = yy(+m[2]);
    return mo && ok(y, mo, 1) ? mkPer(y, mo) : NaN;
  }
  return NaN;
}
/** Year of a parsed date text (needed for the sheet-month rule). */
export const perYear = (p: number) => Math.floor(p / 12);

const NUM = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;
/** pandas.to_numeric(errors="coerce") on text with commas removed. */
export function toNum(v: string | null | undefined): number {
  if (v == null) return NaN;
  const s = String(v).replace(/,/g, '').trim();
  if (NUM.test(s)) return Number(s);
  const l = s.toLowerCase();
  if (l === 'inf' || l === '+inf' || l === 'infinity') return Infinity;
  if (l === '-inf' || l === '-infinity') return -Infinity;
  return NaN;
}

/** Seeded random numbers (mulberry32) for the scatter sample. */
export function rng(seed: number) {
  return () => {
    seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Text that Excel would run as a formula (it starts with =, +, - or @) gets an apostrophe in front, so Excel shows it as text.
 *  Part numbers and names come from the loaded files. docs/index.html has the same rule for the lists that the page makes. */
export const noFormula = (s: string) => (/^\s*[=+\-@]|^[\t\r\n]/.test(s) ? "'" + s : s);
/** One value -> one cell of a CSV file. */
export function csvCell(v: unknown): string {
  if (v == null || (typeof v === 'number' && Number.isNaN(v))) return '';
  const s = typeof v === 'string' ? noFormula(v) : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** CSV text -> rows of cells; "" -> null (pandas keep_default_na=False, na_values=[""]).
 *  With header=None pandas takes the width from the first line and skips longer lines. */
export function parseCsv(text: string, skipLonger = true): (string | null)[][] {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const rows: (string | null)[][] = [];
  let row: (string | null)[] = [], cell = '', q = false, quoted = false, i = 0;
  const n = text.length;
  const endCell = () => { row.push(cell === '' && !quoted ? null : cell); cell = ''; quoted = false; };
  const endRow = () => {
    endCell();
    if (!(row.length === 1 && row[0] === null)) rows.push(row); // pandas skips blank lines
    row = [];
  };
  while (i < n) {
    const c = text[i];
    if (q) {
      if (c === '"') {
        if (text[i + 1] === '"') { cell += '"'; i += 2; continue; }
        q = false; i++; continue;
      }
      cell += c; i++; continue;
    }
    if (c === '"') { q = true; quoted = true; i++; continue; }
    if (c === ',') { endCell(); i++; continue; }
    if (c === '\r') { endRow(); i += text[i + 1] === '\n' ? 2 : 1; continue; }
    if (c === '\n') { endRow(); i++; continue; }
    cell += c; i++;
  }
  if (cell !== '' || row.length || quoted) endRow();
  if (!rows.length) return rows;
  const w = rows[0].length;
  const out: (string | null)[][] = [];
  for (const r of rows) {
    if (r.length > w && skipLonger) continue;
    while (r.length < w) r.push(null);
    out.push(r);
  }
  // quoted "" is still NaN for pandas
  for (const r of out) for (let j = 0; j < r.length; j++) if (r[j] === '') r[j] = null;
  return out;
}
