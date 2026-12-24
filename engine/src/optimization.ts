// Module 4 - candidate stock levels and the MILP (port of tqa/optimization.py), solved with highs-js.
import { loss, nbParams, pmf0, ppf, sf } from './stats';
import { roundHalfEven } from './util';

export interface Params {
  review_period: number; lead_time: number; capital_rate: number; storage_rate: number; omega0: number; omega1: number;
  omega_max: number; tau: number; eta: number; emergency_premium: number; rho: number; clv: number; order_cost: number;
  tmp_kappa: number | null; disposal: boolean; salvage_rate: number; excess_horizon_years: number;
  disposal_budget: number | null; budget: number | null; budget_basis: 'OH' | 'S'; volume: number | null;
  slow_budget: number | null; max_lines: number | null; max_orders: number | null; service_target: number;
  critical_floor: number; gamma: number; slack_penalty: number; max_candidates: number; tail_quantile: number;
  time_limit: number; mip_gap: number;
}
export const DEFAULT_PARAMS: Params = {
  review_period: 1, lead_time: 1, capital_rate: 0.12, storage_rate: 0.05, omega0: 0.02, omega1: 0.01, omega_max: 0.5,
  tau: 6, eta: 0.5, emergency_premium: 0.2, rho: 0, clv: 0, order_cost: 50, tmp_kappa: null, disposal: true,
  salvage_rate: 0.05, excess_horizon_years: 3, disposal_budget: null, budget: null, budget_basis: 'OH', volume: null,
  slow_budget: null, max_lines: null, max_orders: null, service_target: 0.95, critical_floor: 0.98, gamma: 0,
  slack_penalty: 1e7, max_candidates: 25, tail_quantile: 0.999, time_limit: 60, mip_gap: 0.005,
};
const OPTIONAL = ['budget', 'volume', 'slow_budget', 'max_lines', 'max_orders', 'tmp_kappa', 'disposal_budget'];
/** Settings from the page -> Params (0 or empty switches an optional limit off, as in webapp._params). */
export function makeParams(s: Record<string, unknown>): Params {
  const p: any = { ...DEFAULT_PARAMS };
  for (const k of Object.keys(DEFAULT_PARAMS)) if (k in s) p[k] = s[k];
  for (const k of OPTIONAL) if (!p[k]) p[k] = null;
  if (p.max_lines) p.max_lines = Math.trunc(p.max_lines);
  return p as Params;
}

/** MILP inputs, one entry per part in scope. Optional columns exist only when the stock file has them. */
export interface Inp {
  parts: string[]; mu: Float64Array; sigma: Float64Array; unit_cost: Float64Array; unit_margin: Float64Array;
  months_since_last: Float64Array; slow: boolean[]; avg_monthly: Float64Array; phi: Float64Array;
  on_hand?: Float64Array; on_order?: Float64Array; lead_time?: Float64Array; volume?: Float64Array;
  critical?: boolean[]; pack_size?: Float64Array; salvage_value?: Float64Array;
}

export interface Cand {
  n: number; part: Int32Array; S: Float64Array; OH: Float64Array; ES: Float64Array; fill: Float64Array; pi: Float64Array;
  p_exceed: Float64Array; P: Float64Array; h: Float64Array; s: Float64Array; hold: Float64Array; short: Float64Array;
  order: Float64Array; cost: Float64Array;
}

