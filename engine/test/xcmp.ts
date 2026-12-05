import { readFileSync } from 'node:fs';
import * as XLSX from 'xlsx';
import { readXlsx } from '../src/xlsx_fast';
import { buildFromTables } from '../src/pipeline';
import { parseCsv, toNum, parsePeriod } from '../src/util';
const files = process.argv.slice(2);
const A: any[] = [], B: any[] = [];
let ta = 0, tb = 0;
for (const f of files) {
  const buf = readFileSync(f);
  let t = performance.now();
  const fast = await readXlsx(f.split('/').pop()!, buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
  ta += performance.now() - t; t = performance.now();
  const wb = XLSX.read(buf, { type: 'buffer', cellDates: true, dense: true });
  const slow = wb.SheetNames.map(sn => ({ file: f.split('/').pop()!, sheet: sn, rows: parseCsv(XLSX.utils.sheet_to_csv(wb.Sheets[sn], { dateNF: 'yyyy-mm-dd' })) }));
  tb += performance.now() - t;
  A.push(...fast); B.push(...slow);
  // cell-level comparison as the planner sees cells
  for (let s = 0; s < slow.length; s++) {
    const a = fast[s].rows.filter((r: any) => r.some((c: any) => c != null)), b = slow[s].rows.filter((r: any) => r.some((c: any) => c != null));
    let diff = 0, shown = 0;
    const n = Math.max(a.length, b.length);
    for (let i = 0; i < n; i++) {
      const ra = a[i] || [], rb = b[i] || [];
      for (let j = 0; j < Math.max(ra.length, rb.length); j++) {
        const x = ra[j] ?? null, y = rb[j] ?? null;
        if (x === y) continue;
        const nx = toNum(x), ny = toNum(y);
        if (!Number.isNaN(ny) && (nx === ny || (Number.isNaN(nx) && ny === 0 && x === '-'))) continue;
        if (y != null && !Number.isNaN(parsePeriod(y)) && parsePeriod(y) === parsePeriod(x)) continue;
        if (y != null && y.trim() === '-' && (x === '-' || x === '0' )) continue;
        diff++;
        if (i > 0 && shown++ < 6) console.log(slow[s].sheet, i, j, JSON.stringify(x), JSON.stringify(y));
      }
    }
    console.log(slow[s].sheet, 'rows', a.length, b.length, 'cell diffs', diff);
  }
}
console.log('fast', ta.toFixed(0), 'ms; sheetjs', tb.toFixed(0), 'ms');
const da = buildFromTables(A), db = buildFromTables(B);
const { read_log: _a, ...aa } = da.audit as any, { read_log: _b, ...ab } = db.audit as any;
console.log('audit same', JSON.stringify(aa) === JSON.stringify(ab));
let xd = 0; for (let i = 0; i < da.monthly.X.length; i++) if (da.monthly.X[i] !== db.monthly.X[i]) xd++;
let ud = 0; for (let i = 0; i < da.master.unit_cost.length; i++) if (!(da.master.unit_cost[i] === db.master.unit_cost[i] || (Number.isNaN(da.master.unit_cost[i]) && Number.isNaN(db.master.unit_cost[i])))) ud++;
console.log('monthly diffs', xd, 'unit cost diffs', ud, 'parts', da.monthly.parts.length, db.monthly.parts.length);
