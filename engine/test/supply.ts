// Checks for the orders, receipts and stock files. usage: npm run supplycheck   (it uses only the fake demo data)
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import loadHighs from 'highs';
import { Engine, type RawTable } from '../src/engine';
import { dayStr, joinSupply, parseDay, plannerStock, readSupply, splitTables, supplyReport } from '../src/supply';
import { parseCsv } from '../src/util';

const demo = (f: string): RawTable => ({ file: f, sheet: '', rows: parseCsv(readFileSync(new URL('../../demo/' + f, import.meta.url), 'utf8')) });
const PO = ['Vendor/supplying plant', 'Document Date', 'Purchasing Document', 'Material', 'Order Quantity', 'Net price', 'Deletion Indicator', 'Price Unit', 'Still to be delivered (qty)', 'Purchasing Doc. Type'];
const GR = ['Posting Date', 'Material', 'Qty in Un. of Entry', 'Material Document', 'Amount in LC', 'Purchase Order', 'Supplier', 'Movement Type'];
const ST = ['  Material', 'Description', 'Available Quantity', 'Movement Code', ' Period 1', '        MAP'];
const T = (file: string, sheet: string, ...rows: (string | null)[][]): RawTable => ({ file, sheet, rows });
const po = (day: string, no: string, mat: string | null, q: string, open: string, del: string | null = null, price = '10', unit = '1') =>
  ['1 SUPPLIER', day, no, mat, q, price, del, unit, open, 'ZD1'];
const read = (...t: RawTable[]) => { const f = readSupply(t), s = joinSupply(f); return { f, s, r: supplyReport(f, s) }; };
const has = (r: { notes: { text: string }[] }, s: string) => r.notes.some(n => n.text.includes(s));

// dates
for (const [a, b] of [['2026-11-28', '2026-11-28'], ['11/28/2026', '2026-11-28'], ['28/11/2026', '2026-11-28'], ['3/4/26', '2026-03-04'], ['5-Nov-2026', '2026-11-05'],
  ['20261128', '2026-11-28'], ['Nov 5, 2026', '2026-11-05'], ['2026-11-28 08:00:00', '2026-11-28']]) assert.equal(dayStr(parseDay(a)), b, a);
for (const bad of ['', 'x', '2026-02-30', null]) assert.ok(Number.isNaN(parseDay(bad)), String(bad));

