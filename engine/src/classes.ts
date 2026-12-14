// Sales mix: Pareto, ABC-XYZ classes and the margin check (phase 4 of the dead stock and retention plan).
// ABC: share of sales in the last 12 months (A = the parts that make the first 80%, B = the next 15%, C = the rest).
// XYZ: how much the monthly units change (coefficient of variation over the same months: X <= 0.5, Y <= 1, Z > 1).
// Margin: gross profit = sales amount - cost, on the lines with a sales amount. Discount = discount amount / SRP.
// Flags: sold below cost (a loss in total, or one or more lines below cost), low margin, high discount.
// Wording follows ASD-STE100.
import type { Lines, Monthly } from './pipeline';
import type { Amounts } from './amounts';
import { cmpStr, perStr } from './util';

export interface MixSettings { a_share: number; b_share: number; x_cv: number; y_cv: number; low_margin: number; high_discount: number; window: number }
export const MIX_DEFAULTS: MixSettings = { a_share: 0.8, b_share: 0.95, x_cv: 0.5, y_cv: 1, low_margin: 0.1, high_discount: 0.2, window: 12 };

export interface MixRow {
  material: string; description: string; material_group: string; abc: string; xyz: string; cls: string;
  units: number; sales: number; cost: number; gross_profit: number; margin: number | null; discount: number | null;
  months_with_sales: number; cv: number | null; sales_share: number; cum_share: number; below_cost_lines: number; flag: string;
}

export function salesMix(l: Lines, am: Amounts, M: Monthly, desc: (string | null)[], s: Partial<MixSettings> = {}) {
  const REV = am.revenue, COST = am.cost;
  const o: MixSettings = { ...MIX_DEFAULTS, ...Object.fromEntries(Object.entries(s).filter(([, v]) => typeof v === 'number' && Number.isFinite(v))) };
  const T = M.T, w = Math.max(1, Math.min(Math.trunc(o.window), T)), lo = M.periods[0], from = M.periods[T - w];
  const idx = new Map(M.parts.map((p, i) => [p, i])), N = M.parts.length;
  const sales = new Float64Array(N), cost = new Float64Array(N), units = new Float64Array(N);
  const srp = new Float64Array(N), disc = new Float64Array(N), below = new Int32Array(N);
  const hasDisc = l.n > 0 && Array.from(l.srp).some(v => v > 0) && Array.from(l.discount).some(v => !Number.isNaN(v));
  const grp: Map<string, number>[] = Array.from({ length: N }, () => new Map());
  let costOnly = 0, priceLines = 0;
  for (let i = 0; i < l.n; i++) {
    if (l.period[i] < from) continue;
    const j = idx.get(l.material[i])!;
    units[j] += l.qty[i];
    const g = l.material_group_desc[i];
    if (g != null && String(g).trim()) grp[j].set(String(g), (grp[j].get(String(g)) ?? 0) + 1);
    if (REV[i] === 0) { if (l.qty[i] > 0 && COST[i] > 0) costOnly++; continue; }
    priceLines++;
    sales[j] += REV[i]; cost[j] += COST[i];
    if (l.qty[i] > 0 && COST[i] > REV[i] + 0.005) below[j]++;
    if (hasDisc && l.srp[i] > 0 && l.qty[i] > 0) { srp[j] += l.srp[i]; disc[j] += Number.isNaN(l.discount[i]) ? 0 : Math.abs(l.discount[i]); }
  }
  const hasPrice = priceLines > 0, hasCost = Array.from(cost).some(v => v !== 0);
  // value used for ABC: sales amount, else units
  const val = Float64Array.from({ length: N }, (_, j) => (hasPrice ? sales[j] : units[j]));
  const act: number[] = [];
  for (let j = 0; j < N; j++) if (units[j] > 0 || sales[j] > 0) act.push(j);
  act.sort((a, b) => val[b] - val[a] || cmpStr(M.parts[a], M.parts[b]));
  const total = act.reduce((a, j) => a + Math.max(val[j], 0), 0);
  const rows: MixRow[] = [];
  let cum = 0;
  for (const j of act) {
    const before = cum;
    cum += Math.max(val[j], 0);
    const share = total > 0 ? Math.max(val[j], 0) / total : 0, cs = total > 0 ? cum / total : 0;
    const abc = val[j] <= 0 ? 'C' : before / Math.max(total, 1e-9) < o.a_share ? 'A' : before / Math.max(total, 1e-9) < o.b_share ? 'B' : 'C';
    let sx = 0, sxx = 0, mws = 0;
    for (let t = T - w; t < T; t++) { const x = M.X[j * T + t]; sx += x; sxx += x * x; if (x > 0) mws++; }
    const mean = sx / w, sd = Math.sqrt(Math.max(sxx / w - mean * mean, 0)), cv = mean > 0 ? sd / mean : null;
    const xyz = cv == null ? 'Z' : cv <= o.x_cv ? 'X' : cv <= o.y_cv ? 'Y' : 'Z';
    const gp = sales[j] - cost[j];
    const margin = hasPrice && hasCost && sales[j] > 0 ? gp / sales[j] : null;
    const discount = hasDisc && srp[j] > 0 ? disc[j] / srp[j] : null;
    let flag = '';
    if (margin != null && (gp < 0 || below[j] > 0)) flag = 'Sold below cost';
    else if (margin != null && margin < o.low_margin) flag = 'Low margin';
    else if (discount != null && discount > o.high_discount) flag = 'High discount';
    const g = [...grp[j].entries()].sort((a, b) => b[1] - a[1] || cmpStr(a[0], b[0]))[0]?.[0] ?? '';
    rows.push({
      material: M.parts[j], description: String(desc[j] ?? ''), material_group: g, abc, xyz, cls: abc + xyz,
      units: units[j], sales: sales[j], cost: cost[j], gross_profit: gp, margin, discount, months_with_sales: mws, cv,
      sales_share: share, cum_share: cs, below_cost_lines: below[j], flag,
    });
  }
  // Pareto curve: share of parts vs share of sales and of gross profit (about 100 points)
  const totGp = rows.reduce((a, r) => a + Math.max(r.gross_profit, 0), 0);
  const curve: { parts: number; sales: number; gp: number }[] = [{ parts: 0, sales: 0, gp: 0 }];
  const byGp = [...rows].sort((a, b) => b.gross_profit - a.gross_profit);
  const step = Math.max(1, Math.floor(rows.length / 100));
  let cs = 0, cg = 0;
  for (let k = 0; k < rows.length; k++) {
    cs += Math.max(hasPrice ? rows[k].sales : rows[k].units, 0); cg += Math.max(byGp[k].gross_profit, 0);
    if ((k + 1) % step === 0 || k === rows.length - 1) curve.push({ parts: (k + 1) / rows.length, sales: total > 0 ? cs / total : 0, gp: totGp > 0 ? cg / totGp : 0 });
  }
  const at = (q: number) => { const k = rows.findIndex(r => r.cum_share >= q - 1e-9); return k < 0 ? rows.length : k + 1; };
  // 3 x 3 matrix
  const matrix: { cls: string; parts: number; sales: number; gross_profit: number; units: number }[] = [];
  for (const a of ['A', 'B', 'C']) for (const x of ['X', 'Y', 'Z']) {
    const g = rows.filter(r => r.cls === a + x);
    matrix.push({ cls: a + x, parts: g.length, sales: g.reduce((s, r) => s + r.sales, 0), gross_profit: g.reduce((s, r) => s + r.gross_profit, 0), units: g.reduce((s, r) => s + r.units, 0) });
  }
  // margin by material group
  const gm = new Map<string, { parts: number; sales: number; gp: number; below: number }>();
  for (const r of rows) {
    const k = r.material_group || 'Not known', e = gm.get(k) ?? { parts: 0, sales: 0, gp: 0, below: 0 };
    e.parts++; e.sales += r.sales; e.gp += r.gross_profit; if (r.flag === 'Sold below cost') e.below++; gm.set(k, e);
  }
  const groups = [...gm.entries()].map(([group, e]) => ({ group, parts: e.parts, sales: e.sales, gross_profit: e.gp, margin: e.sales > 0 ? e.gp / e.sales : null, below_cost: e.below }))
    .sort((a, b) => b.sales - a.sales).slice(0, 20);
  const flags = ['Sold below cost', 'Low margin', 'High discount'].map(f => {
    const g = rows.filter(r => r.flag === f);
    return { flag: f, parts: g.length, sales: g.reduce((s, r) => s + r.sales, 0), gross_profit: g.reduce((s, r) => s + r.gross_profit, 0) };
  });
  const totSales = rows.reduce((a, r) => a + r.sales, 0), totCost = rows.reduce((a, r) => a + r.cost, 0);
  return {
    settings: o, window: w, from: perStr(from), to: perStr(M.periods[T - 1]), has_price: hasPrice, has_cost: hasCost && hasPrice, has_discount: hasDisc, per_unit: am.per_unit,
    parts: rows.length, total_sales: totSales, total_gp: totSales - totCost, margin: totSales > 0 ? (totSales - totCost) / totSales : null,
    parts_for_80: at(0.8), share_for_80: rows.length ? at(0.8) / rows.length : null,
    curve, matrix, groups, flags, cost_only_lines: costOnly, rows,
  };
}
export type MixResult = ReturnType<typeof salesMix>;

