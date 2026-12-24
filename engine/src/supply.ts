// Purchase orders, goods receipts and the stock month file, read as SAP exports them.
// It finds the type of each sheet from its column names, and it reports gaps in the data.
// Wording follows ASD-STE100.
import type { Cell, RawTable } from './pipeline';
import { cmpStr, commas, median, mkPer, monthOf, parsePeriod, perStr, toNum } from './util';

export type SupplyKind = 'orders' | 'receipts' | 'stock';
export const KIND_LABEL: Record<SupplyKind, string> = { orders: 'Purchase orders', receipts: 'Goods receipts', stock: 'Stock month' };
/** An order line that is still open this many days after the order date is not counted as stock on order. */
export const STALE_DAYS = 90;

export interface Orders {
  n: number; po: string[]; material: string[]; description: string[]; day: Int32Array; type: string[]; vendor: string[];
  qty: Float64Array; price: Float64Array; open: Float64Array; cancelled: Uint8Array;
}
export interface Receipts {
  n: number; po: string[]; material: string[]; day: Int32Array; vendor: string[]; qty: Float64Array; amount: Float64Array;
}
/** periods[k] holds the use in month k+1 before the current month ("Period 1" is the last full month). */
export interface StockMonth {
  parts: string[]; description: string[]; group: string[]; code: string[];
  on_hand: Float64Array; unit_cost: Float64Array; current: Float64Array; periods: Float64Array[];
}
export interface Note { level: 'warn' | 'info'; text: string }
interface SheetInfo { sheet: string; rows: number; empty: boolean; totals: number }
interface FileData {
  file: string; kind: SupplyKind; sheets: SheetInfo[]; notes: Note[];
  orders?: Orders; receipts?: Receipts; stock?: StockMonth;
}
export type SupplyFiles = Map<string, FileData>;

// ---------------------------------------------------------------- columns
const COLS: Record<SupplyKind, Record<string, string[]>> = {
  orders: {
    po: ['purchasing document', 'purchase order', 'po number'], material: ['material'], date: ['document date', 'order date'],
    qty: ['order quantity'], description: ['short text', 'material description'], vendor: ['vendor/supplying plant', 'vendor', 'supplier'],
    price: ['net price'], price_unit: ['price unit'], open: ['still to be delivered (qty)'], deleted: ['deletion indicator'],
    type: ['purchasing doc. type', 'purchasing document type'],
  },
  receipts: {
    doc: ['material document'], material: ['material'], date: ['posting date'], qty: ['qty in un. of entry', 'quantity'],
    amount: ['amount in lc'], po: ['purchase order'], vendor: ['supplier', 'vendor'], movement: ['movement type'],
  },
  stock: {
    material: ['material'], qty: ['available quantity'], description: ['description', 'material description'],
    group: ['matl group', 'material group'], code: ['movement code'], current: ['current demand'], cost: ['map', 'moving average price'],
    p1: ['period 1'], p2: ['period 2'], p3: ['period 3'], p4: ['period 4'], p5: ['period 5'], p6: ['period 6'],
  },
};
/** A sheet is of this type only when it has all of these columns. A sales file has none of these sets. */
const NEED: Record<SupplyKind, string[]> = {
  orders: ['po', 'material', 'date', 'qty', 'open'], receipts: ['doc', 'material', 'date', 'qty', 'po'], stock: ['material', 'qty', 'cost'],
};
const KINDS = Object.keys(COLS) as SupplyKind[];
const norm = (c: Cell) => String(c ?? '').replace(/\ufeff/g, '').replace(/\s+/g, ' ').trim().toLowerCase();

interface Head { kind: SupplyKind; row: number; at: Record<string, number> }
function findHead(rows: Cell[][], look = 15): Head | null {
  for (let r = 0; r < Math.min(look, rows.length); r++) {
    const names = rows[r].map(norm);
    if (!names.includes('material')) continue;
    for (const kind of KINDS) {
      const at: Record<string, number> = {};
      for (const [k, alias] of Object.entries(COLS[kind])) for (const a of alias) { const i = names.indexOf(a); if (i >= 0) { at[k] = i; break; } }
      if (NEED[kind].every(k => at[k] !== undefined)) return { kind, row: r, at };
    }
  }
  return null;
}

