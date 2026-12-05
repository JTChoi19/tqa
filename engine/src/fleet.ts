// Fleet / institutional share per part (port of tqa/fleet.py, accounts mode).
import type { Lines, Monthly } from './pipeline';

export const INSTITUTION_RE = new RegExp(
  '\\b(?:INC|CORP|CORPORATION|CO\\.|COMPANY|LTD|ENTERPRISES?|TRADING|LOGISTICS|TRUCKING|SERVICES|' +
  'INDUSTRIES|FARMS?|BANK|INSURANCE|LIFE|HOSPITAL|UNIVERSITY|COLLEGE|SCHOOL|FOUNDATION|' +
  'DEPARTMENT|DEPT|OFFICE|BUREAU|AUTHORITY|COMMISSION|AGENCY|PHILIPPINE|PHILS?|NATIONAL|' +
  'ARMED FORCES|AIR FORCE|NAVY|ARMY|POLICE|GOVERNMENT|CITY|MUNICIPALITY|PROVINCE|PROVINCIAL|' +
  'BARANGAY|PAGASA|DENR|DPWH|PMS|PRESIDENTIAL|UNILAB|SAN MIGUEL|BREWERY|MOTORS?|SALES|' +
  'WAREHOUSE|GROUP|HOLDINGS|COOPERATIVE|ASSOCIATION|CHURCH|EMBASSY|COURT|ADMINISTRATION|SENATE|CONGRESS|LGU)\\b', 'i');

/** Share of each part's sales lines that go to an institutional customer with a vehicle on the job. */
export function partPhi(l: Lines, M: Monthly): Float64Array {
  const idx = new Map(M.parts.map((p, i) => [p, i]));
  const hit = new Float64Array(M.parts.length), cnt = new Float64Array(M.parts.length);
  const cache = new Map<string, boolean>();
  for (let i = 0; i < l.n; i++) {
    if (!(l.qty[i] > 0)) continue;
    const j = idx.get(l.material[i])!;
    const name = l.customer_name[i] == null ? '' : String(l.customer_name[i]);
    let inst = cache.get(name);
    if (inst === undefined) { inst = INSTITUTION_RE.test(name); cache.set(name, inst); }
    cnt[j]++;
    if (inst && l.vehicle_model[i] !== '') hit[j]++;
  }
  return Float64Array.from(hit, (h, j) => (cnt[j] ? h / cnt[j] : 0));
}
