// Module 1 - data pipeline (port of tqa/pipeline.py: build_from_tables).
import { detectUnitAmounts, rebuildUnitAmounts } from './amounts';
import { cmpStr, commas, modeNum, modeStr, monthOf, parsePeriod, perStr, perYear, mkPer, roundHalfEven, toNum } from './util';

export type Cell = string | null;
export interface RawTable { file: string; sheet: string; rows: Cell[][] }

export const ALIASES: Record<string, string[]> = {
  invoice_date: ['invoice creation date', 'invoice creation', 'invoice date', 'date', 'sales date', 'transaction date', 'posting date'],
  period_col: ['period', 'month', 'year-month', 'year_month'],
  billing_date: ['billing date', 'post billing date', 'post bill', 'document date'],
  customer_code: ['customer code'],
  customer_name: ['customer name', 'customer'],
  order_no: ['dbm order'],
  billing_no: ['billing no.'],
  order_type: ['order type'],
  order_desc: ['description'],
  job_type: ['job type'],
  job_desc: ['job description'],
  material: ['material', 'part number', 'part no.', 'part no', 'part_no', 'part_number', 'partno', 'part code', 'sku', 'item code', 'item no.', 'material number'],
  material_desc: ['material description', 'part description', 'part name', 'item description', 'description of part'],
  valuation_class: ['valuation class', 'valuation'],
  material_group: ['material group', 'matl group'],
  material_group_desc: ['material group desc.', 'matl group description'],
  qty: ['order quantity', 'qty', 'quantity', 'units', 'units sold', 'qty sold', 'quantity sold'],
  srp: ['original srp'],
  discount: ['discount amount'],
  net_sales: ['srp less discount', 'total amount (w/o vat)', 'total amount (wo/vat)', 'net sales', 'sales amount', 'revenue', 'amount'],
  warranty: ['warranty charges'],
  internal: ['internal charges'],
  cost: ['purchased cost (w/o vat)', 'purchase cost (w/out vat)', 'total purchase cost', 'cost', 'total cost', 'cost amount'],
  cancel_flag: ['cancelled billing indicator'],
  cancel_billing_no: ['cancellation billing no.'],
  model_text: ['model text 1', 'model text', 'vehicle model', 'model'],
  vin: ['vin'],
  plate: ['lic. plate no.', 'lic plate'],
  km: ['km reading'],
  status: ['order status description'],
};
const MATERIAL_ALIASES = new Set(ALIASES.material);
export const REQUIRED_HELP = "Each file needs a part number column (for example 'Material' or 'Part Number') and a " +
  "quantity column (for example 'Order Quantity' or 'Qty'). Each line also needs a date " +
  "column, or the sheet name must be a month (for example 'JAN').";

/** Only the canonical columns the planner uses later. */
const USED = ['invoice_date', 'period_col', 'billing_date', 'customer_code', 'customer_name', 'material', 'material_desc',
  'material_group_desc', 'qty', 'net_sales', 'cost', 'cancel_flag', 'model_text',
  // vehicle fields for the retention page (not used by the planner)
  'vin', 'plate', 'km', 'job_desc', 'order_type',
  // list price and discount for the margin check (not used by the planner)
  'srp', 'discount'] as const;
type Col = typeof USED[number];

interface Frame { n: number; cols: Record<Col, Cell[]>; file: string; sheet: string; sheetPeriod: number[] }

function harmonise(header: string[], body: Cell[][]): Record<Col, Cell[]> {
  const cols = header.map(c => c.trim().toLowerCase());
  const pick: Partial<Record<Col, number>> = {};
  for (const canon of USED) {
    for (const a of ALIASES[canon]) { const i = cols.indexOf(a); if (i >= 0) { pick[canon] = i; break; } }
  }
  if (pick.cancel_flag === undefined) {
    const hits = cols.map((c, i) => (c === 'cancellation' ? i : -1)).filter(i => i >= 0);
    if (hits.length >= 3) pick.cancel_flag = hits[2];
  }
  if (pick.customer_name === undefined && cols.includes('')) pick.customer_name = cols.indexOf('');
  const out = {} as Record<Col, Cell[]>;
  for (const c of USED) {
    const i = pick[c];
    out[c] = i === undefined ? body.map(() => null) : body.map(r => (r[i] === undefined ? null : r[i]));
  }
  // shifted trailing columns: text that is mostly dates or 10-character document numbers is blanked
  for (const c of ['model_text', 'material_group_desc'] as Col[]) {
    const v = out[c].filter(x => x != null).map(x => String(x).trim()).filter(x => x !== '');
    if (!v.length) continue;
    const bad = v.filter(x => /^\d{4}-\d{2}-\d{2}/.test(x) || /^[A-Z0-9]{10}$/.test(x)).length;
    if (bad / v.length > 0.5) out[c] = out[c].map(() => null);
  }
  return out;
}

