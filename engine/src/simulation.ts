// Inventory replay of the hidden months (port of tqa/simulation.py).
import { fitted } from './forecasting';
import type { Monthly } from './pipeline';
import { ppf } from './stats';

function quantile(mean: number, variance: number, q: number): number {
  mean = Math.max(mean, 0);
  variance = Math.max(variance, mean);
  if (!(mean > 0)) return 0;
  const r = ppf(q, mean, variance);
  return Number.isFinite(r) ? r : 0;
}

export function simulate(M: Monthly, unitCost: Float64Array, methodOf: string[], o: { holdout: number; alpha: number; beta: number; lead_time?: number; review?: number; service?: number }) {
  const n = M.parts.length, T = M.T, X = M.X, H = o.holdout, t0 = T - H;
  const L = o.lead_time ?? 1, Rv = o.review ?? 1, service = o.service ?? 0.95;
  const W = T + 1, F = new Float64Array(n * W), SIG = new Float64Array(n);
  for (const m of [...new Set(methodOf)]) {
    const idx: number[] = [];
    methodOf.forEach((x, i) => { if (x === m) idx.push(i); });
    const Xs = new Float64Array(idx.length * T);
    idx.forEach((q, k) => Xs.set(X.subarray(q * T, q * T + T), k * T));
    const Fm = fitted(Xs, idx.length, T, m, o.alpha, o.beta);
    idx.forEach((q, k) => {
      F.set(Fm.subarray(k * W, k * W + W), q * W);
      if (t0 > 3) {
        let s = 0;
        for (let t = 3; t < t0; t++) { const e = Xs[k * T + t] - Fm[k * W + t]; s += e * e; }
        SIG[q] = Math.sqrt(s / (t0 - 3));
      } else SIG[q] = 0;
    });
  }
  const P = L + Rv;
  const demand = new Float64Array(n), filled = new Float64Array(n), ohSum = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const pipe = new Float64Array(L + 1);
    let onHand = quantile(F[i * W + t0] * P, SIG[i] ** 2 * P, service);
    for (let t = t0; t < T; t++) {
      onHand += pipe[0];
      pipe.copyWithin(0, 1); pipe[L] = 0;
      const d = X[i * T + t], f = Math.min(onHand, d);
      onHand -= f; demand[i] += d; filled[i] += f; ohSum[i] += onHand;
      if ((t - t0) % Rv === 0) {
        const S = quantile(F[i * W + t + 1] * P, SIG[i] ** 2 * P, service);
        let ip = onHand;
        for (const v of pipe) ip += v;
        const q = Math.max(S - ip, 0);
        pipe[L > 0 ? L - 1 : 0] += q;
        if (L === 0) { onHand += pipe[0]; pipe[0] = 0; }
      }
    }
  }
  return { demand, filled, avgValue: Float64Array.from(ohSum, (s, i) => (s / H) * (Number.isNaN(unitCost[i]) ? 0 : unitCost[i])) };
}

/** One row per policy x group, plus "All". */
export function compare(M: Monthly, unitCost: Float64Array, pattern: string[], sets: Record<string, string[]>, o: { holdout: number; alpha: number; beta: number }) {
  const fill: Record<string, Record<string, number>> = {}, stock: Record<string, Record<string, number>> = {};
  for (const [label, ms] of Object.entries(sets)) {
    const r = simulate(M, unitCost, ms, o);
    const g = new Map<string, [number, number, number]>();
    const add = (k: string, i: number) => { const a = g.get(k) || [0, 0, 0]; a[0] += r.filled[i]; a[1] += r.demand[i]; a[2] += r.avgValue[i]; g.set(k, a); };
    pattern.forEach((p, i) => { add(p, i); add('All', i); });
    for (const [seg, [f, d, v]] of g) { (fill[seg] ||= {})[label] = f / Math.max(d, 1e-9); (stock[seg] ||= {})[label] = v; }
  }
  return { fill, stock };
}
