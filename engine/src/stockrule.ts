// The stocking rule for parts that rarely sell. It changes the levels after the solver, because the 95% target counts units:
// a few parts with many units can meet it, while parts that customers ask for in many months get no stock.
import type { Lines } from './pipeline';

/** Below this number of months of data, "sold in 1 or 2 months" does not say that a part is rare. */
export const RULE_MIN_DATA = 12;
/** `min_requests`: a part with this number of sale lines is not rare, also when it is new and sold in few months (0 = months only). */
export interface RuleSettings { min_months: number; usual_max_cost: number; min_requests: number }

/** One usual order for each part (3 of 4 sale lines have this quantity or less) and its number of sale lines. Lines after the last month are not used. */
export function usualOrders(l: Lines, last: number): Map<string, { usual: number; requests: number }> {
  const q = new Map<string, number[]>(), out = new Map<string, { usual: number; requests: number }>();
  for (let i = 0; i < l.n; i++) if (l.qty[i] > 0 && l.period[i] <= last) (q.get(l.material[i]) ?? q.set(l.material[i], []).get(l.material[i])!).push(l.qty[i]);
  q.forEach((a, m) => { a.sort((x, y) => x - y); out.set(m, { usual: Math.ceil(a[Math.floor((a.length - 1) * 0.75)]), requests: a.length }); });
  return out;
}

export type RuleEffect = 'rare' | 'usual' | null;
/** The level after the rule. A critical part keeps the level of the solver, because it has its own target. */
export function ruleLevel(S: number, months: number, requests: number, usual: number, unitCost: number, pack: number, critical: boolean, r: RuleSettings): { S: number; effect: RuleEffect } {
  if (critical || !r.min_months) return { S, effect: null };
  if (months < r.min_months && !(r.min_requests > 0 && requests >= r.min_requests)) return S > 0 ? { S: 0, effect: 'rare' } : { S, effect: null };
  const u = pack > 1 ? Math.ceil(usual / pack) * pack : usual;
  return u > S && u * unitCost <= r.usual_max_cost ? { S: u, effect: 'usual' } : { S, effect: null };
}
