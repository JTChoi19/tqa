// Dead and slow stock: age of each part since its last sale, the pesos on the shelf, and what to do.
// New in phase 1 of the dead stock plan. It reads the planner results but does not change them.
// Wording follows ASD-STE100.
import type { Lines, Monthly } from './pipeline';
import type { Seg } from './segmentation';
import type { PlanT } from './recommend';
import type { PartFacts } from './supply';
import { cmpStr, modeStr, perStr } from './util';

export interface DeadSettings { slow_months: number; dead_months: number; warn_months: number; drop_ratio: number; scrap_months: number; count_parts: number; new_months: number }
export const DEAD_DEFAULTS: DeadSettings = { slow_months: 6, dead_months: 12, warn_months: 3, drop_ratio: 0.33, scrap_months: 24, count_parts: 300, new_months: 12 };

export const STATUSES = ['Dead', 'Slow', 'No sales in data', 'At risk', 'New', 'Active'] as const;
export const STATUS_HELP: Record<string, string> = {
  Dead: 'No sale for a long time. Clear the stock and do not order again.',
  Slow: 'No sale for some months. Do not order again until a customer asks.',
  'No sales in data': 'The part is on the shelf, but it did not sell in the months of the data.',
  'At risk': 'The part still sells, but sales fall fast or stopped recently. Do not order more until sales come back.',
  New: 'The part came in for the first time in the last 12 months. It is too early to say that it does not sell.',
  Active: 'The part sells normally, or the stock file shows that TQA uses it.',
};
export const WAYS = {
  discount: 'Sell at a discount',
  scrap: 'Scrap or write off',
  hold: 'Keep. Do not order more',
  plan: 'Keep. The plan still stocks it',
};
const isStuck = (status: string) => status === 'Dead' || status === 'Slow' || status === 'No sales in data';

export interface DeadRow {
  material: string; description: string; group: string; status: string; months_since_sale: number | null; last_sale: string;
  sold_months: number; units_12m: number; on_hand: number | null; unit_cost: number | null; value: number | null;
  keep: number | null; clear: number | null; clear_value: number | null;
  /** What management decides on: the units above the new maximum, or all units when the plan still keeps the part. */
  decide: number; decide_value: number; salvage_value: number | null; way: string;
  models: string; model_leaving: boolean; reason: string;
  /** From the goods receipts, when they are loaded. */
  last_receipt: string; months_since_receipt: number | null; received_12m: number | null;
  /** Units that are on the shelf and came in the last 12 months, for a part that does not sell. */
  recent_units: number | null; recent_value: number | null;
}

export interface DeadStock { parts: string[]; cols: Record<string, (number | boolean)[]> }

/** Vehicle families whose workshop lines fell to less than half of the earlier rate in the last 6 months. */
export function leavingFamilies(l: Lines, M: Monthly): Set<string> {
  const T = M.T, lo = M.periods[0], out = new Set<string>();
  if (T < 12) return out;
  const cnt = new Map<string, Float64Array>();
  for (let i = 0; i < l.n; i++) {
    const f = l.vehicle_family[i];
    if (!f) continue;
    if (!cnt.has(f)) cnt.set(f, new Float64Array(T));
    cnt.get(f)![l.period[i] - lo]++;
  }
  for (const [f, c] of cnt) {
    let a = 0, b = 0;
    for (let t = 0; t < T; t++) { if (t >= T - 6) a += c[t]; else b += c[t]; }
    const recent = a / 6, earlier = b / (T - 6);
    if (earlier >= 1 && recent < 0.5 * earlier) out.add(f);
  }
  return out;
}

/** Top vehicle families per part, by number of lines. */
function partFamilies(l: Lines, idx: Map<string, number>, N: number): string[][] {
  const m: Map<string, number>[] = Array.from({ length: N }, () => new Map());
  for (let i = 0; i < l.n; i++) {
    const f = l.vehicle_family[i], j = idx.get(l.material[i]);
    if (!f || j === undefined) continue;
    m[j].set(f, (m[j].get(f) ?? 0) + 1);
  }
  return m.map(x => [...x.entries()].sort((a, b) => b[1] - a[1] || cmpStr(a[0], b[0])).slice(0, 3).map(e => e[0]));
}