export function buildCandidates(inp: Inp, p: Params): Cand {
  const R = p.review_period, N = inp.parts.length;
  const part: number[] = [], Sv: number[] = [];
  const muA = new Float64Array(N), varA = new Float64Array(N), PA = new Float64Array(N), LA = new Float64Array(N);
  for (let i = 0; i < N; i++) {
    const mu = Number.isNaN(inp.mu[i]) ? 0 : Math.max(inp.mu[i], 0);
    const sg = Number.isNaN(inp.sigma[i]) ? 0 : Math.max(inp.sigma[i], 0);
    const L = inp.lead_time && !Number.isNaN(inp.lead_time[i]) ? inp.lead_time[i] : p.lead_time;
    const P = L + R, v1 = Math.max(sg * sg, mu);
    muA[i] = mu; varA[i] = v1; PA[i] = P; LA[i] = L;
    let kmax = ppf(p.tail_quantile, mu * P, v1 * P);
    if (Number.isNaN(kmax)) kmax = 0;
    kmax = Math.trunc(Math.min(Math.max(kmax, 0), 1e8));
    kmax = mu > 0 ? Math.max(kmax, 1) : 0;
    const nc = Math.min(kmax + 1, p.max_candidates), denom = Math.max(nc - 1, 1);
    const pack = inp.pack_size ? (Number.isNaN(inp.pack_size[i]) ? 1 : Math.max(inp.pack_size[i], 1)) : 0;
    const seen = new Set<number>();
    for (let k = 0; k < nc; k++) {
      let S = kmax + 1 > p.max_candidates ? roundHalfEven(k * kmax / denom) : k;
      if (pack) S = Math.ceil(S / pack) * pack;
      if (seen.has(S)) continue;
      seen.add(S); part.push(i); Sv.push(S);
    }
  }
  const n = part.length;
  const c: Cand = {
    n, part: Int32Array.from(part), S: Float64Array.from(Sv), OH: new Float64Array(n), ES: new Float64Array(n),
    fill: new Float64Array(n), pi: new Float64Array(n), p_exceed: new Float64Array(n), P: new Float64Array(n),
    h: new Float64Array(n), s: new Float64Array(n), hold: new Float64Array(n), short: new Float64Array(n),
    order: new Float64Array(n), cost: new Float64Array(n),
  };
  for (let j = 0; j < n; j++) {
    const i = part[j], S = Sv[j], m = muA[i], P = PA[i], L = LA[i], v = varA[i];
    const lossP = loss(S, m * P, v * P), lossL = loss(S, m * L, v * L), muR = m * R;
    let ES = Math.max(lossP - lossL, 0);
    if (S === 0) ES = muR;
    let beta = muR > 0 ? 1 - ES / muR : 1;
    beta = Math.min(Math.max(beta, 0), 1);
    c.OH[j] = S > 0 ? (S - m * P) + lossP + muR / 2 : 0;
    c.ES[j] = ES; c.fill[j] = beta;
    c.pi[j] = S > 0 && muR > 0 ? 1 - pmf0(muR, v * R) : 0;
    c.p_exceed[j] = sf(S, m * P, nbParams(m * P, v * P));
    c.P[j] = P;
  }
  recost(c, inp, p);
  return c;
}

export function recost(c: Cand, inp: Inp, p: Params) {
  const cyc = 12 / p.review_period;
  for (let j = 0; j < c.n; j++) {
    const i = c.part[j], uc = inp.unit_cost[i];
    const um = Number.isNaN(inp.unit_margin[i]) ? 0 : Math.max(inp.unit_margin[i], 0);
    const l = Number.isNaN(inp.months_since_last[i]) ? 0 : inp.months_since_last[i];
    const omega = Math.min(p.omega0 + p.omega1 * Math.max(0, l - p.tau), p.omega_max);
    const h = (p.capital_rate + p.storage_rate + omega) * uc;
    const phi = Number.isNaN(inp.phi[i]) ? 0 : inp.phi[i];
    const sc = p.eta * p.emergency_premium * uc + (1 - p.eta) * (um + p.rho * phi * p.clv);
    c.h[j] = h; c.s[j] = sc;
    c.hold[j] = h * c.OH[j]; c.short[j] = cyc * sc * c.ES[j]; c.order[j] = cyc * p.order_cost * c.pi[j];
    c.cost[j] = c.hold[j] + c.short[j] + c.order[j];
  }
}