/** Split an upload: a file with at least one orders, receipts or stock sheet is a supply file. The rest are sales files. */
export function splitTables(tables: RawTable[]): { supply: RawTable[]; sales: RawTable[] } {
  const files = new Set(tables.filter(t => findHead(t.rows)).map(t => t.file));
  return { supply: tables.filter(t => files.has(t.file)), sales: tables.filter(t => !files.has(t.file)) };
}

// ---------------------------------------------------------------- reading
/** Date text -> days since 1970-01-01, or NaN. The month rule is the same as for the sales files. */
export function parseDay(v: Cell): number {
  const s = String(v ?? '').trim(), p = parsePeriod(s);
  if (Number.isNaN(p)) return NaN;
  const y = Math.floor(p / 12), m = p % 12;
  let d = NaN, x: RegExpMatchArray | null;
  if ((x = s.match(/^\d{4}[-/.]\d{1,2}[-/.](\d{1,2})/)) || (x = s.match(/^\d{6}(\d{2})$/))) d = +x[1];
  else if ((x = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.]\d{2,4}/))) d = +x[1] === m + 1 ? +x[2] : +x[1];
  else if ((x = s.match(/^(\d{1,2})[-\s/.]+[A-Za-z]/)) || (x = s.match(/[A-Za-z]\.?[-\s/]+(\d{1,2})(?:st|nd|rd|th)?[,\s-/]+\d{4}/))) d = +x[1];
  if (Number.isNaN(d)) return NaN;
  const t = Date.UTC(y, m, d);
  return new Date(t).getUTCMonth() === m ? t / 86400000 : NaN;
}
export const dayStr = (d: number) => new Date(d * 86400000).toISOString().slice(0, 10);
export const perOfDay = (d: number) => { const t = new Date(d * 86400000); return mkPer(t.getUTCFullYear(), t.getUTCMonth() + 1); };

const txt = (r: Cell[], i: number | undefined) => (i === undefined ? '' : String(r[i] ?? '').trim());
const num = (r: Cell[], i: number | undefined) => (i === undefined ? NaN : toNum(r[i]));
const or0 = (v: number) => (Number.isFinite(v) ? v : 0);
const firstWord = (s: string) => s.split(/\s/)[0];
/** SAP movement types that take a receipt back: 102 (reversal), 122 (return to supplier), 161 (return order). */
const REVERSE = new Set(['102', '122', '161']);

function readFile(file: string, tables: RawTable[], seen: Map<string, string>): FileData {
  const heads = tables.map(t => findHead(t.rows));
  const kind = heads.find(h => h)!.kind;
  const notes: Note[] = [], sheets: SheetInfo[] = [];
  const rowsOf: { h: Head; r: Cell[] }[] = [];
  let noPart = 0, noDate = 0, other = 0;
  tables.forEach((t, k) => {
    const h = heads[k];
    if (!t.rows.some(r => r.some(c => c != null))) { sheets.push({ sheet: t.sheet, rows: 0, empty: true, totals: 0 }); return; }
    if (!h || h.kind !== kind) { notes.push({ level: 'info', text: `${file}, sheet ${t.sheet}: this sheet has a different layout. It was not read.` }); return; }
    const body = t.rows.slice(h.row + 1).filter(r => r.some(c => c != null));
    // the same sheet twice (in one file or in two) would count each line twice; single equal lines are real and stay
    const key = kind + '\n' + body.map(r => r.join('\t')).join('\n');
    const before = seen.get(key);
    if (body.length && before) { notes.push({ level: 'warn', text: `${file}, sheet ${t.sheet}: the lines are the same as in ${before}. They were counted one time.` }); return; }
    seen.set(key, `${file}, sheet ${t.sheet}`);
    let n = 0, totals = 0;
    for (const r of body) {
      const m = txt(r, h.at.material);
      if (kind === 'stock' ? !m || /^\*+$/.test(m) : !m && !txt(r, kind === 'orders' ? h.at.po : h.at.doc)) { totals++; continue; }
      if (!m) { noPart++; continue; }
      if (kind !== 'stock' && Number.isNaN(parseDay(r[h.at.date]))) { noDate++; continue; }
      if (kind === 'receipts') { const mv = txt(r, h.at.movement); if (mv && mv !== '101' && !REVERSE.has(mv)) { other++; continue; } }
      rowsOf.push({ h, r }); n++;
    }
    sheets.push({ sheet: t.sheet, rows: n, empty: n === 0, totals });
  });
  if (noPart) notes.push({ level: 'info', text: `${file}: ${commas(noPart)} lines have no part number (for example, office supplies). They were not used.` });
  if (noDate) notes.push({ level: 'warn', text: `${file}: ${commas(noDate)} lines have no correct date. They were not used.` });
  if (other) notes.push({ level: 'info', text: `${file}: ${commas(other)} lines are not receipts or returns to the supplier. They were not used.` });
  const n = rowsOf.length, out: FileData = { file, kind, sheets, notes };
  const S = (k: string, f = (s: string) => s) => rowsOf.map(({ h, r }) => f(txt(r, h.at[k])));
  const F = (k: string, f = or0) => Float64Array.from(rowsOf, ({ h, r }) => f(num(r, h.at[k])));
  const D = () => Int32Array.from(rowsOf, ({ h, r }) => parseDay(r[h.at.date]));
  if (kind === 'orders') {
    const unit = F('price_unit', v => (v > 0 ? v : 1));
    out.orders = { n, po: S('po'), material: S('material'), description: S('description'), day: D(), type: S('type'), vendor: S('vendor', firstWord),
      qty: F('qty'), price: F('price').map((v, i) => v / unit[i]), open: F('open'), cancelled: Uint8Array.from(S('deleted'), v => (v ? 1 : 0)) };
  } else if (kind === 'receipts') {
    const sign = S('movement').map(v => REVERSE.has(v));
    const signed = (a: Float64Array) => a.map((v, i) => (sign[i] ? -Math.abs(v) : v));
    out.receipts = { n, po: S('po'), material: S('material'), day: D(), vendor: S('vendor'), qty: signed(F('qty')), amount: signed(F('amount')) };
  } else {
    out.stock = { parts: S('material'), description: S('description'), group: S('group'), code: S('code'), on_hand: F('qty'),
      unit_cost: F('cost', v => (v > 0 ? v : NaN)), current: F('current'), periods: [1, 2, 3, 4, 5, 6].map(k => F('p' + k, v => v)) };
  }
  return out;
}