export function mixList(m: MixResult, f: { cls?: string; abc?: string; flag?: string; q?: string } = {}) {
  let t = m.rows;
  if (f.cls && f.cls !== 'All') t = t.filter(r => r.cls === f.cls);
  if (f.abc && f.abc !== 'All') t = t.filter(r => r.abc === f.abc);
  if (f.flag && f.flag !== 'All') t = f.flag === 'Any' ? t.filter(r => r.flag) : t.filter(r => r.flag === f.flag);
  const q = (f.q || '').trim().toUpperCase();
  if (q) t = t.filter(r => r.material.toUpperCase().includes(q) || r.description.toUpperCase().includes(q));
  if (f.flag && f.flag !== 'All') t = [...t].sort((a, b) => a.gross_profit - b.gross_profit);
  return { total: t.length, rows: t };
}

export const MIX_COLS: [string, keyof MixRow][] = [
  ['material', 'material'], ['description', 'description'], ['material_group', 'material_group'], ['class', 'cls'], ['abc', 'abc'], ['xyz', 'xyz'],
  ['units', 'units'], ['sales', 'sales'], ['cost', 'cost'], ['gross_profit', 'gross_profit'], ['margin', 'margin'], ['discount', 'discount'],
  ['months_with_sales', 'months_with_sales'], ['cv', 'cv'], ['share_of_sales', 'sales_share'], ['cumulative_share', 'cum_share'],
  ['lines_below_cost', 'below_cost_lines'], ['flag', 'flag'],
];