export function sliceCand(c: Cand, keep: (j: number) => boolean): Cand {
  const idx: number[] = [];
  for (let j = 0; j < c.n; j++) if (keep(j)) idx.push(j);
  const out: any = { n: idx.length };
  for (const k of Object.keys(c) as (keyof Cand)[]) {
    if (k === 'n') continue;
    const a = c[k] as Float64Array | Int32Array;
    out[k] = a instanceof Int32Array ? Int32Array.from(idx, j => a[j]) : Float64Array.from(idx, j => a[j]);
  }
  return out as Cand;
}

/** Edit M7: drop levels above kappa x average monthly demand x P (S = 0 is always kept). */
export function applyCap(c: Cand, inp: Inp, p: Params): Cand {
  if (!p.tmp_kappa) return c;
  const k = p.tmp_kappa;
  return sliceCand(c, j => {
    const a = inp.avg_monthly[c.part[j]];
    const cap = Math.ceil(k * (Number.isNaN(a) ? 0 : a) * c.P[j]);
    return c.S[j] <= cap || c.S[j] === 0;
  });
}

export interface PlanRow { cand: number; excess_kept: number; dispose_qty: number; writedown: number; excess_hold_cost: number }
export interface SolveResult {
  ok: boolean; message: string; status: number; plan?: PlanRow[]; gap?: number; slack?: number; objective?: number;
  lp_bound?: number; fractional_parts_in_lp?: number;
}

const STATUS_TEXT: Record<number, string> = {
  7: 'Optimization terminated successfully. (HiGHS Status 7: Optimal)',
  8: 'The problem is infeasible. (HiGHS Status 8: Infeasible)',
  9: 'The problem is unbounded or infeasible. (HiGHS Status 9)',
  10: 'The problem is unbounded. (HiGHS Status 10: Unbounded)',
  13: 'Time limit reached. (HiGHS Status 13: Time limit reached)',
  14: 'Iteration limit reached. (HiGHS Status 14: Iteration limit reached)',
};

type Row = { idx: number[]; val: number[]; lo: number; hi: number };

