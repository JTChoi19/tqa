// Module 2 - demand-pattern groups (port of tqa/segmentation.py).
import type { Master, Monthly } from './pipeline';

export const ADI_CUT = 1.32, CV2_CUT = 0.49;
export const PATTERNS = ['Smooth', 'Erratic', 'Intermittent', 'Lumpy', 'Sparse'] as const;
export const DEFAULT_METHOD_MAP: Record<string, string> = { Smooth: 'SES', Erratic: 'SES', Intermittent: 'SBA', Lumpy: 'TSB', Sparse: 'TSB' };

export interface Seg {
  parts: string[];
  demand_months: Int32Array; total_units: Float64Array; mean_monthly: Float64Array; ADI: Float64Array; CV2: Float64Array;
  msld: Int32Array; msfd: Int32Array; pattern: string[]; new_part: boolean[]; movement: string[]; method: string[];
  description: (string | null)[]; group: (string | null)[]; unit_cost: Float64Array; unit_margin: Float64Array;
  revenue: Float64Array;
}

export function segment(M: Monthly, master: Master | null, o: { nonmoving_months?: number; new_part_months?: number } = {}): Seg {
  const nonmoving = o.nonmoving_months ?? 12, newMonths = o.new_part_months ?? 6, fastShare = 0.5;
  const N = M.parts.length, T = M.T, X = M.X;
  const s: Seg = {
    parts: M.parts, demand_months: new Int32Array(N), total_units: new Float64Array(N), mean_monthly: new Float64Array(N),
    ADI: new Float64Array(N), CV2: new Float64Array(N), msld: new Int32Array(N), msfd: new Int32Array(N),
    pattern: [], new_part: [], movement: [], method: [], description: [], group: [],
    unit_cost: new Float64Array(N).fill(NaN), unit_margin: new Float64Array(N).fill(NaN), revenue: new Float64Array(N).fill(NaN),
  };
  for (let i = 0; i < N; i++) {
    let nz = 0, tot = 0, first = -1, last = -1, snz = 0;
    for (let t = 0; t < T; t++) {
      const v = X[i * T + t];
      tot += v;
      if (v > 0) { nz++; snz += v; if (first < 0) first = t; last = t; }
    }
    s.demand_months[i] = nz; s.total_units[i] = tot; s.mean_monthly[i] = tot / T;
    s.ADI[i] = nz > 0 ? T / nz : Infinity;
    let cv2 = NaN;
    if (nz >= 2) {
      const mnz = snz / nz;
      let ss = 0;
      for (let t = 0; t < T; t++) { const v = X[i * T + t]; if (v > 0) ss += (v - mnz) ** 2; }
      cv2 = (Math.sqrt(ss / nz) / mnz) ** 2;
    }
    s.CV2[i] = cv2;
    s.msld[i] = last >= 0 ? T - 1 - last : T;
    s.msfd[i] = first >= 0 ? T - 1 - first : T;
    const a = s.ADI[i];
    let pat = a < ADI_CUT ? (cv2 < CV2_CUT ? 'Smooth' : 'Erratic') : (cv2 < CV2_CUT ? 'Intermittent' : 'Lumpy');
    if (nz < 2) pat = 'Sparse';
    s.pattern.push(pat);
    const isNew = s.msfd[i] < newMonths;
    s.new_part.push(isNew);
    const nm = s.msld[i] >= nonmoving && !isNew;
    s.movement.push(nm ? 'Non-moving' : nz / T >= fastShare ? 'Fast-moving' : 'Slow-moving');
    s.method.push(DEFAULT_METHOD_MAP[pat]);
    if (master) {
      s.description.push(master.description[i]); s.group.push(master.group[i]);
      s.unit_cost[i] = master.unit_cost[i]; s.unit_margin[i] = master.unit_margin[i]; s.revenue[i] = master.revenue[i];
    } else { s.description.push(null); s.group.push(null); }
  }
  return s;
}

/** Rows of a monthly matrix (same period columns). */
export function subsetMonthly(M: Monthly, rows: number[], lastCol = M.T): Monthly {
  const T = lastCol, X = new Float64Array(rows.length * T);
  rows.forEach((r, k) => X.set(M.X.subarray(r * M.T, r * M.T + T), k * T));
  return { parts: rows.map(r => M.parts[r]), periods: M.periods.slice(0, T), T, X };
}
export function subsetMaster(m: Master, rows: number[]): Master {
  const f = (a: Float64Array) => Float64Array.from(rows, r => a[r]);
  return {
    description: rows.map(r => m.description[r]), group: rows.map(r => m.group[r]), unit_cost: f(m.unit_cost),
    unit_price: f(m.unit_price), unit_margin: f(m.unit_margin), revenue: f(m.revenue),
  };
}

export function summary(s: Seg): { pattern: string; parts: number; units: number; revenue: number; share_parts: number }[] {
  const g = new Map<string, { parts: number; units: number; revenue: number }>();
  s.pattern.forEach((p, i) => {
    if (!g.has(p)) g.set(p, { parts: 0, units: 0, revenue: 0 });
    const r = g.get(p)!;
    r.parts++; r.units += s.total_units[i];
    if (!Number.isNaN(s.revenue[i])) r.revenue += s.revenue[i];
  });
  const tot = s.parts.length;
  return [...g.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).sort((a, b) => b[1].parts - a[1].parts)
    .map(([pattern, r]) => ({ pattern, ...r, share_parts: r.parts / tot }));
}