/** Read the files. A file with the same name replaces the earlier one. A new stock file replaces the earlier stock file. */
export function readSupply(tables: RawTable[], old: SupplyFiles = new Map()): SupplyFiles {
  const byFile = new Map<string, RawTable[]>();
  for (const t of tables) { if (!byFile.has(t.file)) byFile.set(t.file, []); byFile.get(t.file)!.push(t); }
  const out: SupplyFiles = new Map(old), seen = new Map<string, string>();
  for (const [file, ts] of byFile) {
    if (!ts.some(t => findHead(t.rows))) continue;
    const d = readFile(file, ts, seen);
    if (d.kind === 'stock') for (const [f, o] of out) if (o.kind === 'stock') out.delete(f);
    out.set(file, d);
  }
  return out;
}

// ---------------------------------------------------------------- one data set
export interface Supply { orders: Orders | null; receipts: Receipts | null; stock: StockMonth | null; as_of: number }

const cat = (a: Float64Array[]) => Float64Array.from(a.flatMap(x => Array.from(x)));
export function joinSupply(files: SupplyFiles): Supply {
  const of = <K extends 'orders' | 'receipts'>(k: K) => [...files.values()].map(f => f[k]).filter(x => x) as NonNullable<FileData[K]>[];
  const o = of('orders'), r = of('receipts');
  const orders: Orders | null = o.length ? {
    n: o.reduce((s, x) => s + x.n, 0), po: o.flatMap(x => x.po), material: o.flatMap(x => x.material), description: o.flatMap(x => x.description),
    day: Int32Array.from(o.flatMap(x => Array.from(x.day))), type: o.flatMap(x => x.type), vendor: o.flatMap(x => x.vendor),
    qty: cat(o.map(x => x.qty)), price: cat(o.map(x => x.price)), open: cat(o.map(x => x.open)),
    cancelled: Uint8Array.from(o.flatMap(x => Array.from(x.cancelled))),
  } : null;
  const receipts: Receipts | null = r.length ? {
    n: r.reduce((s, x) => s + x.n, 0), po: r.flatMap(x => x.po), material: r.flatMap(x => x.material), day: Int32Array.from(r.flatMap(x => Array.from(x.day))),
    vendor: r.flatMap(x => x.vendor), qty: cat(r.map(x => x.qty)), amount: cat(r.map(x => x.amount)),
  } : null;
  // the last day with data. A receipt date is a fact; an order date can be later than the last receipts file
  let as_of = NaN;
  for (const d of (receipts ?? orders)?.day ?? []) if (!(d <= as_of)) as_of = d;
  return { orders, receipts, stock: [...files.values()].find(f => f.stock)?.stock ?? null, as_of };
}

