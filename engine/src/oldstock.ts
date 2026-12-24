// Is it worth keeping old parts? For each sale, how long before it did the part last come in?
// Wording follows ASD-STE100.
import type { Lines, Monthly } from './pipeline';
import { dayStr, type Receipts } from './supply';
import { perStr } from './util';

/** A sale is from old stock when the last receipt of the part is more than OLD_MONTHS months before the sale, or when there is no receipt. */
export const OLD_MONTHS = 6;
/** A rare part sold in this number of months or less. */
const RARE_MONTHS = 5;

export interface OldStock {
  sales: number; old: number; from: string; old_months: number;
  /** Sales of rare parts, and how many of them had a receipt in the month of the sale or the month before. */
  rare_sales: number; rare_recent: number; rare_months: number;
}

/** The files have the month of each sale, so the age is in months. Null when the receipts do not start early enough to know the age. */
export function oldStock(l: Lines, M: Monthly, r: Receipts | null): OldStock | null {
  if (!r || !r.n) return null;
  const per = (d: number) => { const [y, m] = dayStr(d).split('-'); return +y * 12 + +m - 1; };
  const got = new Map<string, Set<number>>();
  let first = Infinity, last = -Infinity;
  for (let i = 0; i < r.n; i++) {
    const p = per(r.day[i]);
    if (p < first) first = p;
    if (p > last) last = p;
    if (!(r.qty[i] > 0)) continue;
    if (!got.has(r.material[i])) got.set(r.material[i], new Set());
    got.get(r.material[i])!.add(p);
  }
  // a sale can only be judged when the receipts go back OLD_MONTHS months, and when they go on to the month of the sale
  const start = Math.max(first + OLD_MONTHS, M.periods[0]);
  const months = new Map(M.parts.map((p, i) => { let n = 0; for (let t = 0; t < M.T; t++) if (M.X[i * M.T + t] > 0) n++; return [p, n]; }));
  const o: OldStock = { sales: 0, old: 0, from: perStr(start), old_months: OLD_MONTHS, rare_sales: 0, rare_recent: 0, rare_months: RARE_MONTHS };
  for (let i = 0; i < l.n; i++) {
    const p = l.period[i];
    if (!(l.qty[i] > 0) || p < start || p > last) continue;
    const g = got.get(l.material[i]);
    let age = Infinity;
    for (let k = 0; k <= OLD_MONTHS && g; k++) if (g.has(p - k)) { age = k; break; }
    o.sales++;
    if (age === Infinity) o.old++;
    if ((months.get(l.material[i]) ?? 0) <= RARE_MONTHS) { o.rare_sales++; if (age <= 1) o.rare_recent++; }
  }
  return o.sales ? o : null;
}
