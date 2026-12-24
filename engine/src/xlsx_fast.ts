// Fast .xlsx reader for large sales exports. It reads only what the planner needs: cell text per sheet,
// in the same form SheetJS sheet_to_csv gives (numbers with their decimal places, dates as text).
// It uses the browser's own unzip (DecompressionStream). It does not read other formats (.xls, .xlsb, .ods).
import type { RawTable } from './pipeline';

type Entry = { name: string; method: number; csize: number; offset: number };

function zipEntries(b: Uint8Array): Map<string, Entry> {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let eocd = -1;
  for (let i = b.length - 22; i >= Math.max(0, b.length - 65557); i--) if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('not a zip file');
  const n = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  if (p === 0xffffffff) throw new Error('zip64 is not supported');
  const out = new Map<string, Entry>();
  const td = new TextDecoder();
  for (let k = 0; k < n; k++) {
    if (dv.getUint32(p, true) !== 0x02014b50) throw new Error('bad zip directory');
    const method = dv.getUint16(p + 10, true), csize = dv.getUint32(p + 20, true);
    const nl = dv.getUint16(p + 28, true), xl = dv.getUint16(p + 30, true), cl = dv.getUint16(p + 32, true);
    const offset = dv.getUint32(p + 42, true);
    const name = td.decode(b.subarray(p + 46, p + 46 + nl));
    out.set(name.replace(/^\//, ''), { name, method, csize, offset });
    p += 46 + nl + xl + cl;
  }
  return out;
}

async function unzip(b: Uint8Array, e: Entry): Promise<string> {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const o = e.offset;
  if (dv.getUint32(o, true) !== 0x04034b50) throw new Error('bad zip entry');
  const start = o + 30 + dv.getUint16(o + 26, true) + dv.getUint16(o + 28, true);
  const data = b.subarray(start, start + e.csize);
  if (e.method === 0) return new TextDecoder().decode(data);
  if (e.method !== 8) throw new Error('unsupported zip compression');
  const ds = new (globalThis as any).DecompressionStream('deflate-raw');
  const buf = await new Response(new Blob([data as unknown as BlobPart]).stream().pipeThrough(ds)).arrayBuffer();
  return new TextDecoder().decode(buf);
}

const ENT: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
function unxml(s: string): string {
  if (s.indexOf('&') >= 0) s = s.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_, c) =>
    c[0] === '#' ? String.fromCodePoint(c[1] === 'x' ? parseInt(c.slice(2), 16) : +c.slice(1)) : ENT[c]);
  if (s.indexOf('_x') >= 0) s = s.replace(/_x([0-9A-Fa-f]{4})_/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
  return s;
}
/** Text of all <t> elements inside a fragment (shared string or inline string; rich-text runs joined). */
function tText(x: string): string {
  let out = '', i = 0;
  for (;;) {
    const a = x.indexOf('<t', i);
    if (a < 0) break;
    const c = x.charCodeAt(a + 2);
    if (c !== 62 && c !== 32) { i = a + 2; continue; } // <t> or <t ...>, not <tag>
    const gt = x.indexOf('>', a);
    if (x.charCodeAt(gt - 1) === 47) { i = gt + 1; continue; } // <t/>
    const z = x.indexOf('</t>', gt);
    out += x.slice(gt + 1, z);
    i = z + 4;
  }
  return unxml(out);
}
function attr(tag: string, name: string): string | null {
  const k = tag.indexOf(' ' + name + '="');
  if (k < 0) return null;
  const s = k + name.length + 3;
  return tag.slice(s, tag.indexOf('"', s));
}

// ---------------------------------------------------------------- number formats
const BUILTIN: Record<number, string> = {
  0: 'General', 1: '0', 2: '0.00', 3: '#,##0', 4: '#,##0.00', 9: '0%', 10: '0.00%', 11: '0.00E+00', 12: '# ?/?', 13: '# ??/??',
  14: 'm/d/yy', 15: 'd-mmm-yy', 16: 'd-mmm', 17: 'mmm-yy', 18: 'h:mm AM/PM', 19: 'h:mm:ss AM/PM', 20: 'h:mm', 21: 'h:mm:ss',
  22: 'm/d/yy h:mm', 37: '#,##0 ;(#,##0)', 38: '#,##0 ;[Red](#,##0)', 39: '#,##0.00;(#,##0.00)', 40: '#,##0.00;[Red](#,##0.00)',
  41: '_(* #,##0_);_(* (#,##0);_(* "-"_);_(@_)', 42: '_("$"* #,##0_);_("$"* (#,##0);_("$"* "-"_);_(@_)',
  43: '_(* #,##0.00_);_(* (#,##0.00);_(* "-"??_);_(@_)', 44: '_("$"* #,##0.00_);_("$"* (#,##0.00);_("$"* "-"??_);_(@_)',
  45: 'mm:ss', 46: '[h]:mm:ss', 47: 'mmss.0', 48: '##0.0E+0', 49: '@',
};
type Fmt = { date: boolean; dec: number; pct: boolean; general: boolean; text: boolean; zeroDash: boolean };
function compile(code: string): Fmt {
  const sec = code.split(/;(?=(?:[^"]*"[^"]*")*[^"]*$)/);
  const first = sec[0].replace(/"[^"]*"|\\.|\[[^\]]*\]|_.|\*./g, '');
  const general = /^general$/i.test(first.trim()) || code === '';
  const date = !general && /[ymdhs]/i.test(first.replace(/E[+-]/gi, ''));
  const m = first.match(/0\.(0+)/) || first.match(/[#?]\.([#?0]+)/);
  const zero = sec[2] ?? '';
  return { date, dec: m ? m[1].length : 0, pct: first.includes('%'), general, text: first.trim() === '@',
    zeroDash: /"-"|^\s*-\s*$/.test(zero.replace(/_.|\*./g, '')) };
}
/** Number text the way SheetJS shows the cell. Only the value matters to the planner, so the text is
 *  plain (no thousands separators, no padding): the value has the format's decimal places. */
function numText(v: number, f: Fmt, date1904: boolean): string {
  if (f.date) return serialDate(v, date1904);
  if (f.text) return generalNum(v);
  if (f.general) return generalNum(v);
  if (v === 0 && f.zeroDash) return '-';
  const x = f.pct ? v * 100 : v;
  // SheetJS rounds half away from zero at the format's decimal places
  const p = 10 ** f.dec, r = Math.sign(x) * Math.round(Math.abs(x) * p) / p;
  return (f.pct ? r.toFixed(f.dec) + '%' : r.toFixed(f.dec));
}
/** SheetJS "General" for numbers: integers as is; others to at most 10 significant digits after the point. */
function generalNum(v: number): string {
  if (Number.isInteger(v) && Math.abs(v) < 1e11) return String(v);
  const a = Math.abs(v);
  if (a >= 1e11 || (a > 0 && a < 1e-9)) {
    // exponent form, 6 significant digits like Excel
    return v.toExponential(5).replace(/\.?0+e/, 'E').replace(/E([+-])(\d)$/, 'E$10$2').replace('e', 'E');
  }
  let s = v.toPrecision(11);
  if (s.includes('e')) s = String(Number(s));
  if (s.includes('.')) s = s.replace(/0+$/, '').replace(/\.$/, '');
  // Excel General shows at most 11 characters for the number
  if (s.replace('-', '').length > 11) { const d = Math.max(0, 10 - String(Math.trunc(a)).length); s = String(Number(v.toFixed(d))); }
  return s;
}
function serialDate(v: number, date1904: boolean): string {
  let d = Math.floor(v + 1e-9);
  if (date1904) d += 1462;
  if (d === 60) return '1900-02-29';
  if (d < 60) d += 1;
  const ms = Date.UTC(1899, 11, 30) + d * 86400000;
  const dt = new Date(ms);
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}
function colIndex(ref: string): number {
  let c = 0;
  for (let i = 0; i < ref.length; i++) {
    const k = ref.charCodeAt(i);
    if (k < 65 || k > 90) break;
    c = c * 26 + (k - 64);
  }
  return c - 1;
}

function parseSheet(x: string, sst: string[], fmts: Fmt[], date1904: boolean): (string | null)[][] {
  const rows: (string | null)[][] = [];
  let minC = Infinity, maxC = -1, minR = Infinity, maxR = -1;
  const dim = x.match(/<dimension ref="([A-Z]+)(\d+)(?::([A-Z]+)(\d+))?"/);
  if (dim) { minC = colIndex(dim[1]); minR = +dim[2] - 1; maxC = dim[3] ? colIndex(dim[3]) : minC; maxR = dim[4] ? +dim[4] - 1 : minR; }
  const cells: [number, number, string][] = [];
  let i = x.indexOf('<sheetData');
  if (i < 0) return rows;
  const end = x.indexOf('</sheetData>', i);
  let r = -1, cNext = 0;
  while (i < end) {
    const lt = x.indexOf('<', i + 1);
    if (lt < 0 || lt >= end) break;
    i = lt;
    const ch = x.charCodeAt(lt + 1);
    if (ch === 114 && x.charCodeAt(lt + 2) === 111) { // <row
      const gt = x.indexOf('>', lt);
      const rr = attr(x.slice(lt, gt), 'r');
      r = rr ? +rr - 1 : r + 1;
      cNext = 0;
      i = gt;
      continue;
    }
    if (ch !== 99 || (x.charCodeAt(lt + 2) !== 32 && x.charCodeAt(lt + 2) !== 62 && x.charCodeAt(lt + 2) !== 47)) continue; // <c
    const gt = x.indexOf('>', lt);
    const tag = x.slice(lt, gt);
    const ref = attr(tag, 'r');
    const c = ref ? colIndex(ref) : cNext;
    cNext = c + 1;
    if (x.charCodeAt(gt - 1) === 47) { i = gt; continue; } // <c .../> empty
    const close = x.indexOf('</c>', gt);
    const body = x.slice(gt + 1, close);
    i = close + 3;
    const t = attr(tag, 't') || 'n';
    let text: string | null = null;
    if (t === 'inlineStr') text = tText(body);
    else {
      const va = body.indexOf('<v');
      if (va < 0) continue;
      const vgt = body.indexOf('>', va);
      if (body.charCodeAt(vgt - 1) === 47) continue;
      const raw = body.slice(vgt + 1, body.indexOf('</v>', vgt));
      if (t === 's') text = sst[+raw] ?? '';
      else if (t === 'str') text = unxml(raw);
      else if (t === 'b') text = raw === '1' || raw === 'true' ? 'TRUE' : 'FALSE';
      else if (t === 'e') text = unxml(raw);
      else if (t === 'd') text = raw.slice(0, 10);
      else {
        const v = Number(raw);
        const s = attr(tag, 's');
        const f = fmts[s ? +s : 0] || fmts[0];
        text = Number.isFinite(v) ? numText(v, f, date1904) : raw;
      }
    }
    if (text === '') continue; // empty text is a blank cell for the planner (CSV "" -> NaN)
    cells.push([r, c, text]);
    if (c < minC) minC = c;
    if (c > maxC) maxC = c;
    if (r < minR) minR = r;
    if (r > maxR) maxR = r;
  }
  if (!cells.length) return rows;
  const W = maxC - minC + 1;
  for (let k = minR; k <= maxR; k++) rows.push(new Array(W).fill(null));
  for (const [rr, cc, tx] of cells) rows[rr - minR][cc - minC] = tx;
  return rows;
}

/** With `part`, read only the sheets k, k + n, k + 2n, ... (see readers.ts). `order` is the place of the sheet in the file. */
export async function readXlsx(file: string, data: ArrayBuffer, progress?: (t: string) => void, part?: { k: number; n: number }): Promise<(RawTable & { order?: number })[]> {
  const b = new Uint8Array(data);
  const z = zipEntries(b);
  const get = async (n: string) => { const e = z.get(n); return e ? unzip(b, e) : null; };
  const wbx = await get('xl/workbook.xml');
  if (!wbx) throw new Error('no workbook part');
  const rels = (await get('xl/_rels/workbook.xml.rels')) || '';
  const relMap = new Map<string, string>();
  for (const m of rels.matchAll(/<Relationship\b[^>]*>/g)) {
    const id = attr(m[0], 'Id'), tg = attr(m[0], 'Target');
    if (id && tg) relMap.set(id, tg.startsWith('/') ? tg.slice(1) : 'xl/' + tg.replace(/^\.\//, ''));
  }
  const date1904 = /<workbookPr\b[^>]*date1904="(1|true)"/.test(wbx);
  const sheets: { name: string; path: string }[] = [];
  for (const m of wbx.matchAll(/<sheet\b[^>]*>/g)) {
    const name = unxml(attr(m[0], 'name') || ''), rid = attr(m[0], 'r:id');
    const path = rid ? relMap.get(rid) : undefined;
    if (path) sheets.push({ name, path });
  }
  if (!sheets.length) throw new Error('no sheets found');
  if (part && part.k >= sheets.length) return [];
  const sstx = (await get('xl/sharedStrings.xml')) || '';
  const sst: string[] = [];
  let i = 0;
  for (;;) {
    const a = sstx.indexOf('<si', i);
    if (a < 0) break;
    const gt = sstx.indexOf('>', a);
    if (sstx.charCodeAt(gt - 1) === 47) { sst.push(''); i = gt + 1; continue; }
    const z2 = sstx.indexOf('</si>', gt);
    let s = sstx.slice(gt + 1, z2);
    s = s.replace(/<rPh\b[\s\S]*?<\/rPh>/g, ''); // phonetic runs are not shown
    sst.push(tText(s));
    i = z2 + 5;
  }
  const sty = (await get('xl/styles.xml')) || '';
  const codes = new Map<number, string>();
  for (const m of sty.matchAll(/<numFmt\b[^>]*>/g)) codes.set(+(attr(m[0], 'numFmtId') || 0), unxml(attr(m[0], 'formatCode') || ''));
  const fmts: Fmt[] = [];
  const xfs = sty.match(/<cellXfs\b[\s\S]*?<\/cellXfs>/);
  if (xfs) for (const m of xfs[0].matchAll(/<xf\b[^>]*>/g)) {
    const id = +(attr(m[0], 'numFmtId') || 0);
    fmts.push(compile(codes.get(id) ?? BUILTIN[id] ?? 'General'));
  }
  if (!fmts.length) fmts.push(compile('General'));
  const out: (RawTable & { order?: number })[] = [];
  for (let q = part ? part.k : 0; q < sheets.length; q += part ? part.n : 1) {
    const s = sheets[q];
    progress?.(`Reading ${file}, sheet ${s.name}…`);
    const x = await get(s.path);
    if (x == null) continue;
    const rows = parseSheet(x, sst, fmts, date1904);
    out.push(part ? { file, sheet: s.name, rows, order: q } : { file, sheet: s.name, rows });
  }
  return out;
}