export const isOpen = (o: Orders, i: number) => !o.cancelled[i] && o.open[i] > 0;
export const isStale = (o: Orders, i: number, asOf: number) => asOf - o.day[i] > STALE_DAYS;

/** The stock table for the planner, with recent open orders as stock on order. */
export function plannerStock(s: Supply): { parts: string[]; cols: Record<string, number[]> } | null {
  if (!s.stock) return null;
  const at = new Map<string, number>(), parts: string[] = [], on_hand: number[] = [], unit_cost: number[] = [];
  s.stock.parts.forEach((p, i) => {
    const k = at.get(p);
    if (k !== undefined) { on_hand[k] += s.stock!.on_hand[i]; return; }
    at.set(p, parts.length); parts.push(p); on_hand.push(s.stock!.on_hand[i]); unit_cost.push(s.stock!.unit_cost[i]);
  });
  const cols: Record<string, number[]> = { on_hand, unit_cost };
  if (s.orders) {
    const o = s.orders, on: number[] = parts.map(() => 0);
    for (let i = 0; i < o.n; i++) {
      if (!isOpen(o, i) || isStale(o, i, s.as_of)) continue;
      const k = at.get(o.material[i]);
      if (k !== undefined) on[k] += o.open[i];
    }
    cols.on_order = on;
  }
  return { parts, cols };
}

/** Delivery times in days, from the order date to the first receipt of each order line in the last 12 months of receipts. */
export interface LeadTimes { lines: number; median: number; usual: number; own: number; by: Map<string, number> }
/** An order line can come late, so the plan uses the days in which 9 of 10 lines arrive, not the average. */
const LEAD_Q = 0.9, OWN_MIN = 10, SOME_MIN = 3;
export const DAYS_PER_MONTH = 365.25 / 12;
export function leadTimes(s: Supply): LeadTimes | null {
  const o = s.orders, r = s.receipts;
  if (!o || !r) return null;
  const first = new Map<string, number>(), ordered = new Map<string, number>();
  const low = (m: Map<string, number>, k: string, d: number) => { if (!(m.get(k)! <= d)) m.set(k, d); };
  for (let i = 0; i < r.n; i++) if (r.qty[i] > 0) low(first, r.po[i] + '|' + r.material[i], r.day[i]);
  for (let i = 0; i < o.n; i++) if (!o.cancelled[i]) low(ordered, o.po[i] + '|' + o.material[i], o.day[i]);
  const all: number[] = [], per = new Map<string, number[]>();
  for (const [k, d] of ordered) {
    const g = first.get(k);
    if (g === undefined || s.as_of - g > 365) continue;
    const days = Math.max(g - d, 1), m = k.slice(k.indexOf('|') + 1);
    all.push(days);
    if (!per.has(m)) per.set(m, []);
    per.get(m)!.push(days);
  }
  if (all.length < OWN_MIN) return null;
  const q = (a: number[], p: number) => a.sort((x, y) => x - y)[Math.ceil(p * a.length) - 1];
  const usual = q(all, LEAD_Q), by = new Map<string, number>();
  let own = 0;
  for (const [m, a] of per) {
    // few order lines say little: use the time for all parts, unless this part is usually slower
    if (a.length >= OWN_MIN) { by.set(m, q(a, LEAD_Q)); own++; } else if (a.length >= SOME_MIN) by.set(m, Math.max(usual, median(a)));
  }
  return { lines: all.length, median: median(all), usual, own, by };
}

