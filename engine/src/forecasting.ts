// Module 3 - forecasting and backtests (port of tqa/forecasting.py). Matrices are row-major Float64Array.
import { DEFAULT_METHOD_MAP } from './segmentation';
import type { Monthly } from './pipeline';
import { quantileSorted } from './util';

export const METHODS = ['SES', 'CRO', 'SBA', 'TSB', 'MA12', 'NAIVE'];

/** (n, T+1): column t = forecast for month t from data before t; the last column is next month. */
export function fitted(X: Float64Array, n: number, T: number, method: string, alpha = 0.2, beta = 0.1): Float64Array {
  const W = T + 1, F = new Float64Array(n * W);
  for (let i = 0; i < n; i++) {
    const o = i * T, f = i * W;
    if (method === 'SES') {
      if (T === 0) continue;
      let level = X[o];
      F[f + 1] = level;
      for (let t = 1; t < T; t++) { level = alpha * X[o + t] + (1 - alpha) * level; F[f + t + 1] = level; }
    } else if (method === 'CRO' || method === 'SBA' || method === 'TSB') {
      const tsb = method === 'TSB', b = beta ?? alpha;
      let z = NaN, p = NaN, q = 1, seen = false;
      for (let t = 0; t < T; t++) {
        const y = X[o + t], d = y > 0;
        if (d && !seen) { z = y; p = tsb ? 1 / (t + 1) : t + 1; }
        else if (d && seen) z = alpha * y + (1 - alpha) * z;
        if (tsb) { if (seen) p = b * (d ? 1 : 0) + (1 - b) * p; }
        else if (d && seen) p = alpha * q + (1 - alpha) * p;
        q = d ? 1 : q + 1;
        seen = seen || d;
        let v = tsb ? z * p : z / p;
        if (method === 'SBA') v *= 1 - alpha / 2;
        F[f + t + 1] = seen ? v : 0;
      }
    } else if (method === 'MA12') {
      const c = new Float64Array(T + 1);
      for (let t = 0; t < T; t++) c[t + 1] = c[t] + X[o + t];
      for (let t = 1; t <= T; t++) { const lo = Math.max(0, t - 12); F[f + t] = (c[t] - c[lo]) / (t - lo); }
    } else if (method === 'NAIVE') {
      for (let t = 0; t < T; t++) F[f + t + 1] = X[o + t];
    } else throw new Error(method);
  }
  return F;
}

/** Mean absolute one-step error over the last `holdout` months (origins T-holdout .. T-1). */
export function maeOf(X: Float64Array, F: Float64Array, n: number, T: number, holdout: number): number {
  let s = 0;
  for (let t = T - holdout; t < T; t++) for (let i = 0; i < n; i++) s += Math.abs(F[i * (T + 1) + t] - X[i * T + t]);
  return s / (n * holdout);
}

export interface SelRow { segment: string; method: string; alpha: number; score: number; default_method: string; default_score: number; parts: number; source: string }

export function selectMethods(M: Monthly, pattern: string[], holdout: number, beta = 0.1, minParts = 20): SelRow[] {
  const methods = ['SES', 'CRO', 'SBA', 'TSB'], alphas = [0.05, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6];
  const T = M.T, rows: SelRow[] = [];
  for (const [sname, dm] of Object.entries(DEFAULT_METHOD_MAP)) {
    const idx: number[] = [];
    pattern.forEach((p, i) => { if (p === sname) idx.push(i); });
    if (idx.length < minParts || T - holdout < 4) {
      rows.push({ segment: sname, method: dm, alpha: 0.2, score: NaN, default_method: dm, default_score: NaN, parts: idx.length, source: 'thesis default (too few parts)' });
      continue;
    }
    if (T - holdout < 3) throw new Error('Not enough history for this holdout/horizon');
    const X = new Float64Array(idx.length * T);
    idx.forEach((r, k) => X.set(M.X.subarray(r * T, r * T + T), k * T));
    let best: [string, number] | null = null, bestV = Infinity;
    const scores = new Map<string, number>();
    for (const m of methods) for (const a of alphas) {
      const v = maeOf(X, fitted(X, idx.length, T, m, a, beta), idx.length, T, holdout);
      scores.set(`${m}|${a}`, v);
      if (best === null || v < bestV) { best = [m, a]; bestV = v; }
    }
    rows.push({ segment: sname, method: best![0], alpha: best![1], score: bestV, default_method: dm,
      default_score: scores.get(`${dm}|0.2`) ?? NaN, parts: idx.length, source: 'backtest' });
  }
  return rows;
}

