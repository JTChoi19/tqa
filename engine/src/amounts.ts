// Line amounts for the money pages (Overview, Sales mix, Data check). Phase 4.
// Some sales exports give the SRP, the sales amount and the cost for ONE unit, but the discount for the whole line.
// Then "SRP less discount" is wrong for lines with 2 or more units. The check: for parts sold both 1 at a time and in
// larger amounts, compare the amount on the larger lines with the amount on the 1-unit lines. Line totals grow with
// the quantity; unit values do not. When the file has unit values, the line amounts are rebuilt:
//   sales = SRP x qty - |discount|, cost = cost x qty. Return lines (negative quantity) stay as they are.
// The planner does not use this (it keeps the parity with the Python reference). Wording follows ASD-STE100.
import type { Lines } from './pipeline';
import { median } from './util';

export interface Amounts { revenue: Float64Array; cost: Float64Array; per_unit: boolean; ratio: number | null; lines_checked: number; basis: string }

export function lineAmounts(l: Lines): Amounts {
  const hasSrp = Array.from(l.srp).some(v => v > 0);
  const val = (i: number) => (hasSrp ? l.srp[i] : Math.abs(l.cost[i]));
  const one = new Map<string, number[]>();
  for (let i = 0; i < l.n; i++) if (l.qty[i] === 1 && val(i) > 0) {
    let a = one.get(l.material[i]); if (!a) { a = []; one.set(l.material[i], a); } a.push(val(i));
  }
  const m1 = new Map([...one].map(([k, a]) => [k, median(a)]));
  const ratios: number[] = [];
  for (let i = 0; i < l.n; i++) {
    const q = l.qty[i];
    if (!(q >= 2) || !(val(i) > 0)) continue;
    const b = m1.get(l.material[i]);
    if (b) ratios.push(val(i) / b / q);
  }
  const ratio = ratios.length ? median(ratios) : null;
  // ratio near 1/q (here < 0.75) means unit values; near 1 means line totals
  const perUnit = ratio != null && ratios.length >= 50 && ratio < 0.75;
  const basis = hasSrp ? 'SRP' : 'cost';
  if (!perUnit) return { revenue: l.revenue, cost: l.cost, per_unit: false, ratio, lines_checked: ratios.length, basis };
  const revenue = new Float64Array(l.n), cost = new Float64Array(l.n);
  for (let i = 0; i < l.n; i++) {
    const q = l.qty[i], sg = 1, aq = q;
    // returns (negative quantity) carry line totals in the exports checked, so they stay as they are
    if (q <= 0) { revenue[i] = l.revenue[i]; cost[i] = l.cost[i]; continue; }
    // a line with no sales amount (warranty, free part) stays at zero
    cost[i] = sg * Math.abs(l.cost[i]) * aq;
    if (l.revenue[i] === 0) revenue[i] = 0;
    else if (hasSrp && l.srp[i] > 0) revenue[i] = sg * Math.max(l.srp[i] * aq - Math.abs(Number.isNaN(l.discount[i]) ? 0 : l.discount[i]), 0);
    else revenue[i] = sg * Math.abs(l.revenue[i]) * aq;
  }
  return { revenue, cost, per_unit: true, ratio, lines_checked: ratios.length, basis };
}