export function deadStock(M: Monthly, S: Seg, l: Lines | null, stock: DeadStock | null, plan: PlanT[] | null, hasVehicle: boolean, s: Partial<DeadSettings> = {}, facts: PartFacts | null = null) {
  const o: DeadSettings = { ...DEAD_DEFAULTS, ...Object.fromEntries(Object.entries(s).filter(([, v]) => typeof v === 'number' && Number.isFinite(v))) };
  const T = M.T, N = M.parts.length;
  const idx = new Map(M.parts.map((p, i) => [p, i]));
  const sIdx = stock ? new Map(stock.parts.map((p, i) => [p, i])) : null;
  const scol = (c: string, p: string) => {
    if (!stock || !stock.cols[c]) return NaN;
    const k = sIdx!.get(p);
    return k === undefined ? NaN : (stock.cols[c][k] as number);
  };
  const hasOnHand = !!(stock && stock.cols.on_hand);
  const planS = new Map((plan ?? []).map(r => [r.material, r.S]));
  const fam = l && hasVehicle ? partFamilies(l, idx, N) : null;
  const leaving = l && hasVehicle ? leavingFamilies(l, M) : new Set<string>();
  const all = [...M.parts];
  if (stock) for (const p of stock.parts) if (!idx.has(p)) all.push(p);
  const rc = facts?.receipts ?? null, used = facts?.used_6m ?? null;
  // the stock file has a short group code; the sales have the group name. Learn the name from the parts in both files
  const names = new Map<string, string[]>();
  if (facts) M.parts.forEach((p, i) => {
    const g = facts.group.get(p), nm = String(S.group[i] ?? '');
    if (g && nm) { if (!names.has(g)) names.set(g, []); names.get(g)!.push(nm); }
  });
  const groupName = new Map([...names].map(([g, v]) => [g, modeStr(v)]));
  const rows: DeadRow[] = [];
  for (const p of all) {
    const i = idx.get(p);
    let status: string, msl: number | null = null, sold = 0, u12 = 0, why = '';
    if (i === undefined) { status = 'No sales in data'; why = `No sale in the ${T} months of the data.`; }
    else {
      msl = S.msld[i]; sold = S.demand_months[i];
      let a = 0, b = 0;
      for (let t = Math.max(0, T - 12); t < T; t++) u12 += M.X[i * T + t];
      for (let t = 0; t < T; t++) { if (t >= T - 6) a += M.X[i * T + t]; else if (t >= T - 12) b += M.X[i * T + t]; }
      const falling = T >= 12 && b >= 3 && a < o.drop_ratio * b;
      if (sold === 0) { status = 'No sales in data'; msl = null; why = 'The data has only returns or cancelled sales for this part.'; }
      else if (msl >= o.dead_months) { status = 'Dead'; why = `Last sale ${msl} months ago.`; }
      else if (msl >= o.slow_months) { status = 'Slow'; why = `Last sale ${msl} months ago.`; }
      else if (S.new_part[i]) { status = 'Active'; why = 'New part. It started to sell recently.'; }
      else if (msl >= o.warn_months) { status = 'At risk'; why = `Last sale ${msl} months ago. It sold in ${sold} of ${T} months before.`; }
      else if (falling) { status = 'At risk'; why = `Sales fell from ${Math.round(b)} units (6 months before) to ${Math.round(a)} units (last 6 months).`; }
      else { status = 'Active'; why = `Sold in ${sold} of ${T} months.`; }
    }
    const got = rc?.last_of.get(p), born = rc?.first_of.get(p);
    if (isStuck(status)) {
      // the sales files do not have all the use (for example accessories for new vehicles), so the stock file decides that a part moves
      const u = used?.get(p) ?? 0;
      if (u > 0) { status = 'Active'; why = `The stock file shows ${Math.round(u)} units used in the last 6 months.`; }
      // "first receipt" is only known when the receipts start before the last 12 months
      else if (rc && born !== undefined && rc.last - rc.first >= o.new_months && rc.last - born < o.new_months) { status = 'New'; why = `First receipt: ${perStr(born)}. It is too early to decide.`; }
    }
    const oh = hasOnHand ? scol('on_hand', p) : NaN;
    let uc = scol('unit_cost', p);
    if (Number.isNaN(uc) && i !== undefined) uc = S.unit_cost[i];
    const ohOk = !Number.isNaN(oh), ucOk = !Number.isNaN(uc) && uc > 0;
    const value = ohOk && ucOk ? Math.max(oh, 0) * uc : null;
    const keep = planS.has(p) ? planS.get(p)! : (isStuck(status) ? 0 : null);
    const clear = ohOk && keep != null ? Math.max(Math.max(oh, 0) - keep, 0) : null;
    const models = fam && i !== undefined ? fam[i] : [];
    const modelLeaving = models.length > 0 && leaving.has(models[0]);
    let way = '';
    // the age for the action: months since the last sale or the last receipt, whichever is the more recent
    const sinceGot = rc && got !== undefined ? rc.last - got : null;
    const age = Math.min(msl ?? Infinity, sinceGot ?? Infinity);
    if (isStuck(status)) {
      if (clear === 0) way = (oh > 0) ? WAYS.plan : WAYS.hold;
      else if (age >= o.scrap_months) way = WAYS.scrap;
      else way = WAYS.discount;
    } else if (status === 'At risk' || status === 'New') way = WAYS.hold;
    if (modelLeaving) why += ` Most sales were for the ${models[0]}, and this model visits the workshop much less now.`;
    if (rc && isStuck(status)) why += got === undefined ? ` No receipt in the data (from ${perStr(rc.first)}).` : ` Last receipt: ${perStr(got)}.`;
    const units12 = rc ? Math.max(rc.units_12m.get(p) ?? 0, 0) : null;
    // a part that came in after the last sales month had no chance to sell yet
    const recent = units12 != null && ohOk && isStuck(status) && (got ?? 0) <= M.periods[T - 1] ? Math.min(Math.max(oh, 0), units12) : null;
    const fg = facts?.group.get(p) ?? '';
    const sv = scol('salvage_value', p);
    const decide = isStuck(status) && oh > 0 ? clear || oh : 0;
    rows.push({
      decide, decide_value: ucOk ? decide * uc : 0,
      material: p, description: i === undefined ? facts?.description.get(p) ?? '' : String(S.description[i] ?? ''), group: i === undefined ? groupName.get(fg) ?? fg : String(S.group[i] ?? ''),
      status, months_since_sale: msl, last_sale: msl == null ? '' : msl >= T ? '' : perStr(M.periods[T - 1 - msl]), sold_months: sold, units_12m: u12,
      on_hand: ohOk ? oh : null, unit_cost: ucOk ? uc : null, value, keep, clear,
      clear_value: clear != null && ucOk ? clear * uc : null, salvage_value: Number.isNaN(sv) ? null : sv, way,
      models: models.join(', '), model_leaving: modelLeaving, reason: why,
      last_receipt: got === undefined ? '' : perStr(got), months_since_receipt: sinceGot, received_12m: units12,
      recent_units: recent, recent_value: recent != null && ucOk ? recent * uc : null,
    });
  }
  return { rows, settings: o, has_on_hand: hasOnHand, months: T, has_vehicle: hasVehicle, receipts: rc ? { first: perStr(rc.first), last: perStr(rc.last) } : null, leaving: [...leaving].sort(cmpStr) };
}

