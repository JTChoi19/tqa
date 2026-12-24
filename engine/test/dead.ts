// Smoke test for the dead stock functions: node dist/dead.mjs <sales files...> [--stock file]
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import loadHighs from 'highs';
import { Engine } from '../src/engine';
import { parseCsv } from '../src/util';
import { readXlsx } from '../src/xlsx_fast';

const args = process.argv.slice(2);
let stock = '';
const tables: any[] = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--stock') { stock = args[++i]; continue; }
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
console.log(JSON.stringify(d, null, 1));
const cl: any = E.clearList({});
console.log(cl.columns.join(' | '), cl.data.length);
for (const row of cl.data.slice(0, 8)) console.log(row.join(' | '));
const l: any = E.deadParts({ status: 'At risk' });
console.log('at risk', l.total, l.rows.data.slice(0, 3));
// ---- phase 4 ----
const t3 = performance.now();
const wi: any = E.whatIf({}, [{}, { service_target: 0.9 }, { service_target: 0.98 }, { lead_time: 2 }, { budget: r.headline.value_rec * 0.8 }]);
console.log('what-if ms', Math.round(performance.now() - t3));
for (const w of wi) console.log('whatif', JSON.stringify(w.settings), w.error ?? '', Math.round(w.headline?.ready_rec * 1000) / 10, Math.round(w.headline?.value_rec), w.headline?.lines_rec, 'slack', w.slack);
console.log('base', Math.round(r.headline.ready_rec * 1000) / 10, Math.round(r.headline.value_rec), r.headline.lines_rec, 'now value', Math.round(r.headline.value_now));
const t4 = performance.now();
const mx: any = E.mix({});
console.log('mix ms', Math.round(performance.now() - t4));
console.log(JSON.stringify(mx));
assert.equal(mx.matrix.reduce((a: number, c: any) => a + c.parts, 0), mx.parts);
assert.ok(mx.parts_for_80 > 0 && mx.parts_for_80 <= mx.parts);
// find a part: the exact number comes first, a name also works, and no text finds nothing
const first = E.st.S.parts[0], fd: any = E.find(first.toLowerCase());
assert.equal(fd.rows.data[0][0], first);
assert.ok(E.find(String(E.st.S.description[0])).total >= 1);
assert.equal(E.find(' ').total, 0);
const t5 = performance.now();
const fl: any = E.flags({});
console.log('flags ms', Math.round(performance.now() - t5));
for (const f of fl.flags) console.log('flag', f.key, f.level, f.count, f.detail.slice(0, 200));
console.log('spikes', fl.spike_count, fl.spikes.slice(0, 3));
