// Customer retention from the workshop lines of the parts sales data (phase 2 of the dead stock and retention plan).
// A vehicle is a VIN. A visit is one vehicle in one month. The PMS step comes from the job description
// ("10,000 KM CHECK-UP"), the distance from the KM reading. Wording follows ASD-STE100.
// Privacy: the result has no customer names. The list shows the plate and the model only.
import type { Lines } from './pipeline';
import { INSTITUTION_RE } from './fleet';
import { cmpStr, median, perStr } from './util';

export interface RetSettings { pms_months: number; late_grace: number; lost_months: number; min_months_after: number }
export const RET_DEFAULTS: RetSettings = { pms_months: 6, late_grace: 1, lost_months: 12, min_months_after: 9 };
export const RET_STATUSES = ['Late', 'Due soon', 'Lost', 'On track'] as const;
export const RET_HELP: Record<string, string> = {
  'Due soon': 'The next PMS is due now: from last month to next month.',
  Late: 'The next PMS was due, but the vehicle has not come back.',
  Lost: 'No visit for a long time. The owner may now service the vehicle at another place.',
  'On track': 'The next PMS is not due yet.',
};

const STEP_RE = /(\d{1,3}(?:,\d{3})+|\d{3,6})\s*KM\s*(?:CHECK|PMS|SERVICE|MAINT)/i;
export function pmsStep(desc: unknown): number {
  if (desc == null) return 0;
  const m = String(desc).match(STEP_RE);
  if (!m) return 0;
  const v = +m[1].replace(/,/g, '');
  return v >= 1000 && v <= 500000 ? v : 0;
}
/** The PMS step after step s (1,000 km, 5,000 km, then every 5,000 km). */
export const nextStep = (s: number) => (s < 1000 ? 1000 : s < 5000 ? 5000 : (Math.floor(s / 5000) + 1) * 5000);
/** The next step for a vehicle at km k with no known step: the first step more than 10% above k. */
const nextFromKm = (k: number) => { let s = 1000; while (s * 0.9 <= k) s = nextStep(s); return s; };
const normVin = (v: unknown) => (v == null ? '' : String(v).toUpperCase().replace(/[^A-Z0-9]/g, ''));

interface Visit { p: number; km: number; step: number }
interface Veh { vin: string; plate: string; model: string; fleet: boolean; visits: Visit[] }

/** Visit month: the invoice month, or the sheet month when the invoice date is outside the months of the data. */
export function visitPeriods(l: Lines): Int32Array {
  let lo = Infinity, hi = -Infinity;
  for (let i = 0; i < l.n; i++) { lo = Math.min(lo, l.period[i]); hi = Math.max(hi, l.period[i]); }
  return Int32Array.from(l.visit_period, (v, i) => (v >= lo && v <= hi ? v : l.period[i]));
}

export function buildVehicles(l: Lines, vp: Int32Array): Veh[] {
  const map = new Map<string, { plate: string; models: Map<string, number>; fleet: number; n: number; v: Map<number, Visit> }>();
  const cache = new Map<string, boolean>();
  for (let i = 0; i < l.n; i++) {
    const vin = normVin(l.vin[i]);
    if (vin.length < 11) continue;
    let e = map.get(vin);
    if (!e) { e = { plate: '', models: new Map(), fleet: 0, n: 0, v: new Map() }; map.set(vin, e); }
    const p = vp[i];
    let v = e.v.get(p);
    if (!v) { v = { p, km: NaN, step: 0 }; e.v.set(p, v); }
    const km = l.km[i];
    if (km > 0 && !(km <= v.km)) v.km = km;
    const st = pmsStep(l.job_desc[i]);
    if (st > v.step) v.step = st;
    const pl = l.plate[i] == null ? '' : String(l.plate[i]).trim();
    if (pl && pl.toLowerCase() !== 'nan') e.plate = pl;
    const fam = l.vehicle_family[i];
    if (fam) e.models.set(fam, (e.models.get(fam) ?? 0) + 1);
    const name = l.customer_name[i] == null ? '' : String(l.customer_name[i]);
    let inst = cache.get(name);
    if (inst === undefined) { inst = INSTITUTION_RE.test(name); cache.set(name, inst); }
    e.n++; if (inst) e.fleet++;
  }
  const out: Veh[] = [];
  for (const [vin, e] of map) {
    const model = [...e.models.entries()].sort((a, b) => b[1] - a[1] || cmpStr(a[0], b[0]))[0]?.[0] ?? '';
    out.push({ vin, plate: e.plate, model, fleet: e.fleet * 2 > e.n, visits: [...e.v.values()].sort((a, b) => a.p - b.p) });
  }
  return out.sort((a, b) => cmpStr(a.vin, b.vin));
}