/** What the files say about each part, for the dead stock page: name, group and receipts. Periods are year * 12 + month - 1. */
export interface PartFacts {
  description: Map<string, string>; group: Map<string, string>;
  receipts: { first: number; last: number; first_of: Map<string, number>; last_of: Map<string, number>; units_12m: Map<string, number> } | null;
  /** Net units used in the last six full months, from the stock month file. Zero or less is SAP code J (does not move). */
  used_6m: Map<string, number> | null;
}
/** Net use in the last six full months for each part, or null when the file has no use columns. */
function use6(t: StockMonth): number[] | null {
  return t.periods.some(p => p.some(v => !Number.isNaN(v))) ? t.parts.map((_, i) => t.periods.reduce((a, p) => a + or0(p[i]), 0)) : null;
}
export function partFacts(s: Supply): PartFacts {
  const description = new Map<string, string>(), group = new Map<string, string>();
  s.stock?.parts.forEach((p, i) => { description.set(p, s.stock!.description[i]); group.set(p, s.stock!.group[i]); });
  const use = s.stock && use6(s.stock), used_6m = use ? new Map(s.stock!.parts.map((p, i) => [p, use[i]])) : null;
  const r = s.receipts;
  if (!r || !r.n) return { description, group, used_6m, receipts: null };
  let first = Infinity, last = -Infinity;
  for (const d of r.day) { const p = perOfDay(d); if (p < first) first = p; if (p > last) last = p; }
  const first_of = new Map<string, number>(), last_of = new Map<string, number>(), units_12m = new Map<string, number>();
  for (let i = 0; i < r.n; i++) {
    const p = perOfDay(r.day[i]), m = r.material[i];
    if (r.qty[i] > 0 && !(p <= (last_of.get(m) ?? -1))) last_of.set(m, p);
    if (r.qty[i] > 0 && !(p >= (first_of.get(m) ?? Infinity))) first_of.set(m, p);
    if (last - p < 12) units_12m.set(m, (units_12m.get(m) ?? 0) + r.qty[i]);
  }
  return { description, group, used_6m, receipts: { first, last, first_of, last_of, units_12m } };
}

/** Units received for each part in one month, or null when that month has no receipts or only a few (less than half of a usual month). */
export function receivedIn(s: Supply, period: number): Map<string, number> | null {
  const r = s.receipts;
  if (!r) return null;
  const lines = new Map<number, number>(), units = new Map<string, number>();
  for (let i = 0; i < r.n; i++) {
    const p = perOfDay(r.day[i]);
    lines.set(p, (lines.get(p) ?? 0) + 1);
    if (p === period) units.set(r.material[i], (units.get(r.material[i]) ?? 0) + r.qty[i]);
  }
  return (lines.get(period) ?? 0) >= median([...lines.values()]) / 2 ? units : null;
}

// ---------------------------------------------------------------- checks
/** Sheets named after a month that have no lines, and months between the first and last usual month that have no lines. */
function gaps(kind: 'orders' | 'receipts', files: FileData[], day: Int32Array): number[] {
  const cnt = new Map<number, number>();
  for (const d of day) { const p = perOfDay(d); cnt.set(p, (cnt.get(p) ?? 0) + 1); }
  if (!cnt.size) return [];
  // a few late lines from an earlier year must not make the range longer
  const usual = median([...cnt.values()]);
  const sorted = [...cnt.keys()].filter(p => cnt.get(p)! >= usual / 10).sort((a, b) => a - b), miss = new Set<number>();
  for (let p = sorted[0]; p <= sorted[sorted.length - 1]; p++) if (!cnt.has(p)) miss.add(p);
  for (const f of files) {
    const y = f.file.match(/(20\d\d)/);
    if (y) for (const s of f.sheets) { const m = monthOf(s.sheet); if (s.empty && m && !cnt.has(mkPer(+y[1], m))) miss.add(mkPer(+y[1], m)); }
  }
  return [...miss].sort((a, b) => a - b);
}

export interface SupplyReport {
  files: { kind: SupplyKind; label: string; files: string[]; lines: number; parts: number; from: string; to: string; missing_months: string[] }[];
  notes: Note[]; has_stock: boolean; as_of: string; lead: { lines: number; median: number; usual: number; own: number } | null;
  open: { recent_lines: number; recent_value: number; stale_lines: number; stale_value: number } | null;
  match: { order_lines: number; in_receipts: number; qty_agrees: number } | null;
  /** `month` is the month of the stock file, for the progress on the Summary page. */
  stock: { month: string; parts: number; with_stock: number; value: number; not_moving: number; not_moving_value: number } | null;
}

/** The month in the name of the stock file ("NOV 2026 PARTS STOCK MONTH.xlsx", "stock 2026-11.csv"). Without one, the month of the last order or receipt. */
export function stockMonth(file: string, as_of: number): string {
  const s = file.replace(/_/g, ' '), y = '(20\\d{2})(?!\\d)';
  let x = s.match(new RegExp(`(?<![a-z])(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*[-\\s.,]*${y}`, 'i'));
  if (x) return perStr(mkPer(+x[2], monthOf(x[1])!));
  x = s.match(/(?<!\d)(20\d{2})[-\s.]?(0[1-9]|1[0-2])(?!\d{3})/);
  if (x) return perStr(mkPer(+x[1], +x[2]));
  return Number.isNaN(as_of) ? '' : dayStr(as_of).slice(0, 7);
}