function headerRow(rows: Cell[][], look = 15): number | null {
  for (let i = 0; i < Math.min(look, rows.length); i++) {
    for (const c of rows[i]) if (MATERIAL_ALIASES.has(String(c ?? 'nan').trim().toLowerCase())) return i;
  }
  return null;
}

function readTable(t: RawTable): [Frame | null, string] {
  const { file, sheet } = t;
  const rows = t.rows.filter(r => r.some(c => c != null));
  if (!rows.length) return [null, `${file} ${sheet}: empty, skipped`];
  const h = headerRow(rows);
  if (h === null) return [null, `${file} ${sheet}: no part-number column found, skipped`];
  const header = rows[h].map(c => (c == null ? '' : String(c)));
  const body = rows.slice(h + 1);
  const cols = harmonise(header, body);
  if (cols.qty.every(v => v == null)) return [null, `${file} ${sheet}: no quantity column found, skipped`];
  let dates = cols.invoice_date.map(parsePeriod);
  if (dates.every(Number.isNaN) && cols.billing_date.some(v => v != null)) dates = cols.billing_date.map(parsePeriod);
  const m = monthOf(String(sheet));
  let year: number | null = null;
  const ok = dates.filter(d => !Number.isNaN(d));
  if (ok.length) year = modeNum(ok.map(perYear));
  else { const ym = `${file} ${sheet}`.match(/(20\d\d)/); year = ym ? +ym[1] : null; }
  const sp = m && year ? mkPer(year, m) : NaN;
  let sheetPeriod = body.map(() => sp);
  if (cols.period_col.some(v => v != null)) sheetPeriod = cols.period_col.map(v => parsePeriod(v == null ? 'nan' : String(v)));
  return [{ n: body.length, cols, file, sheet, sheetPeriod }, `${file} ${sheet}: ${commas(body.length)} lines read`];
}

export interface Lines {
  n: number;
  period: Int32Array; material: string[]; material_desc: Cell[]; material_group_desc: Cell[];
  qty: Float64Array; revenue: Float64Array; cost: Float64Array;
  customer_code: Cell[]; customer_name: Cell[]; vehicle_model: string[]; vehicle_family: string[];
  /** Month of the invoice date (else the sheet month), and the vehicle fields. Used by retention only. */
  visit_period: Int32Array; vin: Cell[]; plate: Cell[]; km: Float64Array; job_desc: Cell[]; order_type: Cell[];
  /** Line list price (SRP) and discount amount, NaN when the file has no such column. Used by the margin check only. */
  srp: Float64Array; discount: Float64Array;
}
export interface Monthly { parts: string[]; periods: number[]; T: number; X: Float64Array }
export interface Master {
  description: (string | null)[]; group: (string | null)[]; unit_cost: Float64Array; unit_price: Float64Array;
  unit_margin: Float64Array; revenue: Float64Array;
}
export interface Caps {
  months: number; has_cost: boolean; has_price: boolean; has_customer: boolean; has_vehicle: boolean;
  segmentation: boolean; forecast_selection: boolean; backtest: boolean; full_backtest: boolean;
  optimisation: boolean; holdout: number;
}
export interface Built { lines: Lines; monthly: Monthly; master: Master; audit: Record<string, unknown>; capabilities: Caps }

export function buildFromTables(tables: RawTable[], imputeMissing = true): Built {
  const frames: Frame[] = [], log: string[] = [];
  for (const t of tables) {
    const [f, msg] = readTable(t);
    log.push(msg);
    if (f) frames.push(f);
  }
  if (!frames.length) throw new Error('No usable sales lines. ' + REQUIRED_HELP);
  const { lines, audit } = cleanLines(frames);
  if (!lines.n) throw new Error('No sales lines with a valid month. ' + REQUIRED_HELP);
  const { monthly, missing } = monthlyDemand(lines, imputeMissing);
  const master = partMaster(lines, monthly);
  Object.assign(audit, {
    missing_months: missing.map(perStr), missing_months_imputed: !!(imputeMissing && missing.length),
    parts: monthly.parts.length, months: monthly.periods.map(perStr), read_log: log,
  });
  const caps = capabilities(lines, monthly);
  if (!caps.has_cost) { master.unit_cost.fill(NaN); master.unit_margin.fill(NaN); }
  if (!caps.has_price) master.unit_price.fill(NaN);
  return { lines, monthly, master, audit, capabilities: caps };
}