export interface RetRow {
  plate: string; vin_end: string; model: string; customer_type: string; first_visit: string; last_visit: string; visits: number;
  last_km: number | null; km_per_month: number | null; last_step: number | null; next_step: number; due: string;
  months_since_visit: number; status: string;
  /** Due month as a period number (for the PMS parts demand). */
  due_p: number;
}

export function retention(l: Lines, s: Partial<RetSettings> = {}) {
  const o: RetSettings = { ...RET_DEFAULTS, ...Object.fromEntries(Object.entries(s).filter(([, v]) => typeof v === 'number' && Number.isFinite(v))) };
  const vp = visitPeriods(l), veh = buildVehicles(l, vp);
  let E = -Infinity;
  for (let i = 0; i < l.n; i++) if (vp[i] > E) E = vp[i];
  // km per month for each vehicle with two readings, then the model median, then the overall median
  const rate = new Map<string, number>(), byModel = new Map<string, number[]>();
  for (const v of veh) {
    const k = v.visits.filter(x => x.km > 0);
    if (k.length < 2) continue;
    const a = k[0], b = k[k.length - 1];
    if (b.p > a.p && b.km > a.km) {
      const r = (b.km - a.km) / (b.p - a.p);
      if (r > 50 && r < 20000) { rate.set(v.vin, r); if (!byModel.has(v.model)) byModel.set(v.model, []); byModel.get(v.model)!.push(r); }
    }
  }
  const all = [...rate.values()];
  const overall = all.length ? median(all) : 1000;
  const modelRate = new Map([...byModel.entries()].filter(([, a]) => a.length >= 5).map(([m, a]) => [m, median(a)]));
  const rows: RetRow[] = [];
  // R1: for each PMS step, vehicles that did it at least min_months_after months before the data end, and how many came back
  const stepStats = new Map<number, { did: number; back: number; next: number; months: number[] }>();
  // R2: return rate by model, by customer type and by month of the 1,000 km check-up
  const grp = (m: Map<string, { n: number; back: number }>, k: string, back: boolean) => {
    const e = m.get(k) ?? { n: 0, back: 0 }; e.n++; if (back) e.back++; m.set(k, e);
  };
  const byModelRet = new Map<string, { n: number; back: number }>(), byType = new Map<string, { n: number; back: number }>();
  const cohort = new Map<number, { n: number; s5: number; s10: number; any: number }>();
  let pmsVehicles = 0;
  for (const v of veh) {
    const last = v.visits[v.visits.length - 1];
    const pms = v.visits.filter(x => x.step > 0);
    if (pms.length) pmsVehicles++;
    let lastKm = NaN;
    for (const x of v.visits) if (x.km > 0) lastKm = x.km;
    const lastPms = pms[pms.length - 1];
    const r = rate.get(v.vin) ?? modelRate.get(v.model) ?? overall;
    let ns: number, dueP: number;
    if (lastPms && lastPms.p === last.p) {
      ns = nextStep(lastPms.step);
      const kmBase = lastPms.km > 0 ? lastPms.km : lastPms.step;
      dueP = lastPms.p + Math.min(o.pms_months, Math.max(1, Math.round((ns - kmBase) / r)));
    } else {
      const k = Number.isNaN(lastKm) ? 0 : lastKm;
      ns = lastPms ? Math.max(nextStep(lastPms.step), nextFromKm(k)) : nextFromKm(k);
      dueP = last.p + Math.min(o.pms_months, Math.max(1, Math.round((ns - k) / r)));
    }
    const since = E - last.p;
    let status: string;
    if (since >= o.lost_months) status = 'Lost';
    else if (dueP + o.late_grace < E) status = 'Late';
    else if (dueP <= E + 1) status = 'Due soon';
    else status = 'On track';
    const type = v.fleet ? 'Fleet or company' : 'Private';
    rows.push({
      plate: v.plate, vin_end: v.vin.slice(-6), model: v.model, customer_type: type, first_visit: perStr(v.visits[0].p),
      last_visit: perStr(last.p), visits: v.visits.length, last_km: Number.isNaN(lastKm) ? null : lastKm,
      km_per_month: rate.has(v.vin) ? Math.round(r) : null, last_step: lastPms ? lastPms.step : null, next_step: ns,
      due: perStr(dueP), months_since_visit: since, status, due_p: dueP,
    });
    // R1 step funnel
    for (let j = 0; j < pms.length; j++) {
      const x = pms[j];
      if (E - x.p < o.min_months_after) continue;
      const e = stepStats.get(x.step) ?? { did: 0, back: 0, next: 0, months: [] };
      e.did++;
      const later = pms.slice(j + 1).find(y => y.step > x.step);
      if (later) { e.back++; e.months.push(later.p - x.p); if (later.step === nextStep(x.step)) e.next++; }
      stepStats.set(x.step, e);
    }
    // R2: vehicles whose next PMS was due at least late_grace+... months before the end: did they come back?
    if (lastPms || v.visits.length) {
      const first = pms[0] ?? v.visits[0];
      if (E - first.p >= o.min_months_after) {
        const back = v.visits.some(x => x.p > first.p);
        grp(byModelRet, v.model || 'Not known', back);
        grp(byType, type, back);
      }
    }
    const k1 = pms.find(x => x.step === 1000);
    if (k1) {
      const c = cohort.get(k1.p) ?? { n: 0, s5: 0, s10: 0, any: 0 };
      c.n++;
      if (pms.some(x => x.step === 5000 && x.p > k1.p)) c.s5++;
      if (pms.some(x => x.step === 10000 && x.p > k1.p)) c.s10++;
      if (v.visits.some(x => x.p > k1.p)) c.any++;
      cohort.set(k1.p, c);
    }
  }
  const steps = [...stepStats.entries()].filter(([st, e]) => e.did >= 3 && (st === 1000 || st % 5000 === 0)).sort((a, b) => a[0] - b[0]).slice(0, 12)
    .map(([step, e]) => ({ step, vehicles: e.did, came_back: e.back, came_back_next: e.next, rate: e.back / e.did,
      months_to_next: e.months.length ? median(e.months) : null }));
  const toRows = (m: Map<string, { n: number; back: number }>, min: number) => [...m.entries()].filter(([, e]) => e.n >= min)
    .map(([k, e]) => ({ group: k, vehicles: e.n, came_back: e.back, rate: e.back / e.n })).sort((a, b) => b.vehicles - a.vehicles);
  const cohorts = [...cohort.entries()].sort((a, b) => a[0] - b[0]).map(([p, c]) => ({
    month: perStr(p), vehicles: c.n, any: c.any / c.n, s5: c.s5 / c.n, s10: c.s10 / c.n, months_after: E - p,
  }));
  const counts = Object.fromEntries(RET_STATUSES.map(st => [st, rows.filter(r => r.status === st).length]));
  const lostByModel = toRows(new Map([...new Set(rows.map(r => r.model || 'Not known'))].map(m => {
    const g = rows.filter(r => (r.model || 'Not known') === m);
    return [m, { n: g.length, back: g.filter(r => r.status === 'Lost').length }];
  })), 5).map(r => ({ model: r.group, vehicles: r.vehicles, lost: r.came_back, share: r.rate })).sort((a, b) => b.lost - a.lost).slice(0, 12);
  const early = cohorts.filter(c => c.months_after >= o.min_months_after);
  const sum = (f: (c: typeof cohorts[0]) => number) => early.reduce((a, c) => a + f(c) * c.vehicles, 0);
  const nEarly = early.reduce((a, c) => a + c.vehicles, 0);
  return {
    settings: o, data_end: Number.isFinite(E) ? perStr(E) : '', vehicles: veh.length, pms_vehicles: pmsVehicles,
    has_vehicles: veh.length > 0, has_steps: stepStats.size > 0, has_km: all.length > 0,
    km_per_month: Math.round(overall), counts, steps, by_model: toRows(byModelRet, 10).slice(0, 15), by_type: toRows(byType, 1),
    cohorts, lost_by_model: lostByModel,
    first_return: nEarly ? { vehicles: nEarly, any: sum(c => c.any) / nEarly, s5: sum(c => c.s5) / nEarly, s10: sum(c => c.s10) / nEarly } : null,
    rows,
  };
}
export type RetResult = ReturnType<typeof retention>;