export function supplyReport(files: SupplyFiles, s: Supply): SupplyReport {
  const notes: Note[] = [], out: SupplyReport['files'] = [];
  const list = (k: SupplyKind) => [...files.values()].filter(f => f.kind === k);
  for (const kind of KINDS) {
    const fs = list(kind);
    if (!fs.length) continue;
    const day = kind === 'stock' ? null : s[kind]!.day, mats = kind === 'stock' ? s.stock!.parts : s[kind]!.material;
    let lo = NaN, hi = NaN;
    for (const d of day ?? []) { if (!(d >= lo)) lo = d; if (!(d <= hi)) hi = d; }
    const miss = kind === 'stock' ? [] : gaps(kind, fs, day!).map(perStr);
    out.push({ kind, label: KIND_LABEL[kind], files: fs.map(f => f.file).sort(cmpStr), lines: mats.length, parts: new Set(mats).size,
      from: Number.isNaN(lo) ? '' : dayStr(lo), to: Number.isNaN(hi) ? '' : dayStr(hi), missing_months: miss });
    if (miss.length) notes.push({ level: 'warn', text: `${KIND_LABEL[kind]}: there are no lines for ${miss.join(', ')}. Get this data again if you can. The other months are used.` });
    const tot = fs.reduce((a, f) => a + f.sheets.reduce((b, x) => b + x.totals, 0), 0);
    if (tot) notes.push({ level: 'info', text: `${KIND_LABEL[kind]}: ${commas(tot)} total ${tot === 1 ? 'row was' : 'rows were'} not counted.` });
    for (const f of fs) notes.push(...f.notes);
  }
  let open: SupplyReport['open'] = null, match: SupplyReport['match'] = null, stock: SupplyReport['stock'] = null;
  const o = s.orders, r = s.receipts;
  if (o) {
    open = { recent_lines: 0, recent_value: 0, stale_lines: 0, stale_value: 0 };
    for (let i = 0; i < o.n; i++) if (isOpen(o, i)) {
      const v = o.open[i] * o.price[i];
      if (isStale(o, i, s.as_of)) { open.stale_lines++; open.stale_value += v; } else { open.recent_lines++; open.recent_value += v; }
    }
    if (open.stale_lines) notes.push({ level: 'warn', text: `${commas(open.stale_lines)} order lines are open for more than ${STALE_DAYS} days. They are not counted as stock on order.` });
  }
  if (o && r) {
    const add = (m: Map<string, number>, k: string, v: number) => m.set(k, (m.get(k) ?? 0) + v);
    const got = new Map<string, number>(), due = new Map<string, number>();
    for (let i = 0; i < r.n; i++) add(got, r.po[i] + '|' + r.material[i], r.qty[i]);
    for (let i = 0; i < o.n; i++) add(due, o.po[i] + '|' + o.material[i], o.qty[i] - o.open[i]);
    match = { order_lines: due.size, in_receipts: 0, qty_agrees: 0 };
    for (const [k, v] of due) { const g = got.get(k); if (g === undefined) continue; match.in_receipts++; if (Math.abs(g - v) < 1e-6) match.qty_agrees++; }
  }
  if (s.stock) {
    const t = s.stock;
    stock = { month: stockMonth(list('stock')[0]?.file ?? '', s.as_of), parts: t.parts.length, with_stock: 0, value: 0, not_moving: 0, not_moving_value: 0 };
    const use = use6(t);
    for (let i = 0; i < t.parts.length; i++) {
      if (!(t.on_hand[i] > 0)) continue;
      const v = t.on_hand[i] * or0(t.unit_cost[i]);
      stock.with_stock++; stock.value += v;
      // the net use in the last six full months, the same rule as SAP code J
      if (use && use[i] <= 0) { stock.not_moving++; stock.not_moving_value += v; }
    }
  }
  if (s.stock) notes.push({ level: 'info', text: '"Ready now" in the plan is the share of one day of sales that the shelf stock can supply on the day of the stock file.' });
  notes.sort((a, b) => (a.level === b.level ? 0 : a.level === 'warn' ? -1 : 1));
  const l = leadTimes(s), lead = l && { lines: l.lines, median: l.median, usual: l.usual, own: l.own };
  return { files: out, notes, lead, has_stock: !!s.stock, as_of: Number.isNaN(s.as_of) ? '' : dayStr(s.as_of), open, match, stock };
}