export function solve(highs: any, inp: Inp, p: Params, cand: Cand): SolveResult {
  const N = inp.parts.length, nx = cand.n, INF = Infinity;
  const onHand = inp.on_hand;
  const ohParts: number[] = [];
  if (p.disposal && onHand) for (let i = 0; i < N; i++) if ((Number.isNaN(onHand[i]) ? 0 : onHand[i]) > 0) ohParts.push(i);
  const nd = ohParts.length, nv = nx + 2 * nd + 1, slackCol = nv - 1;
  const hPart = new Float64Array(N), seenPart = new Uint8Array(N);
  for (let j = 0; j < nx; j++) if (!seenPart[cand.part[j]]) { seenPart[cand.part[j]] = 1; hPart[cand.part[j]] = cand.h[j]; }
  const eCost = ohParts.map(i => hPart[i] * p.excess_horizon_years);
  const yCost = ohParts.map(i => {
    const uc = inp.unit_cost[i];
    let sv = inp.salvage_value ? inp.salvage_value[i] : NaN;
    if (Number.isNaN(sv)) sv = p.salvage_rate * uc;
    return Math.max(uc - sv, 0);
  });
  const cost = new Float64Array(nv);
  cost.set(cand.cost, 0);
  eCost.forEach((v, k) => (cost[nx + k] = v));
  yCost.forEach((v, k) => (cost[nx + nd + k] = v));
  cost[slackCol] = p.slack_penalty;

  const rows: Row[] = [];
  const byPart: number[][] = Array.from({ length: N }, () => []);
  for (let j = 0; j < nx; j++) byPart[cand.part[j]].push(j);
  for (let i = 0; i < N; i++) rows.push({ idx: byPart[i], val: byPart[i].map(() => 1), lo: 1, hi: 1 });
  const xRow = (vals: (j: number) => number, lo: number, hi: number, slack = 0) => {
    const idx: number[] = [], val: number[] = [];
    for (let j = 0; j < nx; j++) { const v = vals(j); if (v !== 0 && !Number.isNaN(v)) { idx.push(j); val.push(v); } }
    if (slack) { idx.push(slackCol); val.push(slack); }
    rows.push({ idx, val, lo, hi });
  };
  const uc = (j: number) => inp.unit_cost[cand.part[j]];
  const basis = (j: number) => (p.budget_basis === 'OH' ? cand.OH[j] : cand.S[j]);
  if (p.budget != null) xRow(j => uc(j) * basis(j), -INF, p.budget);
  if (nd) {
    ohParts.forEach((i, k) => {
      const idx = byPart[i].filter(j => cand.S[j] !== 0);
      rows.push({ idx: [...idx, nx + k, nx + nd + k], val: [...idx.map(j => cand.S[j]), 1, 1], lo: onHand![i], hi: INF });
    });
    if (p.disposal_budget != null)
      rows.push({ idx: yCost.map((_, k) => nx + nd + k), val: yCost.slice(), lo: -INF, hi: p.disposal_budget });
  }
  if (p.volume != null && inp.volume) xRow(j => { const v = inp.volume![cand.part[j]]; return (Number.isNaN(v) ? 0 : v) * cand.S[j]; }, -INF, p.volume);
  if (p.slow_budget != null) xRow(j => (inp.slow[cand.part[j]] ? 1 : 0) * uc(j) * basis(j), -INF, p.slow_budget);
  if (p.max_lines != null) xRow(j => (cand.S[j] > 0 ? 1 : 0), -INF, p.max_lines);
  if (p.max_orders != null) xRow(j => cand.pi[j], -INF, p.max_orders);
  const wPart = Float64Array.from({ length: N }, (_, i) => Math.max(inp.mu[i], 0) * p.review_period * (1 + p.gamma * (Number.isNaN(inp.phi[i]) ? 0 : inp.phi[i])));
  let wSum = 0;
  for (let i = 0; i < N; i++) if (!Number.isNaN(wPart[i])) wSum += wPart[i];
  if (p.service_target && wSum > 0) xRow(j => wPart[cand.part[j]] * cand.fill[j], p.service_target * wSum, INF, 1);
  if (inp.critical && inp.critical.some(Boolean)) {
    for (let i = 0; i < N; i++) {
      if (!inp.critical[i] || !byPart[i].length) continue;
      const idx = byPart[i].filter(j => cand.fill[j] !== 0);
      rows.push({ idx: [...idx, slackCol], val: [...idx.map(j => cand.fill[j]), 1], lo: p.critical_floor, hi: INF });
    }
  }
  const colLower = new Float64Array(nv), colUpper = new Float64Array(nv).fill(INF);
  for (let j = 0; j < nx; j++) colUpper[j] = 1;
  ohParts.forEach((i, k) => (colUpper[nx + nd + k] = onHand![i]));
  // CSR matrix
  const starts = new Int32Array(rows.length + 1);
  let nnz = 0;
  rows.forEach((r, k) => { nnz += r.idx.length; starts[k + 1] = nnz; });
  const indices = new Int32Array(nnz), values = new Float64Array(nnz);
  let o = 0;
  for (const r of rows) for (let q = 0; q < r.idx.length; q++) { indices[o] = r.idx[q]; values[o] = r.val[q]; o++; }
  const base = {
    numCols: nv, numRows: rows.length, colCost: cost,
    rowLower: Float64Array.from(rows, r => r.lo), rowUpper: Float64Array.from(rows, r => r.hi),
    matrix: { format: 'csr', numRows: rows.length, numCols: nv, starts, indices, values },
  };
  const opts = { output_flag: false, time_limit: p.time_limit, mip_rel_gap: p.mip_gap };
  const run = (lower: Float64Array, upper: Float64Array, integer: boolean) => {
    const integrality = new Int32Array(nv);
    if (integer) integrality.fill(1, 0, nx);
    const model = highs.createModel({ ...base, colLower: lower, colUpper: upper, integrality });
    try {
      // The LP has one row per part plus a few coupling rows; HiGHS presolve only slows it down.
      model.options.set(integer ? opts : { ...opts, presolve: 'off' });
      const t0 = performance.now();
      model.run();
      if ((globalThis as any).TQA_DEBUG) console.log(integer ? 'mip' : 'lp', Math.round(performance.now() - t0), 'ms');
      const status: number = model.getModelStatus();
      let x: Float64Array | null = null, fun = NaN;
      let feasible = status === 7;
      if (!feasible && (status === 13 || status === 14 || status === 11)) {
        try { feasible = Number(model.info.get('primal_solution_status')) === 2; } catch { feasible = false; }
      }
      if (feasible) { x = model.getSolution().colValue; fun = model.getObjectiveValue(); }
      return { status, x, fun };
    } finally { model.dispose(); }
  };
  const msg = (s: number) => STATUS_TEXT[s] || `The solver stopped. (HiGHS Status ${s})`;
  // Step 1: LP relaxation (lower bound; at most a few parts are fractional)
  const lp = run(colLower, colUpper, false);
  if (!lp.x) return { ok: false, status: lp.status, message: msg(lp.status) };
  const frac = new Set<number>();
  for (let j = 0; j < nx; j++) if (lp.x[j] > 1e-6 && lp.x[j] < 1 - 1e-6) frac.add(cand.part[j]);
  // Step 2: fix the parts the LP already assigns integrally, solve the rest as a MILP
  const lb = colLower.slice(), ub = colUpper.slice();
  if (nx > 5000 && frac.size < N) {
    for (let j = 0; j < nx; j++) if (!frac.has(cand.part[j])) { const v = roundHalfEven(lp.x[j]); lb[j] = v; ub[j] = v; }
  }
  const mip = run(lb, ub, true);
  const out: SolveResult = { ok: false, status: mip.status, message: msg(mip.status), lp_bound: lp.fun, fractional_parts_in_lp: frac.size };
  if (!mip.x) return out;
  const x = mip.x;
  const plan: PlanRow[] = [];
  const ohPos = new Map(ohParts.map((i, k) => [i, k]));
  for (let j = 0; j < nx; j++) {
    if (!(x[j] > 0.5)) continue;
    const k = ohPos.get(cand.part[j]);
    const row: PlanRow = { cand: j, excess_kept: 0, dispose_qty: 0, writedown: 0, excess_hold_cost: 0 };
    if (k !== undefined) {
      row.excess_kept = x[nx + k]; row.dispose_qty = x[nx + nd + k];
      row.writedown = x[nx + nd + k] * yCost[k]; row.excess_hold_cost = x[nx + k] * eCost[k];
    }
    plan.push(row);
  }
  return {
    ...out, ok: true, plan, gap: (mip.fun - lp.fun) / Math.max(Math.abs(lp.fun), 1e-9), slack: x[slackCol], objective: mip.fun,
  };
}

/** Share of one day of demand that the stock on the shelf can supply, with no delivery on that day. */
export function fillOneDay(onHand: number, mu: number, sigma: number): number {
  const m = Number.isNaN(mu) ? 0 : Math.max(mu, 0), sg = Number.isNaN(sigma) ? 0 : Math.max(sigma, 0);
  if (!(m > 0)) return 1;
  if (!(onHand > 0)) return 0;
  const d = 12 / 365.25;
  return Math.min(Math.max(1 - loss(onHand, m * d, Math.max(sg * sg, m) * d) / (m * d), 0), 1);
}

/** Same cost model at a given level per part: the candidate nearest the level (the smaller one on ties). */
export function evaluateLevels(c: Cand, nParts: number, level: (i: number) => number): Int32Array {
  const best = new Int32Array(nParts).fill(-1), bd = new Float64Array(nParts).fill(Infinity);
  for (let j = 0; j < c.n; j++) {
    const i = c.part[j];
    let t = level(i);
    if (Number.isNaN(t)) t = 0;
    const d = Math.abs(c.S[j] - t);
    if (d < bd[i] || (d === bd[i] && c.S[j] < c.S[best[i]])) { bd[i] = d; best[i] = j; }
  }
  return best;
}
