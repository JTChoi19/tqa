// The goal of the plan, from the number of customer requests that the stock serves. One request is one sale line.
// The MILP (optimization.ts) selects one maximum level S for each part. The goal is the most
//   request_value × requests a month × ready(S) − average stock value(S)
// `request_value` is the most stock (₱) that TQA wants to keep to serve one more request each month.
import { fitted, residualSigma } from './forecasting';
import type { Cand } from './optimization';
import type { Lines, Monthly } from './pipeline';
import { nbParams } from './stats';

/** Only the last YEAR months count, and each older month counts DECAY times the next one. */
const YEAR = 12, DECAY = 0.8;
/** A new part with fewer (weighted) requests than this has its average over the full time, not only since its first sale. */
const NEW_MIN = 3;
/** The usual quantities of one request: these points of its sale lines, each with the same weight. */
const SIZE_Q = [0.1, 0.3, 0.5, 0.7, 0.9];
const TAIL = 0.999, MAX_LEVEL = 1e6;

/** SAP order type of body repair jobs. The customer waits for these jobs, so there is time to order the parts. The plan keeps no stock for them. */
export const BODY_REPAIR = 'Z201';
export const isBodyRepair = (l: Lines, i: number) => String(l.order_type[i] ?? '').trim().toUpperCase() === BODY_REPAIR;

export interface Demand {
  /** Requests a month, the uncertainty (variance) of that number, and units a month. */
  rate: Float64Array; rate_var: Float64Array; units: Float64Array;
  /** Residual variance of the monthly units, and the usual quantities (5 for each part). */
  spread: Float64Array; sizes: Float64Array;
}

/** Weighted average of the last 12 values before `t`. `from` is the first month that counts. */
function recent(x: (k: number) => number, t: number, from: number): { sum: number; weight: number } {
  let sum = 0, weight = 0;
  for (let k = t - 1, w = 1; k >= from; k--, w *= DECAY) { sum += w * x(k); weight += w; }
  return { sum, weight };
}
/** The first month that counts for a part: a part that is new in the last 12 months is not averaged over the time before its first sale. */
function start(x: (k: number) => number, r: (k: number) => number, t: number): number {
  const lo = Math.max(0, t - YEAR);
  for (let k = 0; k < lo; k++) if (x(k) > 0) return lo;
  if (recent(r, t, lo).sum < NEW_MIN) return lo;
  for (let k = lo; k < t; k++) if (r(k) > 0) return k;
  return lo;
}

/** Requests (R) and net units (X) of each part in each month, and the quantity of each request, without the body repair jobs. */
function counts(l: Lines, M: Monthly, missing: number[]): { R: Float64Array; X: Float64Array; q: number[][] } {
  const N = M.parts.length, T = M.T, R = new Float64Array(N * T), X = new Float64Array(N * T), at = new Map(M.parts.map((p, i) => [p, i]));
  const q: number[][] = Array.from({ length: N }, () => []);
  for (let i = 0; i < l.n; i++) {
    const t = l.period[i] - M.periods[0], k = at.get(l.material[i]);
    if (t < 0 || t >= T || k === undefined || isBodyRepair(l, i)) continue;
    X[k * T + t] += l.qty[i];
    if (l.qty[i] > 0) { R[k * T + t]++; q[k].push(l.qty[i]); }
  }
  for (let i = 0; i < X.length; i++) if (X[i] < 0) X[i] = 0;
  // a month with no sales data: the average of the months before and after
  for (const p of missing) {
    const t = p - M.periods[0], near = [t - 1, t + 1].filter(j => j >= 0 && j < T && !missing.includes(M.periods[j]));
    if (t >= 0 && t < T && near.length) for (const A of [R, X]) for (let i = 0; i < N; i++) A[i * T + t] = near.reduce((a, j) => a + A[i * T + j], 0) / near.length;
  }
  return { R, X, q };
}

export function demand(l: Lines, M: Monthly, missing: number[] = []): Demand {
  const N = M.parts.length, T = M.T, { R, X, q } = counts(l, M, missing);
  const S = SIZE_Q.length, d: Demand = { rate: new Float64Array(N), rate_var: new Float64Array(N), units: new Float64Array(N), spread: new Float64Array(N), sizes: new Float64Array(N * S).fill(1) };
  const sg = residualSigma({ ...M, X }, { F: fitted(X, N, T, 'MA12'), W: T + 1, next: d.units, used: [] }, T >= 8 ? 3 : 1);
  for (let i = 0; i < N; i++) {
    const x = (k: number) => X[i * T + k], r = (k: number) => R[i * T + k], from = start(x, r, T);
    const a = recent(r, T, from), u = recent(x, T, from);
    d.rate[i] = a.sum / a.weight; d.rate_var[i] = a.sum / a.weight ** 2; d.units[i] = u.sum / u.weight;
    d.spread[i] = Number.isNaN(sg[i]) ? 0 : sg[i] ** 2;
    const s = q[i].sort((m, n) => m - n);
    if (s.length) SIZE_Q.forEach((p, k) => { d.sizes[i * S + k] = Math.ceil(s[Math.floor((s.length - 1) * p + 0.5)]); });
  }
  return d;
}

