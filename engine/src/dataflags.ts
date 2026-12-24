// Data check: things in the uploaded sales data that a person should look at (phase 4).
// Repeated sheets, missing months and cancelled lines come from the pipeline audit. Returns, dates outside the
// sheet month, lines without a sales amount, lines below cost and sudden spikes come from the clean lines.
// Wording follows ASD-STE100.
import type { Lines, Monthly } from './pipeline';
import type { Amounts } from './amounts';
import { cmpStr, median, perStr } from './util';

export interface Flag { key: string; level: 'check' | 'info'; title: string; detail: string; count: number }
export interface Spike { material: string; description: string; month: string; units: number; normal: number; times: number; customer: string }

export function dataFlags(l: Lines, am: Amounts, M: Monthly, audit: Record<string, any>, desc: (string | null)[], s: { spike_times?: number; spike_min?: number } = {}) {
  const spikeTimes = Number.isFinite(s.spike_times) ? s.spike_times! : 5, spikeMin = Number.isFinite(s.spike_min) ? s.spike_min! : 10;
  const flags: Flag[] = [];
  const dup: string[] = audit.duplicate_sheets_removed ?? [];
  if (dup.length) flags.push({ key: 'dup', level: 'check', title: 'Repeated sheets', count: dup.length,
    detail: `These sheets have the dates of another month that is already in the data, so the planner did not use them: ${dup.join('; ')}. Get the correct sheet from SAP.` });
  const miss: string[] = audit.missing_months ?? [];
  const got: string[] = audit.missing_months_from_receipts ?? [], avg = miss.filter(m => !got.includes(m));
  if (miss.length) flags.push({ key: 'missing', level: 'check', title: 'Months with no data', count: miss.length,
    detail: `${[got.length ? `${got.join(', ')}: the planner used the units received from the supplier in that month.` : '',
      avg.length ? `${avg.join(', ')}: the planner used the average of the months before and after.` : ''].filter(Boolean).join(' ')} Load the real sales for these months if you have them.` });
  const canc = audit.cancelled_lines_removed ?? 0;
  if (canc) flags.push({ key: 'cancel', level: 'info', title: 'Cancelled lines', count: canc,
    detail: `${canc.toLocaleString('en-US')} lines have the cancelled flag (X). The planner did not use them.` });
  // returns
  let retN = 0, retUnits = 0, retValue = 0, salesValue = 0, noPrice = 0, below = 0, belowValue = 0, outside = 0;
  const retBy = new Map<string, number>(), retType = new Map<string, number>(), outsideEx: string[] = [];
  for (let i = 0; i < l.n; i++) {
    const q = l.qty[i];
    if (q < 0) {
      retN++; retUnits -= q; retValue -= am.revenue[i];
      retBy.set(l.material[i], (retBy.get(l.material[i]) ?? 0) - q);
      const t = l.order_type[i] == null ? 'Not known' : String(l.order_type[i]);
      retType.set(t, (retType.get(t) ?? 0) + 1);
    } else {
      salesValue += am.revenue[i];
      if (q > 0 && am.revenue[i] === 0) noPrice++;
      if (q > 0 && am.revenue[i] > 0 && am.cost[i] > am.revenue[i] + 0.005) { below++; belowValue += am.cost[i] - am.revenue[i]; }
    }
    if (Math.abs(l.visit_period[i] - l.period[i]) > 1) { outside++; if (outsideEx.length < 3) outsideEx.push(`${perStr(l.visit_period[i])} on the ${perStr(l.period[i])} sheet`); }
  }
  if (retN) {
    const types = [...retType.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k, v]) => `${k} (${v.toLocaleString('en-US')})`).join(', ');
    const top = [...retBy.entries()].sort((a, b) => b[1] - a[1] || cmpStr(a[0], b[0])).slice(0, 5).map(([k, v]) => `${k} (${Math.round(v)})`).join(', ');
    flags.push({ key: 'returns', level: 'info', title: 'Returns', count: retN,
      detail: `${retN.toLocaleString('en-US')} lines with a negative quantity: ${Math.round(retUnits).toLocaleString('en-US')} units` +
        (retValue ? `, ₱${Math.round(retValue).toLocaleString('en-US')} (${salesValue > 0 ? Math.round((retValue / salesValue) * 1000) / 10 : 0}% of sales)` : '') +
        `. Order types: ${types}. The planner subtracts returns from the sales of the same month. Parts with the most returns: ${top}.` });
  }
  if (outside) flags.push({ key: 'dates', level: 'check', title: 'Dates outside the sheet month', count: outside,
    detail: `${outside.toLocaleString('en-US')} lines have an invoice date more than 1 month from the month of their sheet, for example ${outsideEx.join('; ')}. The planner uses the sheet month. Check that the dates are correct.` });
  if (am.per_unit) flags.push({ key: 'unit', level: 'info', title: 'Amounts are for one unit', count: am.lines_checked,
    detail: `On lines with 2 or more units, the ${am.basis} and the cost are the values for one unit, but the discount is for the whole line. ` +
      `So "SRP less discount" is too low on these lines, and can be less than zero. The planner uses SRP × quantity − discount as the sales amount ` +
      `and cost × quantity as the line cost on these lines, so the unit costs, the stock values and the sales totals are correct. Return lines stay as they are.` });
  if (noPrice) flags.push({ key: 'noprice', level: 'info', title: 'Lines with no sales amount', count: noPrice,
    detail: `${noPrice.toLocaleString('en-US')} lines sold units with a sales amount of zero (for example warranty or free parts). They count as demand. The margin check does not use them.` });
  if (below) flags.push({ key: 'below', level: 'check', title: 'Lines sold below cost', count: below,
    detail: `${below.toLocaleString('en-US')} lines have a cost higher than the sales amount. The loss is ₱${Math.round(belowValue).toLocaleString('en-US')}. See the margin check on the Sales mix page.` });
  // spikes: one month much higher than the normal month of the part
  const T = M.T, spikes: Spike[] = [];
  const cust = new Map<string, Map<string, number>>();
  for (let j = 0; j < M.parts.length; j++) {
    const xs: number[] = [];
    for (let t = 0; t < T; t++) xs.push(M.X[j * T + t]);
    const pos = xs.filter(x => x > 0);
    if (pos.length < 4) continue;
    for (let t = 0; t < T; t++) {
      const x = xs[t];
      if (x < spikeMin) continue;
      const others = xs.filter((_, k) => k !== t && xs[k] > 0);
      const normal = Math.max(median(others), 1);
      if (x >= spikeTimes * normal) spikes.push({ material: M.parts[j], description: String(desc[j] ?? ''), month: perStr(M.periods[t]), units: x, normal, times: x / normal, customer: '' });
    }
  }
  spikes.sort((a, b) => b.times - a.times || cmpStr(a.material, b.material));
  const top = spikes.slice(0, 200);
  if (top.length) {
    const want = new Set(top.map(x => `${x.material}|${x.month}`));
    for (let i = 0; i < l.n; i++) {
      const k = `${l.material[i]}|${perStr(l.period[i])}`;
      if (!want.has(k) || !(l.qty[i] > 0)) continue;
      const c = l.customer_name[i] == null ? '' : String(l.customer_name[i]).trim();
      if (!cust.has(k)) cust.set(k, new Map());
      const m = cust.get(k)!; m.set(c, (m.get(c) ?? 0) + l.qty[i]);
    }
    for (const x of top) {
      const m = cust.get(`${x.material}|${x.month}`);
      if (!m) continue;
      const [name, q] = [...m.entries()].sort((a, b) => b[1] - a[1])[0];
      // only say that one buyer made the spike; the name stays in the browser and is not in any export
      x.customer = name && q >= 0.5 * x.units ? 'One customer bought most of it' : 'Many customers';
    }
    flags.push({ key: 'spikes', level: 'check', title: 'Sudden spikes', count: spikes.length,
      detail: `${spikes.length.toLocaleString('en-US')} part-months sold ${spikeTimes} times the normal month or more (and ${spikeMin} units or more). A spike can be a one-time fleet order or a data error. The forecast uses these months as they are. Check the largest spikes in the list.` });
  }
  return { flags, spikes: top, spike_count: spikes.length, checks: flags.filter(f => f.level === 'check').length };
}
export type FlagResult = ReturnType<typeof dataFlags>;
