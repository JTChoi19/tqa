// The groups on the Clear page: management approves a group, not a part. Each group has a test on past months:
// how many parts like these sold later? Wording follows ASD-STE100.
import type { Monthly } from './pipeline';
import { DEAD_DEFAULTS, type DeadRow } from './deadstock';
import { perOfDay, type Receipts, type StockMonth } from './supply';
import { perStr } from './util';

/** 1 = no movement for a long time, 2 = the last movement is one to two years ago, 3 = some movement in the last year. */
const groupOfAge = (age: number) => (age >= DEAD_DEFAULTS.scrap_months ? 1 : age >= DEAD_DEFAULTS.dead_months ? 2 : 3);

/** A movement is a sale or a receipt. A part that the plan still keeps goes to group 3, because it is too early to clear it. */
export const clearGroup = (r: DeadRow) =>
  (r.clear === 0 ? 3 : groupOfAge(Math.min(r.months_since_sale ?? Infinity, r.months_since_receipt ?? Infinity)));

/** Months between the test date and the last sales month. */
const TEST_MONTHS = [10, 4];

/** `warn` is the same test for the early warning: parts with the last sale 3 to 5 months before the date. */
export interface SoldLater { at: string; months: number; parts: number[]; sold: number[]; warn: { parts: number; sold: number } }

/**
 * For two past dates, put the parts that were then on the shelf in the same groups, and count the parts that sold after that date.
 * The files have no old stock, so the stock then = the stock now + the sales after - the receipts after. This is an estimate.
 * The list is empty when a file is missing, or when there are less than 12 months of sales and receipts before the date.
 */
export function soldLater(M: Monthly, stock: StockMonth | null, r: Receipts | null): SoldLater[] {
  if (!stock || !r || !r.n) return [];
  const T = M.T, idx = new Map(M.parts.map((p, i) => [p, i])), got = new Map<string, [number, number][]>();
  let first = Infinity;
  for (let i = 0; i < r.n; i++) {
    const p = perOfDay(r.day[i]), g = got.get(r.material[i]);
    if (p < first) first = p;
    if (g) g.push([p, r.qty[i]]); else got.set(r.material[i], [[p, r.qty[i]]]);
  }
  const hand = new Map<string, number>();
  stock.parts.forEach((p, k) => hand.set(p, (hand.get(p) ?? 0) + Math.max(stock.on_hand[k] || 0, 0)));
  // a part that sold out can be missing in the stock file, so look at the parts of all three files
  const all = new Set([...hand.keys(), ...M.parts, ...got.keys()]), out: SoldLater[] = [];
  for (const months of TEST_MONTHS) {
    const t = T - 1 - months, at = M.periods[t];
    if (t < DEAD_DEFAULTS.dead_months - 1 || at - first < DEAD_DEFAULTS.dead_months - 1) continue;
    const parts = [0, 0, 0], sold = [0, 0, 0], warn = { parts: 0, sold: 0 };
    for (const p of all) {
      let units = hand.get(p) ?? 0, sale = -1, later = false, start = Infinity, last = -Infinity;
      const i = idx.get(p);
      if (i !== undefined) for (let u = 0; u < T; u++) {
        const x = M.X[i * T + u];
        if (u > t) { units += x; if (x > 0) later = true; } else if (x > 0) sale = u;
      }
      for (const [q, n] of got.get(p) ?? []) {
        if (q > at) units -= n;
        else if (n > 0) { if (q > last) last = q; if (q < start) start = q; }
      }
      const since = sale < 0 ? Infinity : t - sale;
      if (units > 0 && since >= DEAD_DEFAULTS.warn_months && since < DEAD_DEFAULTS.slow_months) { warn.parts++; if (later) warn.sold++; }
      // the same rules as today: it did not sell for some months, and it did not come in for the first time in the last 12 months
      if (units <= 0 || since < DEAD_DEFAULTS.slow_months || (start < Infinity && at - start < DEAD_DEFAULTS.new_months && at - first >= DEAD_DEFAULTS.new_months)) continue;
      const g = groupOfAge(Math.min(since, at - last)) - 1;
      parts[g]++; if (later) sold[g]++;
    }
    out.push({ at: perStr(at), months, parts, sold, warn });
  }
  return out;
}