export interface Fc { F: Float64Array; W: number; next: Float64Array; used: string[] }
function nextCol(F: Float64Array, n: number, W: number) { return Float64Array.from({ length: n }, (_, i) => F[i * W + W - 1]); }

export function forecastSelected(M: Monthly, pattern: string[], sel: SelRow[], beta = 0.1): Fc {
  const n = M.parts.length, T = M.T, W = T + 1, F = new Float64Array(n * W), used: string[] = new Array(n).fill(null);
  for (const r of sel) {
    const idx: number[] = [];
    pattern.forEach((p, i) => { if (p === r.segment) idx.push(i); });
    if (!idx.length) continue;
    const X = new Float64Array(idx.length * T);
    idx.forEach((q, k) => X.set(M.X.subarray(q * T, q * T + T), k * T));
    const Fm = fitted(X, idx.length, T, r.method, r.alpha, beta);
    idx.forEach((q, k) => { F.set(Fm.subarray(k * W, k * W + W), q * W); used[q] = r.method; });
  }
  return { F, W, next: nextCol(F, n, W), used };
}

export function forecastByAssignment(M: Monthly, methods: string[], alpha: number, beta: number): Fc {
  const n = M.parts.length, T = M.T, W = T + 1, F = new Float64Array(n * W);
  for (const m of [...new Set(methods)]) {
    const idx: number[] = [];
    methods.forEach((x, i) => { if (x === m) idx.push(i); });
    const X = new Float64Array(idx.length * T);
    idx.forEach((q, k) => X.set(M.X.subarray(q * T, q * T + T), k * T));
    const Fm = fitted(X, idx.length, T, m, alpha, beta);
    idx.forEach((q, k) => F.set(Fm.subarray(k * W, k * W + W), q * W));
  }
  return { F, W, next: nextCol(F, n, W), used: methods.slice() };
}

/** Per-part RMS of one-step errors after `burnIn`, each part's errors clipped at its 90th percentile of |error|. */
export function residualSigma(M: Monthly, fc: Fc, burnIn = 3, clipQ: number | null = 0.9): Float64Array {
  const n = M.parts.length, T = M.T, out = new Float64Array(n);
  const k = T - burnIn;
  for (let i = 0; i < n; i++) {
    if (k <= 0) { out[i] = NaN; continue; }
    const e: number[] = [];
    for (let t = burnIn; t < T; t++) e.push(M.X[i * T + t] - fc.F[i * fc.W + t]);
    let cap = Infinity;
    if (clipQ !== null && k >= 5) cap = quantileSorted(e.map(Math.abs).sort((a, b) => a - b), clipQ);
    let s = 0;
    for (const v of e) { const c = Math.min(Math.max(v, -cap), cap); s += c * c; }
    out[i] = Math.sqrt(s / k);
  }
  return out;
}

/** Rolling-origin MAE per pattern x method (How it works). */
export function backtestMae(M: Monthly, pattern: string[], holdout: number, alpha = 0.2, beta = 0.1) {
  const n = M.parts.length, T = M.T;
  if (T - holdout < 3) throw new Error('Not enough history for this holdout/horizon');
  const out: Record<string, Record<string, number>> = {};
  for (const m of METHODS) {
    const F = fitted(M.X, n, T, m, alpha, beta);
    const s = new Map<string, [number, number]>();
    for (let i = 0; i < n; i++) {
      let e = 0;
      for (let t = T - holdout; t < T; t++) e += Math.abs(F[i * (T + 1) + t] - M.X[i * T + t]);
      const r = s.get(pattern[i]) || [0, 0];
      r[0] += e; r[1] += holdout; s.set(pattern[i], r);
    }
    for (const [p, [e, c]] of s) (out[p] ||= {})[m] = e / c;
  }
  return out;
}
