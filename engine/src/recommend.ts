// Plain-language decisions from the plan (port of tqa/recommend.py). Wording follows ASD-STE100.
import { DAYS_PER_MONTH } from './supply';
import type { RuleEffect } from './stockrule';
import { commas, fixed, fmtG, median } from './util';

export const GROUP_NAMES: Record<string, string> = {
  Smooth: 'Steady sellers', Erratic: 'Steady sellers, uneven amounts', Intermittent: 'Occasional sellers',
  Lumpy: 'Occasional sellers, uneven amounts', Sparse: 'Rare parts (sold in 1 month only)',
};
export const GROUP_HELP: Record<string, string> = {
  Smooth: 'These parts sell almost every month in similar amounts.',
  Erratic: 'These parts sell almost every month, but the amount changes a lot.',
  Intermittent: 'These parts do not sell every month. The amount is usually similar.',
  Lumpy: 'These parts do not sell every month. The amount changes a lot.',
  Sparse: 'These parts sold in only 1 month of the data.',
};
export const ACTIONS = ['Stop stocking', 'Keep less', 'Keep more', 'Start stocking', 'No change'];
export const ACTION_HELP: Record<string, string> = {
  'Stop stocking': 'Do not keep these parts on the shelf. Order a part when a customer asks for it.',
  'Keep less': 'Keep fewer units of these parts. Use the new maximum when you order.',
  'Keep more': 'Keep more units of these parts. Customers wait too often at the current level.',
  'Start stocking': 'Start to keep these parts on the shelf. Customers ask for them often enough.',
  'No change': 'The current level is correct.',
};
const WHY: Record<string, string> = {
  'Stop stocking': 'Sales are rare. A shelf stock costs more than a special order when a customer asks.',
  'Keep less': 'The current level is more than the expected sales need.',
  'Keep more': 'The current level is too low. Customers wait too often.',
  'Start stocking': 'The part sells often enough. A small stock prevents waits.',
  'No change': 'The current level is correct.',
};

export function classify(rec: number, cur: number): string {
  rec = Number.isNaN(rec) ? 0 : rec; cur = Number.isNaN(cur) ? 0 : cur;
  if (cur > 0 && rec === 0) return 'Stop stocking';
  if (rec === 0 && cur === 0) return 'No change';
  if (cur === 0 && rec > 0) return 'Start stocking';
  if (rec > cur) return 'Keep more';
  if (rec < cur) return 'Keep less';
  return 'No change';
}

export function reason(a: string, mu: number, dm: number, n: number, drop: boolean, rule: RuleEffect = null): string {
  const sold = `Sold in ${Math.trunc(dm)} of ${Math.trunc(n)} months. Forecast: ${mu >= 10 ? commas(mu) : fixed(mu, 1)} units a month.`;
  let why = WHY[a];
  if (rule === 'usual' && a !== 'Keep less') why = 'The new maximum is one usual order, so the next customer does not wait.';
  if (rule === 'rare') why = 'The part sold in too few months to keep stock. Order it when a customer asks.';
  if (drop) {
    why = 'Sales fell to almost zero in the last 3 months. A newer part may replace this part.';
    if (a === 'Stop stocking') why += ' Do not order more. Sell the remaining stock first.';
  }
  return `${sold} ${why}`;
}

/** One row of the plan table (the columns the page and the CSV use). */
export interface PlanT {
  material: string; description: string | null; group: string | null; group_name: string | null; action: string;
  current_level: number; S: number; mu: number; fill_rate: number; reason: string; OH: number; cost: number;
  unit_cost: number; on_hand?: number; order_qty?: number; dispose_qty: number; writedown: number;
  /** Requests a month, when the plan counts requests. The ready shares then have this weight, else they have the units a month. */
  requests?: number;
  months_cover: number; cur_fill: number; cur_OH: number; cur_cost: number; on_shelf: boolean;
}

