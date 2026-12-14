// R6: parts for the coming PMS visits. Phase 4 of the dead stock and retention plan.
// 1. Parts per check-up: on the workshop lines with a PMS job ("10,000 KM CHECK-UP"), the units of each part per visit.
//    Steps with fewer than min_visits visits use all the steps of 10,000 km and more together.
// 2. Coming visits: vehicles that are not Late or Lost and are due in the next `horizon` months (Due soon counts as due
//    next month), times the share of vehicles that come back for the next PMS (from the step funnel).
// 3. Expected PMS units per month = coming visits x units per visit, divided by the months. Compared with the forecast.
// Wording follows ASD-STE100.
import type { Lines } from './pipeline';
import { pmsStep, visitPeriods, type RetResult } from './retention';
import { cmpStr, perStr } from './util';

const normVin = (v: unknown) => (v == null ? '' : String(v).toUpperCase().replace(/[^A-Z0-9]/g, ''));

export function pmsParts(l: Lines, ret: RetResult, forecast: Map<string, number>, desc: Map<string, string>, s: { horizon?: number; min_visits?: number } = {}) {
  const H = Math.max(1, Math.min(6, Math.trunc(s.horizon ?? 3))), minV = s.min_visits ?? 20;
  const vp = visitPeriods(l);
  // units per part for each step, and the number of visits for each step
  const visits = new Map<number, Set<string>>(), use = new Map<number, Map<string, number>>(), seen = new Map<number, Map<string, Set<string>>>();
  for (let i = 0; i < l.n; i++) {
    const st = pmsStep(l.job_desc[i]);
    if (!st || !(st === 1000 || st % 5000 === 0)) continue;
    const vin = normVin(l.vin[i]);
    if (vin.length < 11) continue;
    const key = `${vin}|${vp[i]}`;
    if (!visits.has(st)) { visits.set(st, new Set()); use.set(st, new Map()); seen.set(st, new Map()); }
    visits.get(st)!.add(key);
    const m = l.material[i];
    use.get(st)!.set(m, (use.get(st)!.get(m) ?? 0) + l.qty[i]);
    const sm = seen.get(st)!; if (!sm.has(m)) sm.set(m, new Set()); sm.get(m)!.add(key);
  }
  if (!visits.size) return { ok: false, why: 'The job descriptions have no PMS steps (for example "10,000 KM CHECK-UP").' };
  // pooled profile for steps of 10,000 km and more
  const pooledUse = new Map<string, number>(), pooledSeen = new Map<string, number>();
  let pooledVisits = 0;
  for (const [st, v] of visits) if (st >= 10000) {
    pooledVisits += v.size;
    for (const [m, q] of use.get(st)!) pooledUse.set(m, (pooledUse.get(m) ?? 0) + q);
    for (const [m, k] of seen.get(st)!) pooledSeen.set(m, (pooledSeen.get(m) ?? 0) + k.size);
  }
  const profile = (st: number): { per: Map<string, number>; share: Map<string, number>; basis: string } | null => {
    const v = visits.get(st);
    if (v && v.size >= minV) {
      const per = new Map([...use.get(st)!].map(([m, q]) => [m, q / v.size]));
      const share = new Map([...seen.get(st)!].map(([m, k]) => [m, k.size / v.size]));
      return { per, share, basis: `${v.size} visits at this step` };
    }
    if (st >= 10000 && pooledVisits >= minV) {
      return { per: new Map([...pooledUse].map(([m, q]) => [m, q / pooledVisits])), share: new Map([...pooledSeen].map(([m, k]) => [m, k / pooledVisits])),
        basis: `${pooledVisits} visits at 10,000 km and more` };
    }
    return null;
  };
  // share that comes back for the next PMS (step funnel)
  const did = ret.steps.reduce((a, x) => a + x.vehicles, 0), back = ret.steps.reduce((a, x) => a + x.came_back, 0);
  const p = did ? back / did : 0.5;
  const end = endPeriod(ret.data_end);
  const coming = new Map<number, number>(), months = new Map<number, number>();
  for (const r of ret.rows) {
    if (r.status === 'Late' || r.status === 'Lost') continue;
    const due = Math.max(r.due_p, end + 1);
    if (due > end + H) continue;
    coming.set(r.next_step, (coming.get(r.next_step) ?? 0) + 1);
    months.set(due, (months.get(due) ?? 0) + 1);
  }
  const expected = new Map<string, number>(), steps: { step: number; vehicles_due: number; expected_visits: number; basis: string }[] = [];
  for (const [st, n] of [...coming].sort((a, b) => a[0] - b[0])) {
    const pr = profile(st);
    steps.push({ step: st, vehicles_due: n, expected_visits: n * p, basis: pr ? pr.basis : 'Too few visits in the data. Not counted.' });
    if (!pr) continue;
    for (const [m, q] of pr.per) expected.set(m, (expected.get(m) ?? 0) + (n * p * q) / H);
  }
  // how often the part is used at the main steps, for the list
  const usedAt = (m: string) => {
    let best = 0, at = 0;
    for (const st of coming.keys()) { const pr = profile(st); const v = pr?.share.get(m) ?? 0; if (v > best) { best = v; at = st; } }
    return { best, at };
  };
  const rows = [...expected.entries()].filter(([, v]) => v >= 0.05).map(([m, v]) => {
    const f = forecast.get(m) ?? null, u = usedAt(m);
    return { material: m, description: desc.get(m) ?? '', pms_units_per_month: v, forecast_per_month: f,
      pms_share_of_forecast: f && f > 0 ? v / f : null, used_in_share_of_visits: u.best, main_step: u.at,
      };
  }).sort((a, b) => b.pms_units_per_month - a.pms_units_per_month || cmpStr(a.material, b.material));
  return {
    ok: true, horizon: H, return_share: p, data_end: ret.data_end,
    months: [...months.entries()].sort((a, b) => a[0] - b[0]).map(([m, n]) => ({ month: perStr(m), vehicles_due: n, expected_visits: n * p })),
    steps, vehicles_due: [...coming.values()].reduce((a, b) => a + b, 0),
    expected_visits: [...coming.values()].reduce((a, b) => a + b, 0) * p,
    above_forecast: rows.filter(r => r.forecast_per_month != null && r.pms_units_per_month > r.forecast_per_month * 1.1 + 0.5).length,
    rows,
  };
}
export type PmsResult = ReturnType<typeof pmsParts>;

function endPeriod(s: string): number {
  const m = /^(\d{4})-(\d{2})$/.exec(s);
  return m ? +m[1] * 12 + +m[2] - 1 : 0;
}

export const PMS_COLS: [string, string][] = [
  ['material', 'material'], ['description', 'description'], ['pms_units_per_month', 'pms_units_per_month'],
  ['forecast_per_month', 'forecast_per_month'], ['pms_share_of_forecast', 'pms_share_of_forecast'],
  ['used_in_share_of_visits', 'used_in_share_of_visits'], ['main_pms_step_km', 'main_step'],
];