function capabilities(l: Lines, M: Monthly): Caps {
  const n = M.T, N = Math.max(l.n, 1);
  let c = 0, r = 0, cu = 0, v = 0;
  for (let i = 0; i < l.n; i++) {
    if (Math.abs(l.cost[i]) > 0) c++;
    if (Math.abs(l.revenue[i]) > 0) r++;
    if (l.customer_name[i] != null) cu++;
    if (l.vehicle_model[i] !== '') v++;
  }
  return {
    months: n, has_cost: c / N > 0.2, has_price: r / N > 0.2, has_customer: cu / N > 0.5, has_vehicle: v / N > 0.2,
    segmentation: n >= 3, forecast_selection: n >= 9, backtest: n >= 9, full_backtest: n >= 13, optimisation: n >= 3,
    holdout: n >= 9 ? Math.min(6, Math.max(3, Math.floor(n / 4))) : 0,
  };
}

function cleanLines(frames: Frame[]): { lines: Lines; audit: Record<string, any> } {
  const audit: Record<string, any> = {};
  // flatten
  type Row = { f: Frame; i: number; material: string; date: number; sp: number; key: string };
  let rows: Row[] = [];
  let raw = 0;
  for (const f of frames) {
    raw += f.n;
    for (let i = 0; i < f.n; i++) {
      const m = String(f.cols.material[i] ?? 'nan').trim();
      rows.push({ f, i, material: m, date: NaN, sp: f.sheetPeriod[i], key: `${f.file}|${f.sheet}` });
    }
  }
  audit.raw_lines = raw;
  rows = rows.filter(r => r.material !== '' && r.material !== 'nan' && r.material !== 'None');
  audit.after_blank_material = rows.length;
  for (const r of rows) {
    let d = parsePeriod(r.f.cols.invoice_date[r.i]);
    if (Number.isNaN(d)) d = parsePeriod(r.f.cols.billing_date[r.i]);
    r.date = d;
  }
  // duplicate-sheet check
  audit.duplicate_sheets_removed = [];
  const keys = [...new Set(rows.map(r => r.key))].sort(cmpStr);
  const dates = new Map<string, number[]>(), labelled = new Map<string, number>();
  for (const r of rows) {
    if (!dates.has(r.key)) dates.set(r.key, []);
    if (!Number.isNaN(r.date)) dates.get(r.key)!.push(r.date);
    if (!labelled.has(r.key) && !Number.isNaN(r.sp)) labelled.set(r.key, r.sp);
  }
  const labVals = new Set(labelled.values());
  const removed = new Set<string>();
  for (const k of keys) {
    const ds = dates.get(k)!;
    const d = ds.length ? modeNum(ds) : NaN, lab = labelled.has(k) ? labelled.get(k)! : NaN;
    if (!Number.isNaN(d) && !Number.isNaN(lab) && d !== lab && labVals.has(d)) {
      audit.duplicate_sheets_removed.push(`${k} (dates are ${perStr(d)}, already covered)`);
      removed.add(k);
    }
  }
  if (removed.size) rows = rows.filter(r => !removed.has(r.key));
  // period: sheet month, else the date's month
  const per = rows.map(r => (!Number.isNaN(r.sp) ? r.sp : r.date));
  let keep = per.map(p => !Number.isNaN(p));
  rows = rows.filter((_, j) => keep[j]);
  const per2 = per.filter((_, j) => keep[j]);
  const cancelled = rows.map(r => String(r.f.cols.cancel_flag[r.i] ?? 'nan').trim().toUpperCase() === 'X');
  audit.cancelled_lines_removed = cancelled.filter(Boolean).length;
  keep = cancelled.map(c => !c);
  rows = rows.filter((_, j) => keep[j]);
  const period = Int32Array.from(per2.filter((_, j) => keep[j]));
  const n = rows.length;
  const qty = new Float64Array(n), revenue = new Float64Array(n), cost = new Float64Array(n);
  let ret = 0;
  const lines: Lines = {
    n, period, material: rows.map(r => r.material), qty, revenue, cost,
    material_desc: rows.map(r => r.f.cols.material_desc[r.i]),
    material_group_desc: rows.map(r => r.f.cols.material_group_desc[r.i]),
    customer_code: rows.map(r => r.f.cols.customer_code[r.i]),
    customer_name: rows.map(r => r.f.cols.customer_name[r.i]),
    vehicle_model: [], vehicle_family: [],
    visit_period: Int32Array.from(rows, (r, j) => (Number.isNaN(r.date) ? period[j] : r.date)),
    vin: rows.map(r => r.f.cols.vin[r.i]), plate: rows.map(r => r.f.cols.plate[r.i]),
    km: Float64Array.from(rows, r => toNum(r.f.cols.km[r.i])),
    job_desc: rows.map(r => r.f.cols.job_desc[r.i]), order_type: rows.map(r => r.f.cols.order_type[r.i]),
    srp: Float64Array.from(rows, r => toNum(r.f.cols.srp[r.i])), discount: Float64Array.from(rows, r => toNum(r.f.cols.discount[r.i])),
  };
  rows.forEach((r, j) => {
    const q = toNum(r.f.cols.qty[r.i]);
    qty[j] = Number.isNaN(q) ? 0 : q;
    if (qty[j] < 0) ret++;
    const s = toNum(r.f.cols.net_sales[r.i]); revenue[j] = Number.isNaN(s) ? 0 : s;
    const c = toNum(r.f.cols.cost[r.i]); cost[j] = Number.isNaN(c) ? 0 : c;
    let vm = r.f.cols.model_text[r.i] == null ? '' : String(r.f.cols.model_text[r.i]).trim();
    if (vm === 'nan' || vm === 'None') vm = '';
    lines.vehicle_model.push(vm);
    const w = vm.split(/\s+/).filter(Boolean);
    lines.vehicle_family.push(w.length ? w[0].toUpperCase() : '');
  });
  audit['return_lines (negative qty, netted)'] = ret;
  // SRP and cost per unit with the discount per line (see amounts.ts): rebuild the line totals
  const u = detectUnitAmounts(lines);
  if (u.per_unit) { rebuildUnitAmounts(lines); audit.per_unit_amounts = u; }
  audit.clean_lines = n;
  return { lines, audit };
}