export function retList(r: RetResult, f: { status?: string; model?: string; type?: string; q?: string } = {}) {
  let t = r.rows;
  if (f.status && f.status !== 'All') t = t.filter(x => x.status === f.status);
  if (f.model && f.model !== 'All') t = t.filter(x => x.model === f.model);
  if (f.type && f.type !== 'All') t = t.filter(x => x.customer_type === f.type);
  const q = (f.q || '').trim().toUpperCase().replace(/\s+/g, '');
  if (q) t = t.filter(x => x.plate.toUpperCase().replace(/\s+/g, '').includes(q) || x.vin_end.includes(q));
  const rank = (x: RetRow) => RET_STATUSES.indexOf(x.status as any);
  t = [...t].sort((a, b) => rank(a) - rank(b) || cmpStr(a.due, b.due) || cmpStr(a.plate, b.plate));
  return { total: t.length, rows: t };
}

export const RET_COLS: [string, keyof RetRow][] = [
  ['plate', 'plate'], ['vin_last_6', 'vin_end'], ['model', 'model'], ['customer_type', 'customer_type'], ['status', 'status'],
  ['next_pms_km', 'next_step'], ['due_month', 'due'], ['last_visit', 'last_visit'], ['months_since_visit', 'months_since_visit'],
  ['last_pms_km', 'last_step'], ['last_km_reading', 'last_km'], ['km_per_month', 'km_per_month'], ['visits', 'visits'], ['first_visit', 'first_visit'],
];
