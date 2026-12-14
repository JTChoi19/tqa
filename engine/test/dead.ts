// Smoke test for the dead stock and overview functions: node dist/dead.mjs <sales files...> [--stock file]
import { readFileSync } from 'node:fs';
import loadHighs from 'highs';
import { Engine } from '../src/engine';
import { parseCsv } from '../src/util';
import { readXlsx } from '../src/xlsx_fast';

const args = process.argv.slice(2);
let stock = '';
const tables: any[] = [], vehFiles: string[] = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--stock') { stock = args[++i]; continue; }
  if (args[i] === '--veh') { vehFiles.push(args[++i]); continue; }
  const f = args[i], base = f.split('/').pop()!;
  if (/\.csv$/i.test(f)) tables.push({ file: base, sheet: '', rows: parseCsv(readFileSync(f, 'utf8')) });
  else { const b = readFileSync(f); tables.push(...await readXlsx(base, b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength))); }
}
const E = new Engine(await loadHighs());
const lr: any = E.loadTables(tables);
if (lr.error) throw new Error(lr.error);
if (stock) console.log('stock', E.loadStock(readFileSync(stock, 'utf8')));
const r: any = E.run({});
if (r.error) throw new Error(r.error);
const t0 = performance.now();
const d: any = E.dead({});
console.log('dead ms', Math.round(performance.now() - t0));
const { top, ...rest } = d;
console.log(JSON.stringify(rest, null, 1));
console.log(top.columns.join(' | '));
for (const row of top.data.slice(0, 8)) console.log(row.join(' | '));
const l: any = E.deadParts({ status: 'At risk' });
console.log('at risk', l.total, l.rows.data.slice(0, 3));
console.log(E.deadCsv({}).split('\n').slice(0, 3).join('\n'));
const o: any = E.overview();
console.log('overview', o.revenue_12m, o.cost_12m, o.revenue_prev, o.parts_sold_12m, o.months.length);
const t1 = performance.now();
const rt: any = E.ret({});
console.log('ret ms', Math.round(performance.now() - t1));
console.log(JSON.stringify({ ...rt, cohorts: rt.cohorts.slice(0, 4), by_model: rt.by_model.slice(0, 5) }));
const rl: any = E.retParts({ status: 'Late' });
console.log('late', rl.total, rl.rows.data.slice(0, 3));
const t2 = performance.now();
const fcx: any = E.forecastCheck(null, 3);
console.log('forecast check ms', Math.round(performance.now() - t2));
console.log(JSON.stringify({ ...fcx, drift: fcx.drift ? { total: fcx.drift_count, first: fcx.drift.data.slice(0, 3) } : null }));
const snap = E.forecastSnapshot('now');
console.log('snapshot parts', snap.parts.length, 'bytes', JSON.stringify(snap).length, E.forecastCheck(snap).ok);
if (vehFiles.length) {
  console.log(E.loadVehicles(vehFiles.map(f => ({ file: f.split('/').pop(), sheet: '', rows: parseCsv(readFileSync(f, 'utf8')) }))));
  const vr: any = E.vehicleReport({});
  console.log(JSON.stringify({ ...vr, by_month: vr.by_month.slice(-6) }));
}
// ---- phase 4 ----
const t3 = performance.now();
const wi: any = E.whatIf({}, [{}, { service_target: 0.9 }, { service_target: 0.98 }, { lead_time: 2 }, { budget: r.headline.value_rec * 0.8 }]);
console.log('what-if ms', Math.round(performance.now() - t3));
for (const w of wi) console.log('whatif', JSON.stringify(w.settings), w.error ?? '', Math.round(w.headline?.ready_rec * 1000) / 10, Math.round(w.headline?.value_rec), w.headline?.lines_rec, 'slack', w.slack);
console.log('base', Math.round(r.headline.ready_rec * 1000) / 10, Math.round(r.headline.value_rec), r.headline.lines_rec, 'now value', Math.round(r.headline.value_now));
const t4 = performance.now();
const mx: any = E.mix({});
console.log('mix ms', Math.round(performance.now() - t4));
const { top: mtop, curve, ...mrest } = mx;
console.log(JSON.stringify({ ...mrest, groups: mrest.groups.slice(0, 4) }));
console.log('curve pts', curve.length, curve.slice(0, 3), mtop.data.slice(0, 2));
console.log('flagged', E.mixParts({ flag: 'Any' }).total, E.mixCsv({ flag: 'Sold below cost' }).split('\n').slice(0, 2));
const t5 = performance.now();
const fl: any = E.flags({});
console.log('flags ms', Math.round(performance.now() - t5));
for (const f of fl.flags) console.log('flag', f.key, f.level, f.count, f.detail.slice(0, 200));
console.log('spikes', fl.spike_count, fl.spikes.slice(0, 3));
const t6 = performance.now();
const pm: any = E.pms({});
console.log('pms ms', Math.round(performance.now() - t6));
console.log(JSON.stringify({ ...pm, top: pm.top ? pm.top.data.slice(0, 5) : null }));
