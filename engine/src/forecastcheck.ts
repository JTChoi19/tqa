// Forecast check: compare a saved forecast with the sales of the months that came after it (phase 3).
// The page saves a small snapshot (part, forecast per month, sigma) in the browser after each plan.
// At the next upload, the months after the snapshot are the test. The holdout snapshot gives the same
// check at once: it makes the forecast from the data without its last months. Wording follows ASD-STE100.
import type { Master, Monthly } from './pipeline';
import { segment, subsetMonthly } from './segmentation';
import { forecastByAssignment, forecastSelected, residualSigma, selectMethods, type Fc } from './forecasting';
import { cmpStr, parsePeriod, perStr } from './util';
import { GROUP_NAMES } from './recommend';

export interface Snapshot { end: string; saved_at: string; label: string; parts: [string, number, number][] }

export function snapshotOf(M: Monthly, fc: Fc, sigma: Float64Array, label: string): Snapshot {
  const parts: [string, number, number][] = [];
  for (let i = 0; i < M.parts.length; i++) {
    const mu = fc.next[i], sd = Number.isNaN(sigma[i]) ? Math.sqrt(Math.max(mu, 0)) : sigma[i];
    if (mu > 0.005 || sd > 0.005) parts.push([M.parts[i], Math.round(mu * 1000) / 1000, Math.round(sd * 1000) / 1000]);
  }
  return { end: perStr(M.periods[M.T - 1]), saved_at: new Date().toISOString().slice(0, 10), label, parts };
}

/** The forecast the planner makes from the data without its last `h` months. */
export function holdoutSnapshot(M: Monthly, master: Master, h: number, beta = 0.1): Snapshot | null {
  const T = M.T - h;
  if (h < 1 || T < 3) return null;
  const train = subsetMonthly(M, M.parts.map((_, i) => i), T);
  const S = segment(train, master, { nonmoving_months: Math.min(12, Math.max(2, T - 1)), new_part_months: Math.min(6, Math.max(1, Math.floor(T / 3))) });
  let fc: Fc;
  if (T >= 9) fc = forecastSelected(train, S.pattern, selectMethods(train, S.pattern, Math.min(6, Math.max(3, Math.floor(T / 4))), beta), beta);
  else fc = forecastByAssignment(train, S.method, 0.3, beta);
  const sigma = residualSigma(train, fc, T >= 8 ? 3 : 1);
  const snap = snapshotOf(train, fc, sigma, `Test: forecast made from the data up to ${perStr(train.periods[T - 1])}`);
  snap.saved_at = '';
  return snap;
}

export interface CheckRow {
  material: string; description: string; group: string; forecast: number; actual: number; diff: number; direction: string;
  value: number | null; z: number;
}

export function checkForecast(M: Monthly, snap: Snapshot, desc: (string | null)[], pattern: string[] | null, unitCost: Float64Array) {
  const end = parsePeriod(snap.end);
  const cols: number[] = [];
  M.periods.forEach((p, t) => { if (p > end) cols.push(t); });
  const base = { end: snap.end, label: snap.label, saved_at: snap.saved_at, months: cols.map(t => perStr(M.periods[t])) };
  if (!cols.length) return { ...base, ok: false, why: `The data has no month after ${snap.end}. Load newer sales data to check this forecast.` };
  const k = cols.length, T = M.T;
  const idx = new Map(M.parts.map((p, i) => [p, i]));
  const fcOf = new Map(snap.parts.map(r => [r[0], r]));
  const keys = new Set<string>(snap.parts.map(r => r[0]));
  for (let i = 0; i < M.parts.length; i++) { let s = 0; for (const t of cols) s += M.X[i * T + t]; if (s > 0) keys.add(M.parts[i]); }
  const rows: CheckRow[] = [];
  let sumAct = 0, sumFc = 0, sumAbs = 0, inBand = 0;
  const grp = new Map<string, { act: number; fc: number; abs: number; n: number }>();
  for (const m of keys) {
    const i = idx.get(m), r = fcOf.get(m);
    let act = 0;
    if (i !== undefined) for (const t of cols) act += M.X[i * T + t];
    act /= k;
    const mu = r ? r[1] : 0, sd = r ? r[2] : 0;
    const diff = act - mu, se = Math.max(sd / Math.sqrt(k), 0.25);
    const z = diff / se;
    sumAct += act * k; sumFc += mu * k; sumAbs += Math.abs(diff) * k;
    if (Math.abs(z) <= 2 || Math.abs(diff) * k < 2) inBand++;
    const g = i !== undefined && pattern ? pattern[i] : 'New';
    const e = grp.get(g) ?? { act: 0, fc: 0, abs: 0, n: 0 };
    e.act += act * k; e.fc += mu * k; e.abs += Math.abs(diff) * k; e.n++; grp.set(g, e);
    const uc = i !== undefined && !Number.isNaN(unitCost[i]) ? unitCost[i] : NaN;
    rows.push({
      material: m, description: i !== undefined ? String(desc[i] ?? '') : '', group: g === 'New' ? 'No sales before' : GROUP_NAMES[g] ?? g,
      forecast: mu, actual: act, diff, direction: diff > 0 ? 'Sells more than forecast' : 'Sells less than forecast',
      value: Number.isNaN(uc) ? null : Math.abs(diff) * k * uc, z,
    });
  }
  const drift = rows.filter(r => Math.abs(r.z) > 2 && Math.abs(r.diff) * k >= 2)
    .sort((a, b) => (b.value ?? 0) - (a.value ?? 0) || Math.abs(b.diff) - Math.abs(a.diff) || cmpStr(a.material, b.material));
  const groups = [...grp.entries()].map(([g, e]) => ({
    group: g === 'New' ? 'No sales before' : GROUP_NAMES[g] ?? g, parts: e.n, forecast: e.fc, actual: e.act,
    error: e.act > 0 ? e.abs / e.act : null, bias: e.act > 0 ? (e.fc - e.act) / e.act : null,
  })).sort((a, b) => b.actual - a.actual);
  return {
    ...base, ok: true, parts: rows.length, forecast_units: sumFc, actual_units: sumAct,
    error: sumAct > 0 ? sumAbs / sumAct : null, bias: sumAct > 0 ? (sumFc - sumAct) / sumAct : null,
    in_band: rows.length ? inBand / rows.length : null, drift_count: drift.length,
    more: drift.filter(r => r.diff > 0).length, less: drift.filter(r => r.diff < 0).length, groups, drift,
  };
}

export const CHECK_COLS: [string, keyof CheckRow][] = [
  ['material', 'material'], ['description', 'description'], ['group', 'group'], ['forecast_per_month', 'forecast'],
  ['actual_per_month', 'actual'], ['difference_per_month', 'diff'], ['direction', 'direction'], ['value_of_difference', 'value'],
];