export type DeadResult = ReturnType<typeof deadStock>;

const sumBy = (rows: DeadRow[], f: (r: DeadRow) => number | null) => rows.reduce((s, r) => s + (f(r) ?? 0), 0);
const stuck = (r: DeadRow) => isStuck(r.status);
const onShelf = (r: DeadRow, hasOH: boolean) => !hasOH || (r.on_hand ?? 0) > 0;

/** Parts that came in again in the last 12 months and are still on the shelf, but do not sell: the parts not to order again. */
export const recentRows = (d: DeadResult) => d.rows.filter(r => stuck(r) && onShelf(r, d.has_on_hand) && (r.recent_units ?? 0) > 0)
  .sort((a, b) => (b.recent_value ?? 0) - (a.recent_value ?? 0) || cmpStr(a.material, b.material));

export function deadSummary(d: DeadResult) {
  const H = d.has_on_hand;
  const shelf = d.rows.filter(r => onShelf(r, H));
  const statuses = STATUSES.map(s => {
    const g = shelf.filter(r => r.status === s);
    return { status: s, help: STATUS_HELP[s], parts: g.length, value: H ? sumBy(g, r => r.value) : null };
  });
  const st = shelf.filter(stuck);
  const recent = recentRows(d);
  const free = clearRows(d);
  const total = H ? sumBy(d.rows, r => r.value) : null;
  return {
    has_on_hand: H, months: d.months, settings: d.settings, statuses, leaving: d.leaving,
    stuck_parts: st.length, stuck_value: H ? sumBy(st, r => r.value) : null, total_value: total,
    free_value: H ? sumBy(free, r => r.decide_value) : null, free_parts: H ? free.length : null, free_units: H ? sumBy(free, r => r.decide) : null,
    fresh: H ? { parts: shelf.filter(r => r.status === 'New').length, value: sumBy(shelf.filter(r => r.status === 'New'), r => r.value) } : null,
    at_risk: shelf.filter(r => r.status === 'At risk').length,
    model_leaving_parts: st.filter(r => r.model_leaving).length,
    receipts: d.receipts,
    recent: d.receipts && H ? { parts: recent.length, units: sumBy(recent, r => r.recent_units), value: sumBy(recent, r => r.recent_value) } : null,
    count: H ? countOf(d) : null,
    can_find_dead: d.months > d.settings.dead_months,
  };
}

