// From sale to first service (phase 3, R5). Optional vehicle sales file (dealer wholesale report or
// vehicle releases). Each sold vehicle is matched to the workshop lines: first by VIN (Frame #), then by
// CS number against the plate (a new car often comes in with its CS number as the plate).
// The CS match misses cars that already have their real plate, so the result is a lower bound.
import type { Cell, RawTable, Lines } from './pipeline';
import { pmsStep, visitPeriods } from './retention';
import { cmpStr, parsePeriod, perStr } from './util';

const VA: Record<string, string[]> = {
  vin: ['frame #', 'frame no.', 'frame no', 'frame number', 'vin', 'chassis no.', 'chassis no', 'chassis number'],
  cs: ['cs no.', 'csno', 'cs no', 'cs number', 'conduction sticker'],
  date: ['actualreleasedate', 'actual release date', 'releasedate', 'release date', 'vsi date', 'invoice date', 'date sold', 'sale date', 'date'],
  model: ['carmodelname', 'car model name', 'model description', 'model', 'car model', 'model name'],
  payment: ['paymentmodename', 'payment mode', 'payment', 'terms'],
};
const norm = (v: Cell) => (v == null ? '' : String(v).toUpperCase().replace(/[^A-Z0-9]/g, ''));

export interface VehSale { vin: string; cs: string; period: number; model: string; payment: string }

export function readVehicleSales(tables: RawTable[]): { sales: VehSale[]; log: string[]; has_vin: boolean; has_cs: boolean } {
  const sales: VehSale[] = [], log: string[] = [];
  let hasVin = false, hasCs = false;
  for (const t of tables) {
    const rows = t.rows.filter(r => r.some(c => c != null && String(c).trim() !== ''));
    let h = -1, pick: Record<string, number> = {};
    for (let i = 0; i < Math.min(15, rows.length) && h < 0; i++) {
      const cols = rows[i].map(c => String(c ?? '').trim().toLowerCase());
      const p: Record<string, number> = {};
      for (const [k, al] of Object.entries(VA)) for (const a of al) { const j = cols.indexOf(a); if (j >= 0) { p[k] = j; break; } }
      if (p.vin !== undefined || p.cs !== undefined) { h = i; pick = p; }
    }
    const name = `${t.file}${t.sheet ? ' ' + t.sheet : ''}`;
    if (h < 0) { log.push(`${name}: no Frame #, VIN or CS No. column, skipped`); continue; }
    let n = 0;
    for (const r of rows.slice(h + 1)) {
      const g = (k: string) => (pick[k] === undefined ? null : r[pick[k]] ?? null);
      const vin = norm(g('vin')), cs = norm(g('cs'));
      if (vin.length < 11 && cs.length < 4) continue;
      const fam = String(g('model') ?? '').trim().split(/\s+/)[0]?.toUpperCase() ?? '';
      sales.push({ vin: vin.length >= 11 ? vin : '', cs, period: parsePeriod(g('date')), model: fam, payment: String(g('payment') ?? '').trim() });
      n++;
    }
    if (pick.vin !== undefined) hasVin = true;
    if (pick.cs !== undefined) hasCs = true;
    log.push(`${name}: ${n} vehicles read`);
  }
  return { sales, log, has_vin: hasVin, has_cs: hasCs };
}

export function saleToService(l: Lines, vs: { sales: VehSale[]; has_vin: boolean; has_cs: boolean }, minMonths = 3) {
  const vp = visitPeriods(l);
  let E = -Infinity;
  for (let i = 0; i < l.n; i++) if (vp[i] > E) E = vp[i];
  // workshop index: VIN -> first visit, first 1,000 km check-up; plate -> VIN
  const first = new Map<string, number>(), first1k = new Map<string, number>(), plateVin = new Map<string, string>();
  for (let i = 0; i < l.n; i++) {
    const vin = norm(l.vin[i]);
    if (vin.length < 11) continue;
    const p = vp[i];
    if (!(first.get(vin)! <= p)) first.set(vin, p);
    if (pmsStep(l.job_desc[i]) === 1000 && !(first1k.get(vin)! <= p)) first1k.set(vin, p);
    const pl = norm(l.plate[i]);
    if (pl.length >= 4 && !plateVin.has(pl)) plateVin.set(pl, vin);
  }
  type Acc = { n: number; any: number; k1: number; months: number[] };
  const add = (m: Map<string, Acc>, k: string, any: boolean, k1: boolean, gap: number | null) => {
    const e = m.get(k) ?? { n: 0, any: 0, k1: 0, months: [] };
    e.n++; if (any) e.any++; if (k1) e.k1++; if (gap != null) e.months.push(gap); m.set(k, e);
  };
  const byMonth = new Map<string, Acc>(), byModel = new Map<string, Acc>(), byPay = new Map<string, Acc>();
  let n = 0, any = 0, k1 = 0, viaVin = 0, viaCs = 0, judged = 0;
  const gaps: number[] = [];
  for (const s of vs.sales) {
    n++;
    let vin = s.vin && first.has(s.vin) ? s.vin : '';
    if (vin) viaVin++;
    else if (s.cs && plateVin.has(s.cs)) { vin = plateVin.get(s.cs)!; viaCs++; }
    if (Number.isNaN(s.period) || E - s.period < minMonths) continue;
    judged++;
    const seen = !!vin && first.get(vin)! >= s.period - 1;
    const has1k = !!vin && first1k.has(vin) && first1k.get(vin)! >= s.period - 1;
    if (seen) any++;
    if (has1k) k1++;
    const gap = seen ? first.get(vin)! - s.period : null;
    if (gap != null && gap >= 0) gaps.push(gap);
    add(byMonth, perStr(s.period), seen, has1k, gap);
    add(byModel, s.model || 'Not known', seen, has1k, gap);
    if (s.payment) add(byPay, s.payment, seen, has1k, gap);
  }
  const med = (a: number[]) => { if (!a.length) return null; const b = [...a].sort((x, y) => x - y); return b[Math.floor(b.length / 2)]; };
  const out = (m: Map<string, Acc>, min: number) => [...m.entries()].filter(([, e]) => e.n >= min)
    .map(([k, e]) => ({ group: k, sold: e.n, any: e.any / e.n, k1: e.k1 / e.n, months_to_first: med(e.months.filter(x => x >= 0)) }));
  return {
    sold: n, judged, matched_vin: viaVin, matched_cs: viaCs, any: judged ? any / judged : null, k1: judged ? k1 / judged : null,
    months_to_first: med(gaps), data_end: Number.isFinite(E) ? perStr(E) : '', min_months: minMonths,
    method: vs.has_vin ? (vs.has_cs ? 'VIN, then CS number' : 'VIN') : 'CS number only',
    lower_bound: !vs.has_vin,
    by_month: out(byMonth, 1).sort((a, b) => cmpStr(a.group, b.group)).slice(-18),
    by_model: out(byModel, 10).sort((a, b) => b.sold - a.sold).slice(0, 15),
    by_payment: out(byPay, 10).sort((a, b) => b.sold - a.sold).slice(0, 10),
  };
}
