// Per-unit amounts. Some sales exports (the TQA PRS export is one) give the SRP, the sales amount ("SRP less
// discount") and the cost for ONE unit, but the discount for the whole line. Then the sales amount is wrong for
// lines with 2 or more units, and cost / units is too low as a unit cost.
// The check: for parts sold both 1 at a time and in larger amounts, compare the amount on the larger lines with the
// amount on the 1-unit lines of the same part. Line totals grow with the quantity; unit values do not.
// When the file has unit values, the pipeline rebuilds the line amounts on sale lines (quantity above 0):
//   sales = max(SRP x qty - |discount|, 0)  (a line with a sales amount of 0 stays 0)
//   cost  = |cost| x qty
// Return lines (negative quantity) carry line totals in the exports checked, so they stay as they are.
// Same rule in the Python reference (tqa/pipeline.py: rebuild_unit_amounts). Wording follows ASD-STE100.
import type { Lines } from './pipeline';
import { median } from './util';

export interface UnitCheck { per_unit: boolean; ratio: number | null; lines_checked: number; basis: string }

export function detectUnitAmounts(l: Pick<Lines, 'n' | 'qty' | 'srp' | 'cost' | 'material'>): UnitCheck {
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
  // a ratio near 1/q (here below 0.75) means unit values; near 1 means line totals
  return { per_unit: ratio != null && ratios.length >= 50 && ratio < 0.75, ratio, lines_checked: ratios.length, basis: hasSrp ? 'SRP' : 'cost' };
}

/** Rebuild the sale-line amounts in place (only when detectUnitAmounts says the file has unit values). */
export function rebuildUnitAmounts(l: Pick<Lines, 'n' | 'qty' | 'srp' | 'discount' | 'revenue' | 'cost'>) {
  for (let i = 0; i < l.n; i++) {
    const q = l.qty[i];
    if (!(q > 0)) continue;
    l.cost[i] = Math.abs(l.cost[i]) * q;
    if (l.revenue[i] === 0) continue;
    const d = Number.isNaN(l.discount[i]) ? 0 : Math.abs(l.discount[i]);
    l.revenue[i] = l.srp[i] > 0 ? Math.max(l.srp[i] * q - d, 0) : Math.abs(l.revenue[i]) * q;
  }
}

/** Line sales and cost for the money pages. The pipeline already rebuilt them; this says whether it did. */
export interface Amounts extends UnitCheck { revenue: Float64Array; cost: Float64Array }
export function lineAmounts(l: Lines, audit: Record<string, any>): Amounts {
  const u = audit.per_unit_amounts as UnitCheck | undefined;
  return { revenue: l.revenue, cost: l.cost, per_unit: !!u?.per_unit, ratio: u?.ratio ?? null, lines_checked: u?.lines_checked ?? 0, basis: u?.basis ?? '' };
}
