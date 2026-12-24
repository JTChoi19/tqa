// Part classes: ABC-XYZ, for the evidence on the Method page.
// ABC: share of sales in the last 12 months (A = the parts that make the first 80%, B = the next 15%, C = the rest).
// XYZ: how much the monthly units change (coefficient of variation over the same months: X <= 0.5, Y <= 1, Z > 1).
// Wording follows ASD-STE100.
import type { Lines, Monthly } from './pipeline';
import type { Amounts } from './amounts';
import { cmpStr, perStr } from './util';

export interface MixSettings { a_share: number; b_share: number; x_cv: number; y_cv: number; window: number }
export const MIX_DEFAULTS: MixSettings = { a_share: 0.8, b_share: 0.95, x_cv: 0.5, y_cv: 1, window: 12 };

export function salesMix(l: Lines, am: Amounts, M: Monthly, s: Partial<MixSettings> = {}) {
  const o: MixSettings = { ...MIX_DEFAULTS, ...Object.fromEntries(Object.entries(s).filter(([, v]) => typeof v === 'number' && Number.isFinite(v))) };
  const T = M.T, w = Math.max(1, Math.min(Math.trunc(o.window), T)), from = M.periods[T - w];
  const idx = new Map(M.parts.map((p, i) => [p, i])), N = M.parts.length;
  const sales = new Float64Array(N), units = new Float64Array(N);
  let hasPrice = false;
  for (let i = 0; i < l.n; i++) {
    if (l.period[i] < from) continue;
    const j = idx.get(l.material[i])!;
    units[j] += l.qty[i];
    if (am.revenue[i] !== 0) { hasPrice = true; sales[j] += am.revenue[i]; }
  }
  // value used for ABC: sales amount, else units
  const val = hasPrice ? sales : units;
  const act: number[] = [];
  for (let j = 0; j < N; j++) if (units[j] > 0 || sales[j] > 0) act.push(j);
  act.sort((a, b) => val[b] - val[a] || cmpStr(M.parts[a], M.parts[b]));
  const total = act.reduce((a, j) => a + Math.max(val[j], 0), 0), share = (v: number) => v / Math.max(total, 1e-9);
  const matrix = ['A', 'B', 'C'].flatMap(a => ['X', 'Y', 'Z'].map(x => ({ cls: a + x, parts: 0, sales: 0, units: 0 })));
  const cell = new Map(matrix.map(m => [m.cls, m]));
  let cum = 0, parts80 = act.length;
  act.forEach((j, k) => {
    const abc = val[j] <= 0 ? 'C' : share(cum) < o.a_share ? 'A' : share(cum) < o.b_share ? 'B' : 'C';
    cum += Math.max(val[j], 0);
    if (parts80 === act.length && share(cum) >= 0.8 - 1e-9) parts80 = k + 1;
    let sx = 0, sxx = 0;
    for (let t = T - w; t < T; t++) { const x = M.X[j * T + t]; sx += x; sxx += x * x; }
    const mean = sx / w, cv = mean > 0 ? Math.sqrt(Math.max(sxx / w - mean * mean, 0)) / mean : null;
    const c = cell.get(abc + (cv == null ? 'Z' : cv <= o.x_cv ? 'X' : cv <= o.y_cv ? 'Y' : 'Z'))!;
    c.parts++; c.sales += sales[j]; c.units += units[j];
  });
  return {
    settings: o, from: perStr(from), to: perStr(M.periods[T - 1]), has_price: hasPrice, parts: act.length,
    total_sales: act.reduce((a, j) => a + sales[j], 0), parts_for_80: parts80, share_for_80: act.length ? parts80 / act.length : null, matrix,
  };
}