/** The parts to count on the shelf first: the highest stock value in parts that do not sell. */
export function countRows(d: DeadResult): DeadRow[] {
  return d.rows.filter(r => stuck(r) && (r.on_hand ?? 0) > 0).sort((a, b) => (b.value ?? 0) - (a.value ?? 0) || cmpStr(a.material, b.material))
    .slice(0, Math.max(1, Math.round(d.settings.count_parts)));
}
function countOf(d: DeadResult) { const c = countRows(d); return { parts: c.length, value: sumBy(c, r => r.value) }; }

/** The parts to decide on: dead, slow and unsold parts on the shelf, the largest value first. Every page shows the totals of this list. */
export function clearRows(d: DeadResult): DeadRow[] {
  return d.rows.filter(r => r.decide > 0).sort((a, b) => b.decide_value - a.decide_value || cmpStr(a.material, b.material));
}

export type DeadFilter = { status?: string; group?: string; q?: string; way?: string; receipt?: string };
export function deadList(d: DeadResult, f: DeadFilter = {}) {
  const H = d.has_on_hand;
  let t = d.rows.filter(r => r.status !== 'Active' && onShelf(r, H));
  if (f.status && f.status !== 'All') t = t.filter(r => (f.status === 'Stuck' ? stuck(r) : r.status === f.status));
  if (f.way && f.way !== 'All') t = t.filter(r => r.way === f.way);
  if (f.receipt === 'Recent') t = t.filter(r => (r.recent_units ?? 0) > 0);
  if (f.receipt === 'None') t = t.filter(r => stuck(r) && r.months_since_receipt == null);
  if (f.group && f.group !== 'All') t = t.filter(r => r.group === f.group);
  const q = (f.q || '').trim().toUpperCase();
  if (q) t = t.filter(r => r.material.toUpperCase().includes(q) || r.description.toUpperCase().includes(q));
  const rank = (r: DeadRow) => STATUSES.indexOf(r.status as any);
  t = [...t].sort((a, b) => (f.receipt === 'Recent' ? (b.recent_value ?? 0) - (a.recent_value ?? 0) : 0) || (H ? (b.value ?? 0) - (a.value ?? 0) : 0) || rank(a) - rank(b) ||
    (b.months_since_sale ?? 999) - (a.months_since_sale ?? 999) || cmpStr(a.material, b.material));
  return { total: t.length, rows: t };
}

export const DEAD_CSV_COLS: [string, keyof DeadRow][] = [
  ['material', 'material'], ['description', 'description'], ['material_group', 'group'], ['status', 'status'],
  ['months_since_last_sale', 'months_since_sale'], ['last_sale_month', 'last_sale'], ['months_with_sales', 'sold_months'],
  ['units_last_12_months', 'units_12m'], ['on_hand', 'on_hand'], ['unit_cost', 'unit_cost'], ['stock_value', 'value'],
  ['new_maximum', 'keep'], ['units_above_maximum', 'clear'], ['value_above_maximum', 'clear_value'], ['units_to_decide', 'decide'], ['value_to_decide', 'decide_value'], ['salvage_value_per_unit', 'salvage_value'],
  ['suggested_action', 'way'], ['vehicle_models', 'models'], ['model_leaving_fleet', 'model_leaving'], ['reason', 'reason'],
  ['last_receipt_month', 'last_receipt'], ['months_since_last_receipt', 'months_since_receipt'], ['units_received_last_12_months', 'received_12m'],
  ['unsold_units_received_last_12_months', 'recent_units'], ['value_of_unsold_units_received', 'recent_value'],
];