function monthlyDemand(l: Lines, imputeMissing: boolean): { monthly: Monthly; missing: number[] } {
  let lo = Infinity, hi = -Infinity;
  for (let i = 0; i < l.n; i++) { lo = Math.min(lo, l.period[i]); hi = Math.max(hi, l.period[i]); }
  const periods: number[] = [];
  for (let p = lo; p <= hi; p++) periods.push(p);
  const T = periods.length;
  const parts = [...new Set(l.material)].sort(cmpStr);
  const idx = new Map(parts.map((p, i) => [p, i]));
  const X = new Float64Array(parts.length * T);
  const present = new Set<number>();
  for (let i = 0; i < l.n; i++) {
    present.add(l.period[i]);
    X[idx.get(l.material[i])! * T + (l.period[i] - lo)] += l.qty[i];
  }
  for (let i = 0; i < X.length; i++) if (X[i] < 0) X[i] = 0;
  const missing = periods.filter(p => !present.has(p));
  if (imputeMissing) {
    const miss = new Set(missing);
    for (const p of missing) {
      const t = p - lo;
      const nb = [t - 1, t + 1].filter(j => j >= 0 && j < T && !miss.has(periods[j]));
      if (!nb.length) continue;
      for (let r = 0; r < parts.length; r++) {
        let s = 0;
        for (const j of nb) s += X[r * T + j];
        X[r * T + t] = roundHalfEven(s / nb.length);
      }
    }
  }
  return { monthly: { parts, periods, T, X }, missing };
}

function partMaster(l: Lines, M: Monthly): Master {
  const N = M.parts.length, idx = new Map(M.parts.map((p, i) => [p, i]));
  const units = new Float64Array(N), rev = new Float64Array(N), cost = new Float64Array(N), cnt = new Int32Array(N);
  const desc: string[][] = Array.from({ length: N }, () => []), grp: string[][] = Array.from({ length: N }, () => []);
  for (let i = 0; i < l.n; i++) {
    if (!(l.qty[i] > 0)) continue;
    const j = idx.get(l.material[i])!;
    units[j] += l.qty[i]; rev[j] += l.revenue[i]; cost[j] += l.cost[i]; cnt[j]++;
    if (l.material_desc[i] != null) desc[j].push(String(l.material_desc[i]));
    if (l.material_group_desc[i] != null) grp[j].push(String(l.material_group_desc[i]));
  }
  const m: Master = {
    description: [], group: [], unit_cost: new Float64Array(N), unit_price: new Float64Array(N),
    unit_margin: new Float64Array(N), revenue: new Float64Array(N),
  };
  for (let j = 0; j < N; j++) {
    if (!cnt[j]) {
      m.description.push(null); m.group.push(null);
      m.unit_cost[j] = m.unit_price[j] = m.unit_margin[j] = m.revenue[j] = NaN;
      continue;
    }
    m.description.push(desc[j].length ? modeStr(desc[j]) : '');
    m.group.push(grp[j].length ? modeStr(grp[j]) : '');
    let uc = cost[j] / units[j], up = rev[j] / units[j];
    if (!isFinite(uc)) uc = NaN;
    if (!isFinite(up)) up = NaN;
    if (!(up > 0)) up = uc;
    m.unit_cost[j] = uc; m.unit_price[j] = up;
    m.unit_margin[j] = Number.isNaN(up - uc) ? NaN : Math.max(up - uc, 0);
    m.revenue[j] = rev[j];
  }
  return m;
}