const MAX_COVER = 12;
/** 0.25 months means one week. The page gives the time in days, so a number of full days has its own text. */
export function reviewText(m: number): string {
  if (m === 0.25) return 'week';
  if (m === 0.5) return '2 weeks';
  const d = m * DAYS_PER_MONTH, n = Math.round(d);
  if (d < 31 && n > 0 && Math.abs(d - n) < 1e-6) return n === 1 ? 'day' : n === 7 ? 'week' : `${n} days`;
  return `${fmtG(m)} month${m !== 1 ? 's' : ''}`;
}
const coverText = (m: number) => (m < 1 ? `${Math.max(1, Math.round(m * 30))} days` : `${fixed(m, 1)} months`);
const unitRule = (u: number) => `Keep about ${fmtG(Math.ceil(u))} unit${Math.ceil(u) !== 1 ? 's' : ''} of each part on the shelf. `;

export function build(t: PlanT[], reviewMonths: number, hasStock: boolean) {
  let wS = 0, wNow = 0, wRec = 0;
  for (const r of t) { const w = Math.max(r.requests ?? r.mu, 0); wS += w; wNow += w * r.cur_fill; wRec += w * r.fill_rate; }
  const sum = (f: (r: PlanT) => number, rows = t) => rows.reduce((s, r) => { const v = f(r); return Number.isNaN(v) ? s : s + v; }, 0);
  const head = {
    lines_now: t.filter(r => r.on_shelf).length, lines_rec: t.filter(r => r.S > 0).length,
    units_now: sum(r => r.cur_OH), units_rec: sum(r => r.OH),
    ready_now: wNow / Math.max(wS, 1e-9), ready_rec: wRec / Math.max(wS, 1e-9),
    cost_now: sum(r => r.cur_cost), cost_rec: sum(r => r.cost), parts: t.length,
    value_now: sum(r => r.cur_OH * r.unit_cost), value_rec: sum(r => r.OH * r.unit_cost),
    // the units on the shelf above the new maximum: they stay until TQA clears or sells them
    value_over: sum(r => Math.max(r.cur_OH - r.S, 0) * r.unit_cost),
  };
  const actions = ACTIONS.map(a => {
    const g = t.filter(r => r.action === a);
    return { action: a, help: ACTION_HELP[a], parts: g.length, units_change: sum(r => r.S - r.current_level, g), cost_change: sum(r => r.cost - r.cur_cost, g) };
  });
  const groups = [...new Set(t.map(r => r.group).filter((g): g is string => g != null))].sort();
  const rules = groups.map(grp => {
    const g = t.filter(r => r.group === grp), stocked = g.filter(r => r.S > 0);
    const share = stocked.length / Math.max(g.length, 1);
    let cover = stocked.length ? median(stocked.map(r => r.months_cover)) : 0;
    let rule: string;
    if (share < 0.2) {
      rule = 'Do not keep these parts in stock. Order a part when a customer asks for it. ' +
        `Exception: keep stock of the ${commas(stocked.length)} parts that the list shows.`;
    } else {
      // when the forecast is almost zero, months of sales is a very large number with no meaning: give units
      rule = (cover <= MAX_COVER ? `Keep about ${coverText(cover)} of expected sales on the shelf. ` : unitRule(median(stocked.map(r => r.S)))) +
        `Check the stock and order every ${reviewText(reviewMonths)}.`;
      if (share < 0.9) rule += ` Do not keep the other ${commas(g.length - stocked.length)} parts. Order them when a customer asks.`;
    }
    if (Number.isNaN(cover)) cover = 0;
    return {
      group: grp, name: GROUP_NAMES[grp] ?? grp, help: GROUP_HELP[grp] ?? '', parts: g.length, stocked: stocked.length,
      share_stocked: share, lines_now: g.filter(r => r.on_shelf).length, months_cover: cover, rule,
      units_now: sum(r => r.current_level, g), units_rec: sum(r => r.S, g),
    };
  });
  const extra: Record<string, unknown> = {};
  if (hasStock) {
    const o = t.filter(r => (r.order_qty ?? 0) > 0);
    extra.order = { parts: o.length, units: sum(r => r.order_qty!, o), value: sum(r => r.order_qty! * r.unit_cost, o) };
  }
  if (hasStock) {
    const d = t.filter(r => r.dispose_qty > 1e-6);
    extra.clear = { parts: d.length, units: sum(r => r.dispose_qty, d), writedown: sum(r => r.writedown, d) };
  }
  return { headline: head, actions, rules, extra };
}
