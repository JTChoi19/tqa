// The Order page: the parts to order now, the deliveries that are late, and the parts not to order again.
// Wording follows ASD-STE100.
import type { PlanT } from './recommend';
import type { Lines } from './pipeline';
import { DAYS_PER_MONTH, dayStr, isOpen, isStale, parseDay, plannerStock, STALE_DAYS, type LeadTimes, type Receipts, type Supply } from './supply';
import { cmpStr } from './util';

export interface RiskRow {
  material: string; description: string; status: 'Out of stock' | 'Can run out'; on_hand: number; on_order: number; order_qty: number;
  unit_cost: number; order_cost: number; per_month: number; days_left: number; delivery_days: number; late_lines: number;
  /** Where the quantity comes from: the stock plan, or the use in the stock file for a part that has too few sales lines. */
  from: 'Plan' | 'Stock file';
  /** LARGE_UNITS or more, and more than LARGE_MONTHS months of average use. TMP looks at the monthly average, so it can reject the order as irregular. */
  large: boolean;
  /** The quantity after a cut to LARGE_MONTHS months of use. The same as order_qty when the quantity is not large. */
  cut_qty: number;
  /** Most sales come right after a delivery, so TQA possibly buys the part for each job. */
  per_job: boolean; note: string;
}
export const LARGE_MONTHS = 2, LARGE_UNITS = 10;
/** Bought for each job: at least JOB_SHARE of the sale lines come JOB_DAYS days or less after a delivery. With fewer than JOB_LINES lines it is not known. */
export const JOB_SHARE = 0.7, JOB_DAYS = 3, JOB_LINES = 3;

/** The parts that TQA possibly buys for each job. A sale before the first receipt does not count. */
export function jobParts(l: Lines, r: Receipts | null): Set<string> {
  const got = new Map<string, number[]>(), n = new Map<string, [number, number]>(), out = new Set<string>();
  if (!r) return out;
  for (let i = 0; i < r.n; i++) if (r.qty[i] > 0) { const a = got.get(r.material[i]); if (a) a.push(r.day[i]); else got.set(r.material[i], [r.day[i]]); }
  for (let i = 0; i < l.n; i++) {
    const g = l.qty[i] > 0 ? got.get(l.material[i]) : undefined, day = g ? parseDay(l.date[i]) : NaN;
    if (!g || Number.isNaN(day)) continue;
    let last = -Infinity;
    for (const d of g) if (d <= day && d > last) last = d;
    if (last === -Infinity) continue;
    const c = n.get(l.material[i]) ?? [0, 0];
    c[0]++; if (day - last <= JOB_DAYS) c[1]++;
    n.set(l.material[i], c);
  }
  for (const [p, [all, soon]] of n) if (all >= JOB_LINES && soon / all >= JOB_SHARE) out.add(p);
  return out;
}
export interface OpenRow {
  po: string; material: string; description: string; status: 'Late' | 'Old' | 'On time'; order_date: string; days_open: number; days_late: number;
  units: number; value: number; type: string; vendor: string; out_of_stock: string;
}
export interface SupplyPage {
  as_of: string; has_orders: boolean; has_stock: boolean; has_lead: boolean; stale_days: number;
  fast: number; risk: RiskRow[]; open: OpenRow[];
}
export interface OpenFilter { status?: string; q?: string }

/** Average units a month and the months with use, from the six full months in the stock file. Null when the file has no use columns. */
function stockUse(s: Supply): Map<string, { mean: number; months: number }> | null {
  const t = s.stock;
  if (!t || !t.periods.some(p => p.some(v => !Number.isNaN(v)))) return null;
  const by = new Map<string, number[]>();
  t.parts.forEach((p, i) => { const a = by.get(p) ?? t.periods.map(() => 0); t.periods.forEach((q, k) => { a[k] += q[i] || 0; }); by.set(p, a); });
  return new Map([...by].map(([p, a]) => [p, { mean: Math.max(a.reduce((x, y) => x + y, 0) / a.length, 0), months: a.filter(v => v > 0).length }]));
}