// orders: equal lines are real, cancelled and old lines are not stock on order, office supplies are skipped
{
  const { s, r } = read(T('PO 2026.xlsx', 'JAN', PO, po('2026-01-05', 'P1', 'A', '2', '0'), po('2026-01-05', 'P1', 'A', '2', '0'), po('2026-01-06', 'P2', 'A', '5', '5'),
    po('2026-01-07', 'P3', null, '1', '0')), T('PO 2026.xlsx', 'JUN', PO, po('2026-06-01', 'P4', 'A', '3', '3'), po('2026-06-01', 'P5', 'A', '9', '9', 'L'), po('2026-06-30', 'P6', 'B', '1', '0', null, '500', '100')),
    T('stock.xlsx', 'S', ST, ['  A', 'x', '4', 'A', '1', '7'], ['  C', 'y', '1', 'J', '0', '0'], ['*', null, null, 'J', null, '99']));
  assert.equal(s.orders!.n, 6); assert.equal(s.orders!.price[5], 5);
  assert.deepEqual([r.open!.recent_lines, r.open!.stale_lines, r.open!.stale_value], [1, 1, 50]);
  assert.ok(has(r, '1 lines have no part number')); assert.deepEqual(r.files[0].missing_months, ['2026-02', '2026-03', '2026-04', '2026-05']);
  const p = plannerStock(s)!;
  assert.deepEqual(p.parts, ['A', 'C']); assert.deepEqual(p.cols.on_hand, [4, 1]); assert.deepEqual(p.cols.on_order, [3, 0]);
  assert.ok(Number.isNaN(p.cols.unit_cost[1])); // a zero cost is "not known", so the sales cost is used
  assert.equal(r.stock!.not_moving, 1);
}
// receipts: total rows, returns, an empty month sheet, a repeated sheet
{
  const a = ['2025-06-02', 'A', '5', 'D1', '50', 'P1', '1', '101'], b = ['2025-08-02', 'A', '2', 'D2', '20', 'P1', '1', '102'], c = ['2025-08-03', 'A', '2', 'D3', '20', null, null, '261'];
  const total = [null, null, '7', null, '70', null, null, null];
  const { s, r } = read(T('GR 2025.xlsx', 'JUN', GR, a, total), T('GR 2025.xlsx', 'JUL'), T('GR 2025.xlsx', 'AUG', GR, b, c), T('GR 2025.xlsx', 'SEP', GR, b, c), T('GR 2025.xlsx', 'DEC'));
  assert.deepEqual([...s.receipts!.qty], [5, -2]); assert.deepEqual(r.files[0].missing_months, ['2025-07', '2025-12']);
  assert.ok(has(r, '1 total rows')); assert.ok(has(r, 'the same as in GR 2025.xlsx, sheet AUG')); assert.ok(has(r, 'not receipts or returns'));
}
// one late line from an earlier year is not a gap
{
  const many = (m: string) => Array.from({ length: 12 }, (_, i) => po(`2026-${m}-05`, 'P' + m + i, 'A', '1', '0'));
  const { r } = read(T('PO 2026.xlsx', 'JAN', PO, po('2025-08-18', 'P0', 'A', '1', '0'), ...many('01')), T('PO 2026.xlsx', 'MAR', PO, ...many('03')));
  assert.deepEqual(r.files[0].missing_months, ['2026-02']);
}
// a file with the same name replaces the earlier one, and a new stock file replaces the old one
{
  const one = T('PO.xlsx', 'JAN', PO, po('2026-01-05', 'P1', 'A', '2', '0')), st = (f: string) => T(f, 'S', ST, ['A', 'x', '4', 'A', '1', '7']);
  let f = readSupply([one, st('oct.xlsx')]); f = readSupply([one, st('nov.xlsx')], f);
  assert.deepEqual([...f.keys()].sort(), ['PO.xlsx', 'nov.xlsx']); assert.equal(joinSupply(f).orders!.n, 1);
}
// the demo files: never read as sales, and the sales plan stays the same
const sales = demo('demo_sales.csv'), sup = ['demo_orders.csv', 'demo_receipts.csv', 'demo_stock_month.csv'].map(demo);
assert.equal(splitTables([sales, demo('demo_vehicle_sales.csv'), demo('demo_stock.csv')]).supply.length, 0);
const highs = await loadHighs(), plan = (e: Engine) => JSON.stringify((e.run({}) as any).headline);
const E = new Engine(highs); E.loadTables([sales]); const base = plan(E);
const r: any = E.loadSupply(sup);
assert.deepEqual(r.ignored, []);
assert.equal(r.supply.match.in_receipts, r.supply.match.qty_agrees); assert.ok(r.supply.open.stale_lines >= 8); assert.equal(r.stock.rows, 190);
const withStock = plan(E); assert.notEqual(withStock, base);
E.loadTables([sales]); assert.equal(plan(E), withStock, 'the supply files stay when sales are loaded again');
E.clearSupply(); assert.equal(plan(E), base);
const E2 = new Engine(highs); E2.loadTables([sales, ...sup]); assert.equal(plan(E2), withStock, 'all files in one upload');
const E3 = new Engine(highs); assert.equal((E3.loadTables(sup) as any).source, 'supply'); E3.loadTables([sales]); assert.equal(plan(E3), withStock, 'supply files first');
assert.ok((new Engine(highs).loadSupply([sales]) as any).error);
// fake and real files do not mix, unknown files are named, and the newest stock file is used
{
  const e = new Engine(highs); e.loadTables([sales], true); e.loadSupply(sup, true);
  const u: any = e.loadTables([sales]); assert.equal(u.supply, undefined); assert.equal(plan(e), base);
  const x: any = e.loadSupply([...sup, demo('demo_vehicle_sales.csv')]); assert.deepEqual(x.ignored, ['demo_vehicle_sales.csv']);
  const csv: any = e.loadStock(readFileSync(new URL('../../demo/demo_stock.csv', import.meta.url), 'utf8'));
  assert.equal(csv.supply.has_stock, false); assert.equal(csv.supply.files.length, 2);
  assert.ok((new Engine(highs).loadStock('material,on_hand\nA,1') as any).error);
  for (const g of (e.run({}) as any).rules) { const m = g.rule.match(/about ([\d.]+) months/); assert.ok(!m || +m[1] <= 12, g.rule); }
}
console.log('supply checks passed.', JSON.stringify(r.supply.open), r.supply.notes.length, 'notes');
