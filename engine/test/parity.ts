// Parity test: run the TypeScript engine and the frozen Python engine on the same inputs and compare.
// usage: npm run parity -- <name> <sales files...> [--stock file] [--bt]   (PY=path/to/python with pandas 2.2)
import { readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import loadHighs from 'highs';
import { Engine } from '../src/engine';
import { parseCsv } from '../src/util';
import { readXlsx } from '../src/xlsx_fast';

const args = process.argv.slice(2);
const name = args.shift()!;
let stock = '-', bt = false;
const files: string[] = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--stock') stock = args[++i];
  else if (args[i] === '--bt') bt = true;
  else files.push(args[i]);
}
// Both engines get the cells from the site's own Excel reader, so this test compares the planners, not the reader.
const toCsv = (rows: (string | null)[][]) => rows.map(r => r.map(c => c == null ? '' : /[",\r\n]/.test(c) ? `"${c.replace(/"/g, '""')}"` : c).join(',')).join('\n');
const dir = mkdtempSync(tmpdir() + '/tqa-parity-');
const man: { file: string; sheet: string; path: string }[] = [];
const tables: { file: string; sheet: string; rows: (string | null)[][] }[] = [];
let k = 0;
for (const f of files) {
  const base = f.split('/').pop()!;
  if (/\.csv$/i.test(f)) {
    const text = readFileSync(f, 'utf8');
    const p = `${dir}/${name}_${k++}.csv`; writeFileSync(p, text);
    man.push({ file: base, sheet: '', path: p }); tables.push({ file: base, sheet: '', rows: parseCsv(text) });
  } else {
    const buf = readFileSync(f);
    const sheets = await readXlsx(base, buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
    for (const t of sheets) {
      const p = `${dir}/${name}_${k++}.csv`; writeFileSync(p, toCsv(t.rows));
      man.push({ file: base, sheet: t.sheet, path: p });
    }
    tables.push(...sheets);
  }
}
const settings = { review_period: 1, lead_time: 1, scope: 12, tmp_kappa: 0, service_target: 0.95, critical_floor: 0.98, max_lines: 0,
  capital_rate: 0.12, storage_rate: 0.05, tau: 6, eta: 0.5, emergency_premium: 0.2, order_cost: 50, rho: 0, clv: 3000, budget: 0,
  salvage_rate: 0.05, excess_horizon_years: 3, omega_max: 0.5 };
writeFileSync(`${dir}/${name}_man.json`, JSON.stringify(man));
writeFileSync(`${dir}/${name}_set.json`, JSON.stringify(settings));
const pyOut = `${dir}/${name}_py.json`;
const t0 = Date.now();
execFileSync(process.env.PY || 'python3', [fileURLToPath(new URL('../test/py_ref.py', import.meta.url)), `${dir}/${name}_man.json`, stock, `${dir}/${name}_set.json`, pyOut].concat(bt ? ['bt'] : []), { stdio: 'inherit' });
const tPy = Date.now() - t0;
const py = JSON.parse(readFileSync(pyOut, 'utf8'));

const highs = await loadHighs();
const E = new Engine(highs);
const a0 = performance.now();
const lr: any = E.loadTables(tables);
const a1 = performance.now();
if (stock !== '-') E.loadStock(readFileSync(stock, 'utf8'));
const run: any = E.run(settings);
const a2 = performance.now();
let an: any = null;
if (bt) an = E.analyst({ run: true });
const a3 = performance.now();

const report: string[] = [];
const eq = (label: string, a: unknown, b: unknown) => {
  const strip = (v: any) => (v && typeof v === "object" && "index" in v ? { ...v, index: undefined } : v);
  const sa = JSON.stringify(strip(a)), sb = JSON.stringify(strip(b));
  report.push(`${sa === sb ? 'SAME' : 'DIFF'}  ${label}${sa === sb ? '' : `\n   ts: ${sa?.slice(0, 400)}\n   py: ${sb?.slice(0, 400)}`}`);
};
if (py.error || lr.error) { eq('load error', lr.error, py.error); console.log(report.join('\n')); process.exit(); }
eq('caps', lr.caps, py.caps);
const { read_log: l1, ...au1 } = lr.audit, { read_log: l2, ...au2 } = py.audit;
eq('audit', au1, au2); eq('read log', l1, l2);
const near = (a: number, b: number, tol = 1e-6) => Math.abs(a - b) <= tol * Math.max(1, Math.abs(b));
// methods
eq('methods', run.methods?.data, py.run.methods?.data);
// plan per part
const pp = py.plan, tp = new Map(E.st.plan.map((r: any) => [r.material, r]));
let nS = 0, nCur = 0, nAct = 0, nMu = 0, missing = 0;
const diffs: string[] = [];
for (const [m, [S, cur, act, mu]] of Object.entries(pp) as any) {
  const r: any = tp.get(m);
  if (!r) { missing++; continue; }
  if (r.S !== S) { nS++; if (diffs.length < 8) diffs.push(`${m}: S ts ${r.S} py ${S} (mu ${mu})`); }
  if (r.current_level !== cur) nCur++;
  if (r.action !== act) nAct++;
  if (!near(r.mu, mu)) nMu++;
}
report.push(`plan: ${Object.keys(pp).length} parts py, ${tp.size} ts, missing ${missing}; S differs ${nS}, current differs ${nCur}, action differs ${nAct}, forecast differs ${nMu}`);
if (diffs.length) report.push('   ' + diffs.join('\n   '));
const h1 = run.headline, h2 = py.run.headline;
report.push('headline ts ' + JSON.stringify(h1) + '\n         py ' + JSON.stringify(h2));
eq('action counts', run.actions.map((a: any) => a.parts), py.run.actions.map((a: any) => a.parts));
eq('rules', run.rules.map((r: any) => r.rule), py.run.rules.map((r: any) => r.rule));
eq('extra', JSON.stringify(run.extra, (_, v) => typeof v === 'number' ? Math.round(v) : v), JSON.stringify(py.run.extra, (_, v) => typeof v === 'number' ? Math.round(v) : v));
eq('basis', run.basis, py.run.basis);
report.push(`gap ts ${run.gap} py ${py.run.gap}; slack ts ${run.slack} py ${py.run.slack}`);
if (an) {
  const pa = py.analyst;
  eq('summary', an.summary, pa.summary);
  eq('bt fill', an.backtest.fill, pa.backtest.fill);
  eq('bt stock', an.backtest.stock, pa.backtest.stock);
  eq('bt mae', an.backtest.mae, pa.backtest.mae);
}
report.push(`time  python: load+run ${(py.times.load + py.times.run).toFixed(2)} s (load ${py.times.load.toFixed(2)}, run ${py.times.run.toFixed(2)}${py.times.bt ? `, test ${py.times.bt.toFixed(2)}` : ''}); wall ${(tPy / 1000).toFixed(1)} s`);
report.push(`time  ts:     load ${((a1 - a0) / 1000).toFixed(2)} s, run ${((a2 - a1) / 1000).toFixed(2)} s${an ? `, test ${((a3 - a2) / 1000).toFixed(2)} s` : ''}`);
console.log(`== ${name}\n` + report.join('\n'));