/** `fast` says if a part is fast-moving in the sales files. `plan` is null before the first plan. `review_days`: days between two orders. */
export function supplyPage(s: Supply, lead: LeadTimes | null, plan: PlanT[] | null, fast: (part: string) => boolean,
  o_: { fast_share?: number; review_days?: number; sold_6m?: (part: string) => number; job?: Set<string> } = {}): SupplyPage {
  const { fast_share = 0.5, review_days = DAYS_PER_MONTH / 4, sold_6m = () => 0, job = new Set<string>() } = o_;
  const at = new Map((s.stock?.parts ?? []).map((p, i) => [p, i]));
  const hand = new Map<string, number>();
  s.stock?.parts.forEach((p, i) => hand.set(p, (hand.get(p) ?? 0) + s.stock!.on_hand[i]));
  const o = s.orders, open: OpenRow[] = [], late = new Map<string, number>();
  const days = (m: string) => (lead ? lead.by.get(m) ?? lead.usual : NaN);
  if (o) for (let i = 0; i < o.n; i++) {
    if (!isOpen(o, i)) continue;
    const m = o.material[i], age = Math.max(s.as_of - o.day[i], 0), over = age - days(m);
    // without receipts there is no usual delivery time, so no line is called late
    const status = isStale(o, i, s.as_of) ? 'Old' : over > 0 ? 'Late' : 'On time';
    if (status === 'Late') late.set(m, (late.get(m) ?? 0) + 1);
    const k = at.get(m);
    open.push({ po: o.po[i], material: m, description: o.description[i] || (k === undefined ? '' : s.stock!.description[k]), status,
      order_date: dayStr(o.day[i]), days_open: age, days_late: over > 0 ? over : 0, units: o.open[i], value: o.open[i] * o.price[i],
      type: o.type[i], vendor: o.vendor[i], out_of_stock: !s.stock ? '' : (hand.get(m) ?? 0) > 0 ? 'No' : 'Yes' });
  }
  const rank = { Late: 0, 'On time': 1, Old: 2 };
  open.sort((a, b) => rank[a.status] - rank[b.status] || b.value - a.value || cmpStr(a.po + a.material, b.po + b.material));

  const risk: RiskRow[] = [];
  let nFast = 0;
  const check = (m: string, name: string, cost: number, oh: number, onOrder: number, mu: number, planQty: number | null) => {
    nFast++;
    const wait = days(m), left = oh / (mu / DAYS_PER_MONTH);
    if (oh > 0 && !(left < wait)) return;
    // no stock plan for this part: order the average use until the next order arrives
    const qty = planQty ?? Math.max(Math.ceil(mu * ((wait || 0) + review_days) / DAYS_PER_MONTH) - oh - onOrder, 0);
    const large = qty >= LARGE_UNITS && qty > LARGE_MONTHS * mu, n = late.get(m) ?? 0, d = Math.floor(left);
    const note = [oh > 0 ? (d < 1 ? 'Less than 1 day left' : `${d} ${d === 1 ? 'day' : 'days'} left`) : 'Out of stock', n ? 'Another order is late' : '',
      planQty === null ? 'Quantity from the stock file' : ''].filter(x => x).join('. ');
    risk.push({ material: m, description: name, status: oh > 0 ? 'Can run out' : 'Out of stock', on_hand: oh, on_order: onOrder, order_qty: qty, unit_cost: cost,
      order_cost: qty * (cost || 0), per_month: mu, days_left: left, delivery_days: wait, late_lines: n, from: planQty === null ? 'Stock file' : 'Plan', large,
      cut_qty: large ? Math.max(Math.floor(LARGE_MONTHS * mu), 1) : qty, per_job: job.has(m), note });
  };
  if (s.stock && plan) {
    const done = new Set<string>();
    for (const r of plan) {
      if (!(r.mu > 0 && r.S > 0) || !fast(r.material)) continue;
      done.add(r.material);
      const oh = Math.max(r.on_hand || 0, 0);
      check(r.material, r.description ?? '', r.unit_cost, oh, Math.max(r.current_level - oh, 0), r.mu, r.order_qty ?? 0);
    }
    // some use has no sales line (for example accessories for new vehicles). When the sales files show less than half of the use,
    // the stock file decides if the part moves fast. For the other parts, the plan already knows the demand
    const st = plannerStock(s)!, need = fast_share * s.stock.periods.length;
    const at2 = new Map(st.parts.map((p, i) => [p, i]));
    for (const [m, u] of stockUse(s) ?? []) {
      if (done.has(m) || !(u.mean > 0) || u.months < need || sold_6m(m) >= u.mean * s.stock.periods.length / 2) continue;
      const k = at2.get(m)!;
      check(m, s.stock.description[at.get(m)!], st.cols.unit_cost[k], Math.max(st.cols.on_hand[k] || 0, 0), st.cols.on_order?.[k] ?? 0, u.mean, null);
    }
  }
  risk.sort((a, b) => b.order_cost - a.order_cost || cmpStr(a.material, b.material));
  return { as_of: Number.isNaN(s.as_of) ? '' : dayStr(s.as_of), has_orders: !!o, has_stock: !!s.stock, has_lead: !!lead, stale_days: STALE_DAYS, fast: nFast, risk, open };
}

export function openList(d: SupplyPage, f: OpenFilter = {}): OpenRow[] {
  const q = (f.q ?? '').trim().toUpperCase();
  return d.open.filter(r => (!f.status || f.status === 'All' || r.status === f.status)
    && (!q || r.material.toUpperCase().includes(q) || r.description.toUpperCase().includes(q) || r.po.toUpperCase().includes(q)));
}

export function supplySummary(d: SupplyPage) {
  const sum = (st: OpenRow['status']) => { const r = d.open.filter(x => x.status === st); return { lines: r.length, value: r.reduce((a, x) => a + x.value, 0) }; };
  const out = d.risk.filter(r => r.status === 'Out of stock'), buy = orderRows(d), add = (r: RiskRow[], f: (x: RiskRow) => number) => r.reduce((a, x) => a + f(x), 0);
  return { as_of: d.as_of, has_orders: d.has_orders, has_stock: d.has_stock, has_lead: d.has_lead, stale_days: d.stale_days, fast: d.fast,
    at_risk: d.risk.length, out: out.length, out_not_ordered: out.filter(r => !(r.on_order > 0)).length, late: sum('Late'), old: sum('Old'), on_time: sum('On time'),
    order: { parts: buy.length, units: add(buy, r => r.order_qty), cost: add(buy, r => r.order_cost), out: buy.filter(r => r.status === 'Out of stock').length,
      large: buy.filter(r => r.large).length, from_stock_file: buy.filter(r => r.from === 'Stock file').length } };
}
/** The parts to order: fast-moving, out of stock or low, and the open orders are not enough. */
export const orderRows = (d: SupplyPage) => d.risk.filter(r => r.order_qty > 0);

export const ORDER_COLS = ['material', 'order_qty', 'description', 'unit_cost', 'order_cost', 'note', 'on_hand', 'on_order', 'per_month', 'days_left', 'delivery_days', 'cut_qty', 'per_job'] as const;
export const OPEN_COLS = ['po', 'material', 'description', 'status', 'order_date', 'days_open', 'days_late', 'units', 'value', 'type', 'vendor', 'out_of_stock'] as const;