/** Expected units in each month, from the months before it (one more value than the months). For the chart of one part. */
export function unitForecast(l: Lines, M: Monthly, i: number, missing: number[] = []): number[] {
  const T = M.T, { R: r, X } = counts(l, { ...M, parts: [M.parts[i]] }, missing);
  return Array.from({ length: T + 1 }, (_, t) => {
    if (!t) return 0;
    const x = (k: number) => X[k], u = recent(x, t, start(x, k => r[k], t));
    return u.sum / u.weight;
  });
}

/** The share of single requests that `units` on the shelf can serve. */
export function canServe(d: Demand, i: number, units: number): number {
  const S = SIZE_Q.length;
  let n = 0;
  for (let k = 0; k < S; k++) if (units >= d.sizes[i * S + k]) n++;
  return n / S;
}

/** The levels that the MILP can select for one part: units, share of requests that are ready, and average units on the shelf. */
export interface Levels { S: number[]; ready: number[]; stock: number[] }
/**
 * `months` is the delivery time plus the wait until the next order. The levels go up in steps of `pack` until more units serve no more requests.
 * With `only`, the list has one level: this one.
 */
export function levels(d: Demand, i: number, months: number, o: { pack?: number; only?: number } = {}): Levels {
  const out: Levels = { S: [], ready: [], stock: [] }, n = SIZE_Q.length, z = d.sizes.subarray(i * n, i * n + n), rate = d.rate[i];
  if (!(rate > 0)) return { S: [o.only ?? 0], ready: [0], stock: [o.only ?? 0] };
  let m1 = 0, m2 = 0;
  for (const s of z) { m1 += s / n; m2 += s * s / n; }
  // units that customers ask for while an order is on its way: requests × quantity, or more spread when the past months show more
  const mean = rate * months * m1, v = Math.max(rate * months * m2 + d.rate_var[i] * (months * m1) ** 2, d.spread[i] * months);
  const D = nbParams(mean, v), big = z[n - 1], cdf: number[] = [], only = o.only === undefined ? -1 : Math.floor(o.only);
  const step = D.poi ? Math.log(mean) : Math.log1p(-D.p), pack = Math.max(o.pack || 1, 1);
  let logp = D.poi ? -mean : D.n * Math.log(D.p), c = 0, short = mean, top = only < 0 ? Infinity : only;
  for (let S = 0; S <= Math.min(top, MAX_LEVEL); S++) {
    // short = E(demand − S)⁺, from the value at S − 1
    if (S > 0) { short -= 1 - c; logp += step + (D.poi ? 0 : Math.log(S - 1 + D.n)) - Math.log(S); }
    c = Math.min(c + Math.exp(logp), 1); cdf.push(c);
    if (top === Infinity && c >= TAIL) top = Math.ceil((S + big) / pack) * pack;
    if (only < 0 ? S % pack : S !== only) continue;
    let ready = 0;
    for (const s of z) if (S >= s) ready += cdf[S - s] / n;
    out.S.push(S); out.ready.push(ready); out.stock.push(S ? Math.max(S - mean, 0) + Math.max(short, 0) : 0);
  }
  return out;
}

/** The levels of all parts as candidates for the MILP. `list` gives the levels of part i, or null for a part that gets no stock. */
export function requestCandidates(n: number, list: (i: number) => Levels | null, rate: (i: number) => number, unitCost: Float64Array, requestValue: number): Cand {
  const part: number[] = [], S: number[] = [], fill: number[] = [], OH: number[] = [], cost: number[] = [];
  for (let i = 0; i < n; i++) {
    const l = list(i) ?? { S: [0], ready: [0], stock: [0] };
    l.S.forEach((s, k) => { part.push(i); S.push(s); fill.push(l.ready[k]); OH.push(l.stock[k]); cost.push((s ? unitCost[i] * l.stock[k] : 0) - requestValue * rate(i) * l.ready[k]); });
  }
  const z = () => new Float64Array(part.length);
  return { n: part.length, part: Int32Array.from(part), S: Float64Array.from(S), OH: Float64Array.from(OH), fill: Float64Array.from(fill), cost: Float64Array.from(cost),
    pi: Float64Array.from(S, s => (s > 0 ? 1 : 0)), ES: z(), p_exceed: z(), P: z(), h: z(), s: z(), hold: z(), short: z(), order: z() };
}
