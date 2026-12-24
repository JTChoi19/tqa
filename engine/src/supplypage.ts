// The Supply page: fast-moving parts that can run out, deliveries that are late, and old open orders.
// Wording follows ASD-STE100.
import type { PlanT } from './recommend';
import { DAYS_PER_MONTH, dayStr, isOpen, isStale, STALE_DAYS, type LeadTimes, type Supply } from './supply';
import { cmpStr } from './util';

export interface RiskRow {
  material: string; description: string; status: 'Out of stock' | 'Can run out'; on_hand: number; on_order: number; order_qty: number;
  per_month: number; days_left: number; delivery_days: number; value_per_month: number; late_lines: number;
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

/** `fast` says if a part is fast-moving. `plan` is null before the first plan. */
export function supplyPage(s: Supply, lead: LeadTimes | null, plan: PlanT[] | null, fast: (part: string) => boolean): SupplyPage {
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
  if (s.stock && plan) for (const r of plan) {
    if (!(r.mu > 0 && r.S > 0) || !fast(r.material)) continue;
    nFast++;
    const oh = Math.max(r.on_hand || 0, 0), left = oh / (r.mu / DAYS_PER_MONTH), wait = days(r.material);
    if (oh > 0 && !(left < wait)) continue;
    risk.push({ material: r.material, description: r.description ?? '', status: oh > 0 ? 'Can run out' : 'Out of stock', on_hand: oh,
      on_order: Math.max(r.current_level - oh, 0), order_qty: r.order_qty ?? 0, per_month: r.mu, days_left: left, delivery_days: wait,
      value_per_month: r.mu * r.unit_cost, late_lines: late.get(r.material) ?? 0 });
  }
  risk.sort((a, b) => b.value_per_month - a.value_per_month || cmpStr(a.material, b.material));
  return { as_of: Number.isNaN(s.as_of) ? '' : dayStr(s.as_of), has_orders: !!o, has_stock: !!s.stock, has_lead: !!lead, stale_days: STALE_DAYS, fast: nFast, risk, open };
}

export function openList(d: SupplyPage, f: OpenFilter = {}): OpenRow[] {
  const q = (f.q ?? '').trim().toUpperCase();
  return d.open.filter(r => (!f.status || f.status === 'All' || r.status === f.status)
    && (!q || r.material.toUpperCase().includes(q) || r.description.toUpperCase().includes(q) || r.po.toUpperCase().includes(q)));
}

export function supplySummary(d: SupplyPage) {
  const sum = (st: OpenRow['status']) => { const r = d.open.filter(x => x.status === st); return { lines: r.length, value: r.reduce((a, x) => a + x.value, 0) }; };
  const out = d.risk.filter(r => r.status === 'Out of stock');
  return { as_of: d.as_of, has_orders: d.has_orders, has_stock: d.has_stock, has_lead: d.has_lead, stale_days: d.stale_days, fast: d.fast,
    at_risk: d.risk.length, out: out.length, out_not_ordered: out.filter(r => !(r.on_order > 0)).length, late: sum('Late'), old: sum('Old'), on_time: sum('On time') };
}

export const RISK_COLS = ['material', 'description', 'status', 'on_hand', 'on_order', 'order_qty', 'per_month', 'days_left', 'delivery_days', 'late_lines'] as const;
export const OPEN_COLS = ['po', 'material', 'description', 'status', 'order_date', 'days_open', 'days_late', 'units', 'value', 'type', 'vendor', 'out_of_stock'] as const;
