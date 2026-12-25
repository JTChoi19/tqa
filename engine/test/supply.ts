// Checks for the orders, receipts and stock files. usage: npm run supplycheck   (it uses only the fake demo data)
import { reviewText } from '../src/recommend';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import loadHighs from 'highs';
import { Engine, type RawTable } from '../src/engine';
import { dayStr, joinSupply, leadTimes, parseDay, plannerStock, readSupply, splitTables, stockMonth, supplyReport } from '../src/supply';
import { jobParts } from '../src/supplypage';
import { levels } from '../src/requests';
import { parseCsv, perStr } from '../src/util';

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
  assert.ok(has(r, '1 total row was')); assert.ok(has(r, 'the same as in GR 2025.xlsx, sheet AUG')); assert.ok(has(r, 'not receipts or returns'));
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
// delivery times: 9 of 10 lines, own time for a part with 10 lines or more, cancelled and old lines are not used
{
  const orders: (string | null)[][] = [], got: string[][] = [];
  const add = (no: string, mat: string, days: number, month = '06', del: string | null = null) => {
    orders.push(po(`2026-${month}-01`, no, mat, '1', '0', del)); got.push([dayStr(parseDay(`2026-${month}-01`) + days), mat, '1', 'D' + no, '10', no, '1', '101']);
  };
  for (let i = 0; i < 10; i++) add('A' + i, 'A', i < 9 ? 2 : 20);
  for (let i = 0; i < 20; i++) add('B' + i, 'B' + i, 1);
  for (let i = 0; i < 3; i++) add('S' + i, 'SLOW', 28);
  add('X', 'A', 29, '06', 'L');
  orders.push(po('2024-01-01', 'OLD', 'A', '1', '0')); got.push(['2024-03-01', 'A', '1', 'DOLD', '10', 'OLD', '1', '101']);
  const { s, r } = read(T('PO.xlsx', 'JUN', PO, ...orders), T('GR.xlsx', 'JUN', GR, ...got)), l = leadTimes(s)!;
  assert.deepEqual([l.lines, l.median, l.usual, l.own], [33, 1, 20, 1]);
  assert.equal(l.by.get('A'), 2); assert.equal(l.by.get('SLOW'), 28); assert.equal(l.by.get('B1'), undefined);
  assert.equal(r.lead!.usual, 20); assert.equal(leadTimes(read(T('PO.xlsx', 'JUN', PO, ...orders)).s), null);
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
// one drop with files of all types: the unknown file is named, and it does not stop the other files
{
  const e: any = new Engine(null), odd: RawTable = { file: 'odd.csv', sheet: '', rows: [['A', 'B'], ['1', '2']] };
  const all: any = e.loadTables([demo('demo_sales.csv'), demo('demo_stock_month.csv'), odd]);
  assert.deepEqual([all.sales, all.ignored], [['demo_sales.csv'], ['odd.csv']]); assert.ok(all.supply.stock);
  const more: any = e.loadTables([demo('demo_orders.csv'), odd]);
  assert.equal(more.source, 'supply'); assert.deepEqual(more.ignored, ['odd.csv']); assert.ok(e.loaded && e.supply.stock && e.supply.orders);
  assert.match(e.loadTables([odd]).error, /No usable sales lines/); assert.ok(e.supply.orders);
}
// fake and real files do not mix, unknown files are named, and the newest stock file is used
{
  const e = new Engine(highs); e.loadTables([sales], true); e.loadSupply(sup, true);
  const again: any = e.loadTables([sales], true); assert.equal(again.supply.files.length, 3); // the demo sales again: the demo orders stay
  const u: any = e.loadTables([sales]); assert.equal(u.supply, undefined); assert.equal(plan(e), base);
  const x: any = e.loadSupply([...sup, demo('demo_vehicle_sales.csv')]); assert.deepEqual(x.ignored, ['demo_vehicle_sales.csv']);
  const csv: any = e.loadStock(readFileSync(new URL('../../demo/demo_stock.csv', import.meta.url), 'utf8'));
  assert.equal(csv.supply.has_stock, false); assert.equal(csv.supply.files.length, 2);
  assert.ok((new Engine(highs).loadStock('material,on_hand\nA,1') as any).error);
  for (const g of (e.run({}) as any).rules) { const m = g.rule.match(/about ([\d.]+) months/); assert.ok(!m || +m[1] <= 12, g.rule); }
}
// dead stock: age by the last receipt, and recent purchases that did not sell
{
  const e = new Engine(highs), S = ['Material', 'Order Quantity', 'Purchased Cost (w/o VAT)', 'SRP Less Discount', 'Material Group Desc.', 'Invoice Creation Date'], rows: string[][] = [];
  for (let m = 0; m < 24; m++) {
    const d = `${2024 + Math.floor(m / 12)}-${String((m % 12) + 1).padStart(2, '0')}-10`;
    rows.push(['LIVE', '5', '50', '70', 'General', d]); if (m < 6) rows.push(['OLD', '1', '100', '150', 'General', d]);
  }
  e.loadTables([T('s.csv', '', S, ...rows)]);
  const g = (day: string, mat: string, q: string, mv = '101') => [day, mat, q, 'D' + day + mat, '10', 'P', '1', mv];
  const H = [...ST, 'Matl Group'], st = (m: string, oh: string, c: string) => [m, m + ' name', oh, 'J', '0', c, 'GEN'];
  e.loadSupply([T('st.xlsx', 'S', H, st('LIVE', '3', '10'), st('OLD', '4', '100'), st('NEVER', '1', '900'), st('FRESH', '5', '20'), st('BACK', '5', '20'), ['USED', 'USED name', '7', 'A', '9', '30', 'GEN']),
    T('gr.xlsx', '', GR, g('2024-01-05', 'LIVE', '5'), g('2024-05-05', 'OLD', '6'), g('2025-10-05', 'FRESH', '9'), g('2025-11-05', 'FRESH', '6', '102'), g('2025-12-20', 'LIVE', '5'),
      g('2024-03-05', 'BACK', '1'), g('2025-10-05', 'BACK', '9'), g('2025-11-05', 'BACK', '6', '102'))]);
  assert.ok(!(e.run({}) as any).error);
  const d: any = e.dead({}), all = e.deadParts({}), row = (p: string) => { const r = all.rows.data.find(x => x[0] === p)!; return Object.fromEntries(all.rows.columns.map((c, i) => [c, r[i]])) as any; };
  assert.deepEqual(d.receipts, { first: '2024-01', last: '2025-12' });
  assert.deepEqual([row('OLD').last_receipt_month, row('OLD').months_since_last_receipt, row('NEVER').last_receipt_month], ['2024-05', 19, '']);
  assert.deepEqual([row('BACK').units_received_last_12_months, row('BACK').unsold_units_received_last_12_months, row('BACK').value_of_unsold_units_received], [3, 3, 60]);
  assert.match(row('BACK').suggested_action, /^Keep/); // it came in 2 months ago assert.match(row('NEVER').suggested_action, /^Scrap/);
  // a part that first came in during the last 12 months is new, and a part with use in the stock file is not dead
  assert.equal(row('FRESH').status, 'New'); assert.deepEqual(d.fresh, { parts: 1, value: 100 });
  assert.ok(!all.rows.data.some(x => x[0] === 'USED'));
  assert.deepEqual((e.clearList({}) as any).data.map((x: any) => x[0]), ['NEVER', 'OLD', 'BACK']); // the plan still keeps OLD, so the page suggests to keep it
  assert.match(row('OLD').suggested_action, /plan still stocks/);
  // the groups to approve: NEVER has no movement, BACK came in 2 months ago, and the plan still keeps OLD
  const cl: any = e.clearList({}), gi = cl.columns.indexOf('clear_group');
  assert.deepEqual(cl.data.map((x: any) => x[gi]), [1, 3, 3]);
  assert.deepEqual(d.not_moving, { value: 1530, total: 1740 }); // the stock file shows use for USED only (7 x 30), so LIVE counts too
  assert.deepEqual([row('NEVER').description, row('NEVER').material_group], ['NEVER name', 'General']);
  assert.deepEqual(d.recent, { parts: 1, units: 3, value: 60 }); assert.deepEqual((e.stopList({}) as any).data.map((x: any) => x[0]), ['BACK']);
  const clr = all.rows.data.map(x => row(x[0] as string)).filter(r => r.units_to_decide > 0); // the number to clear on every page
  assert.ok(clr.length); assert.deepEqual([d.free_parts, d.free_units], [clr.length, clr.reduce((n, r) => n + r.units_to_decide, 0)]);
  assert.deepEqual([e.deadParts({ receipt: 'Recent' }).total, e.deadParts({ receipt: 'None' }).total], [1, 1]);
  e.loadSupply([T('gr2.xlsx', '', GR, g('2026-01-05', 'BACK', '1'))]); e.run({}); assert.equal((e.dead({}) as any).recent.parts, 0); // came in after the sales data
  e.clearSupply(); assert.equal((e.dead({}) as any).receipts, null);
}
// how many parts of each group sold later, with the stock rebuilt at two past dates
{
  const e = new Engine(highs), S = ['Material', 'Order Quantity', 'Purchased Cost (w/o VAT)', 'SRP Less Discount', 'Material Group Desc.', 'Invoice Creation Date'], rows: string[][] = [];
  const day = (m: number) => `${2024 + Math.floor(m / 12)}-${String((m % 12) + 1).padStart(2, '0')}-10`, sell = (p: string, ...m: number[]) => m.forEach(x => rows.push([p, '1', '50', '70', 'General', day(x)]));
  for (let m = 0; m < 24; m++) sell('LIVE', m);
  sell('AGAIN', 0, 22); sell('GONE', 1, 21); sell('YEAR', 3); sell('STOPS', 10, 16, 22); // the last month is 23, so the test dates are months 13 and 19
  e.loadTables([T('s.csv', '', S, ...rows)]); assert.deepEqual(e.soldLater(), []);
  const g = (d: string, mat: string, q: string) => [d, mat, q, 'D' + d + mat, '10', 'P', '1', '101'], st = (m: string, oh: string) => [m, m + ' name', oh, 'J', '0', '10'];
  // GONE sold its last unit in month 21 and is not in the stock file. LATE came in after both dates. FRESH was new at month 13 and 19.
  e.loadSupply([T('st.xlsx', 'S', ST, st('LIVE', '3'), st('AGAIN', '0'), st('YEAR', '2'), st('STOPS', '1'), st('NEVER', '1'), st('LATE', '4'), st('FRESH', '2')),
    T('gr.xlsx', '', GR, g('2024-01-05', 'LIVE', '30'), g('2025-11-05', 'LATE', '4'), g('2025-01-20', 'FRESH', '2'))]);
  assert.deepEqual(e.soldLater(), [
    { at: '2025-02', months: 10, parts: [1, 2, 1], sold: [0, 2, 0], warn: { parts: 1, sold: 1 } }, // NEVER; AGAIN and GONE; YEAR (10 months)
    { at: '2025-08', months: 4, parts: [1, 3, 0], sold: [0, 2, 0], warn: { parts: 1, sold: 1 } },
  ]);
}
// the month of the stock file, from its name or from the last order or receipt
for (const [f, m] of [['NOV 2026 PARTS STOCK MONTH.xlsx', '2026-11'], ['Parts_Stock_December2026.xlsx', '2026-12'], ['stock 2026-01.csv', '2026-01'], ['stock_20260215.csv', '2026-02'], ['maybe 5.csv', '2025-06'], ['stock.csv', '2025-06']])
  assert.equal(stockMonth(f, parseDay('2025-06-30')), m, f);
assert.equal(stockMonth('stock.csv', NaN), '');
// early warning: the last sale was 3 to 5 months ago, and the shelf still has units
{
  const e = new Engine(highs), S = ['Material', 'Order Quantity', 'Purchased Cost (w/o VAT)', 'SRP Less Discount', 'Material Group Desc.', 'Invoice Creation Date'], rows: string[][] = [];
  const day = (m: number) => `${2024 + Math.floor(m / 12)}-${String((m % 12) + 1).padStart(2, '0')}-10`, sell = (p: string, ...m: number[]) => m.forEach(x => rows.push([p, '1', '50', '70', 'General', day(x)]));
  for (let m = 0; m < 24; m++) sell('LIVE', m);
  sell('WARN', 1, 5, 9, 19); sell('EMPTY', 1, 5, 9, 19); sell('SLOW', 1, 5, 9); sell('OK', 1, 5, 9, 21);
  e.loadTables([T('s.csv', '', S, ...rows)]);
  e.loadSupply([T('st.xlsx', 'S', ST, ...['LIVE', 'WARN', 'SLOW', 'OK'].map(p => [p, p, '2', 'B', '0', '10']), ['EMPTY', 'x', '0', 'B', '0', '10'])]);
  assert.ok(!(e.run({}) as any).error);
  const l: any = e.stopList(); assert.deepEqual(l.data.map((r: any) => [r[0], r[l.columns.indexOf('why')]]), [['WARN', 'warning']]);
}
// parts bought for each job: the sale comes 3 days or less after a delivery
{
  const l = (rows: [string, string, number][]): any => ({ n: rows.length, material: rows.map(r => r[0]), date: rows.map(r => r[1]), qty: Float64Array.from(rows, r => r[2]) });
  const r = (rows: [string, string, number][]): any => ({ n: rows.length, material: rows.map(x => x[0]), day: Int32Array.from(rows, x => parseDay(x[1])), qty: Float64Array.from(rows, x => x[2]) });
  const got = r([['JOB', '2026-01-05', 1], ['JOB', '2026-02-05', 1], ['JOB', '2026-03-05', 1], ['SHELF', '2026-01-05', 9], ['FEW', '2026-01-05', 2], ['BACK', '2026-01-05', 3], ['BACK', '2026-02-10', -1]]);
  const sold = l([['JOB', '2025-12-01', 1], ['JOB', '2026-01-08', 1], ['JOB', '2026-02-05', 1], ['JOB', '2026-03-06', 1], ['JOB', '2026-03-08', -1], ['SHELF', '2026-01-06', 1], ['SHELF', '2026-01-20', 1], ['SHELF', '2026-02-20', 1],
    ['FEW', '2026-01-05', 1], ['FEW', '2026-01-06', 1], ['BACK', '2026-02-10', 1], ['BACK', '2026-02-11', 1], ['BACK', '2026-02-12', 1], ['NONE', '2026-02-12', 1]]);
  assert.deepEqual([...jobParts(sold, got)], ['JOB']); assert.equal(jobParts(sold, null).size, 0);
}
// sales from old stock: the last receipt is more than 6 months before the sale, or there is none
{
  const e = new Engine(highs), S = ['Material', 'Order Quantity', 'Purchased Cost (w/o VAT)', 'SRP Less Discount', 'Material Group Desc.', 'Invoice Creation Date'];
  const sale = (m: string, d: string) => [m, '1', '50', '70', 'General', d], g = (m: string, d: string) => [d, m, '1', 'D' + d + m, '10', 'P', '1', '101'];
  assert.equal(e.oldStock(), null);
  // A: received in the month of the sale; B: 6 months before; C: 7 months before; D: never. The sale in March 2024 is too early to judge
  e.loadTables([T('s.csv', '', S, sale('A', '2024-03-10'), sale('A', '2024-08-10'), sale('B', '2024-08-10'), sale('C', '2024-08-10'), sale('D', '2024-08-10'))]);
  e.loadSupply([T('gr.xlsx', '', GR, g('C', '2024-01-05'), g('B', '2024-02-05'), g('A', '2024-08-05'))]);
  assert.deepEqual(e.oldStock(), { sales: 4, old: 2, from: '2024-07', old_months: 6, rare_sales: 4, rare_recent: 1, rare_months: 5 });
}
// the order list: a part with use in the stock file but no sales line is in the list, and a part with one month of use is not
{
  const e: any = new Engine(highs); e.loadTables([sales]);
  const H = ['Material', 'Description', 'Available Quantity', 'Movement Code', 'Current Demand', 'Period 1', 'Period 2', 'Period 3', 'Period 4', 'Period 5', 'Period 6', 'MAP', 'Matl Group'];
  const st = (m: string, oh: string, p: string[]) => [m, m + ' name', oh, 'A', '0', ...p, '10', 'GEN'];
  e.loadSupply([T('st.xlsx', 'S', H, st('FITTED', '0', ['30', '30', '30', '30', '30', '30']), st('LOW', '1', ['30', '0', '30', '0', '30', '0']), st('ONCE', '0', ['9', '0', '0', '0', '0', '0']), st('FULL', '99', ['30', '30', '30', '30', '30', '30'])), sup[0], sup[1]]);
  e.run({ review_period: 0.25 });
  const v = e.supplyView(), o = Object.fromEntries(v.orders.data.map((r: any) => [r[0], Object.fromEntries(v.orders.columns.map((k: string, i: number) => [k, r[i]]))])) as any;
  // use of 30 units a month, for the delivery days and one week
  const need = Math.ceil(30 * (e.lead.usual + 365.25 / 48) / (365.25 / 12));
  assert.equal(o.FITTED.order_qty, need); assert.equal(o.FITTED.order_cost, need * 10); assert.match(o.FITTED.note, /^Out of stock.*stock file$/);
  assert.equal(o.ONCE, undefined); assert.equal(o.FULL, undefined); assert.equal(v.order.from_stock_file, Object.values(o).filter((r: any) => /stock file/.test(r.note)).length);
}
// a month without sales data: the units received are used, and the average comes back when the receipts are removed
{
  const h = sales.rows[0].indexOf('Invoice Creation Date'), cut: RawTable = { ...sales, rows: sales.rows.filter((r, i) => !i || !String(r[h]).startsWith('2024-09')) };
  const col = (e: any) => { const M = e.st.monthly, t = M.periods.findIndex((p: number) => perStr(p) === '2024-09'); return M.parts.map((_: string, i: number) => M.X[i * M.T + t]); };
  const e: any = new Engine(highs); e.loadTables([cut]); assert.deepEqual(e.st.audit.missing_months, ['2024-09']);
  const avg = col(e), before = plan(e), detail = () => e.flags({}).flags.find((f: any) => f.key === 'missing').detail;
  assert.ok(detail().includes('average'));
  e.loadSupply([sup[1]]);
  const units = new Map<string, number>(), R = joinSupply(readSupply([sup[1]])).receipts!;
  for (let i = 0; i < R.n; i++) if (dayStr(R.day[i]).startsWith('2024-09')) units.set(R.material[i], (units.get(R.material[i]) ?? 0) + R.qty[i]);
  assert.deepEqual(col(e), e.st.monthly.parts.map((p: string) => units.get(p) ?? 0)); assert.ok(detail().includes('received'));
  e.clearSupply(); assert.deepEqual(col(e), avg); assert.equal(plan(e), before);
}
// supply page: out of stock, late and old lines
{
  const e: any = new Engine(highs); assert.equal(e.supplyView(), null);
  e.loadTables([sales, ...sup]); e.run({ review_period: 0.25 });
  const v = e.supplyView(), all = e.openOrders({ status: 'All' });
  assert.equal(v.late.lines + v.on_time.lines, 12); assert.equal(v.old.lines, 8); assert.equal(all.total, 20);
  assert.equal(e.openOrders({ status: 'Old' }).total, 8); assert.equal(e.openCsv({ status: 'Late' }).trim().split('\n').length, v.late.lines + 1);
  const c = (k: string) => v.orders.columns.indexOf(k), rows = v.orders.data;
  assert.ok(v.order.parts > 0 && v.order.parts <= v.at_risk && v.at_risk <= v.fast); assert.equal(rows.length, v.order.parts);
  for (const r of rows) assert.ok(r[c('cut_qty')] <= r[c('order_qty')] && r[c('cut_qty')] >= 1);
  assert.equal(rows.filter((r: any) => r[c('cut_qty')] < r[c('order_qty')]).length, v.order.large);
  for (const r of rows) assert.ok(r[c('order_qty')] > 0 && (r[c('on_hand')] === 0 ? /^Out of stock/.test(r[c('note')]) : r[c('days_left')] < r[c('delivery_days')]));
  assert.ok(Math.abs(rows.reduce((n: number, r: any) => n + r[c('order_cost')], 0) - v.order.cost) < 1e-6);
  const o: any = new Engine(highs); o.loadSupply([sup[0]]); assert.equal(o.supplyView().late.lines, 0); assert.equal(o.supplyView().at_risk, 0);
}
// "now" with a stock file is the real stock, and a part that does not sell gets "Stop stocking"
{
  const e: any = new Engine(highs); e.loadTables([sales, ...sup]);
  const run = e.run({ review_period: 0.25 }), plan: any[] = e.st.plan, st = plannerStock(e.supply)!;
  const oh = new Map(st.parts.map((p, i) => [p, st.cols.on_hand[i]])), oo = new Map(st.parts.map((p, i) => [p, st.cols.on_order[i]]));
  for (const q of plan) {
    const h = oh.get(q.material) ?? 0;
    assert.equal(q.cur_OH, h); assert.equal(q.current_level, h + (oo.get(q.material) ?? 0));
    if (h > 0 && q.S === 0) assert.equal(q.action, 'Stop stocking', q.material);
    if (q.mu > 0 && h === 0) assert.equal(q.cur_fill, 0);
  }
  assert.equal(run.headline.lines_now, plan.filter(q => q.cur_OH > 0).length);
  // the stock above the new maximum: part of the stock now, and at least the stock of the parts that the plan does not keep
  const noPlan = plan.filter(q => q.S === 0).reduce((a, q) => a + q.cur_OH * q.unit_cost, 0), over = run.headline.value_over;
  assert.ok(over >= noPlan - 1e-6 && over <= run.headline.value_now + 1e-6 && noPlan > 0);
  assert.ok(run.lead.usual >= 1); assert.ok(run.rules.every((g: any) => g.rule.includes('every week') || g.rule.startsWith('Do not keep')));
  // customers who wait cost less than lost sales, so the plan needs less stock; the session plan does not change
  const [half, wait] = e.whatIf({ review_period: 0.25, emergency_premium: 0.02 }, [{ eta: 0.5 }, { eta: 1 }]);
  assert.ok(wait.headline.value_rec < half.headline.value_rec); assert.equal(e.st.plan, plan);
  e.clearSupply(); assert.equal(e.lead, null);
}
// the rule for parts that rarely sell: no stock below 3 months with sales, one usual order from 3 months, if it is not too expensive
{
  const S = ['Material', 'Order Quantity', 'Purchased Cost (w/o VAT)', 'SRP Less Discount', 'Material Group Desc.', 'Invoice Creation Date'], rows: string[][] = [];
  const sell = (m: string, q: number, cost: number, months: number[]) => months.forEach(k => rows.push([m, String(q), String(q * cost), String(q * cost * 1.4), 'G', `${2024 + Math.floor(k / 12)}-${String((k % 12) + 1).padStart(2, '0')}-10`]));
  sell('OFTEN', 30, 10, Array.from({ length: 24 }, (_, k) => k)); sell('USEFUL', 4, 100, [14, 18, 21]); sell('DEAR', 4, 5000, [14, 18, 21]); sell('RARE', 2, 1, [20, 22]);
  const plan = (s: Record<string, unknown>) => { const e = new Engine(highs); e.loadTables([T('s.csv', '', S, ...rows)]); const r: any = e.run(s); assert.ok(!r.error, r.error); return { r, S: Object.fromEntries((e.st.plan as any[]).map(p => [p.material, p])) }; };
  const on = plan({ min_months: 3, usual_max_cost: 10000 }), off = plan({});
  assert.deepEqual([on.S.RARE.S, on.S.USEFUL.S >= 4, on.S.DEAR.S], [0, true, off.S.DEAR.S]);
  assert.ok(off.S.USEFUL.S < 4 && on.r.rule.on && !off.r.rule.on); assert.equal(on.S.OFTEN.S, Math.max(off.S.OFTEN.S, 30));
  assert.ok(on.S.USEFUL.OH > off.S.USEFUL.OH && on.S.USEFUL.fill_rate >= off.S.USEFUL.fill_rate); assert.match(on.S.USEFUL.reason, /one usual order/);
  assert.ok(plan({ min_months: 3, usual_max_cost: 20000 }).S.DEAR.S >= 4);
  // a new part that sells often is not rare: the requests count, not only the months
  const rare = rows.length;
  for (let k = 0; k < 6; k++) sell('NEW', 2, 50, [23]);
  const keep = plan({ min_months: 3, usual_max_cost: 10000, min_requests: 6 }).S;
  assert.ok(keep.NEW.S >= 2); assert.equal(keep.RARE.S, 0);
  assert.equal(plan({ min_months: 3, usual_max_cost: 10000, min_requests: 7 }).S.NEW.S, 0);
  rows.length = rare;
  // an empty shelf: the part goes to the second list, not to "Order now", and the rare part to neither
  const e = new Engine(highs); e.loadTables([T('s.csv', '', S, ...rows)]);
  e.loadSupply([T('st.xlsx', 'S', ST, ['OFTEN', 'x', '0', 'A', '30', '10'], ['USEFUL', 'x', '0', 'B', '0', '100'], ['RARE', 'x', '0', 'B', '0', '1'], ['DEAR', 'x', '9', 'B', '0', '5000'])]);
  assert.ok(!(e.run({ min_months: 3, usual_max_cost: 10000 }) as any).error);
  assert.deepEqual((e.startList() as any).data.map((x: any) => [x[0], x[2], x[3], x[5] >= 4]), [['USEFUL', 3, 3, true]]);
  assert.deepEqual((e.supplyView() as any).orders.data.map((x: any) => x[0]), ['OFTEN']);
}
console.log('supply checks passed.', JSON.stringify(r.supply.open), r.supply.notes.length, 'notes');
// the plan that counts requests: more stock value for each request gives more stock and more ready requests, and rare expensive parts get none
{
  const S = ['Material', 'Order Quantity', 'Purchased Cost (w/o VAT)', 'SRP Less Discount', 'Material Group Desc.', 'Invoice Creation Date', 'Order Type'], rows: string[][] = [];
  const sell = (m: string, q: number, cost: number, months: number[], lines = 1, type = 'Z100') => months.forEach(k => { for (let j = 0; j < lines; j++) rows.push([m, String(q), String(q * cost), String(q * cost * 1.4), 'G', `${2024 + Math.floor(k / 12)}-${String((k % 12) + 1).padStart(2, '0')}-${10 + j}`, type]); });
  const all = Array.from({ length: 24 }, (_, k) => k);
  sell('OFTEN', 4, 100, all, 5); sell('DEAR', 1, 50000, [14, 21]); sell('NEW', 2, 50, [23], 6); sell('PAIR', 2, 100, all, 2);
  sell('BODY', 1, 100, all, 3, 'Z201'); sell('OFTEN', 40, 100, all, 1, 'Z201'); // body repair jobs change nothing
  const e: any = new Engine(highs); e.loadTables([T('s.csv', '', S, ...rows)]);
  const plan = (v: number) => { const r = e.run({ request_value: v, review_period: 0.25 }); assert.ok(!r.error, r.error); return { r, S: Object.fromEntries((e.st.plan as any[]).map(p => [p.material, p])) }; };
  const low = plan(2000), mid = plan(20000);
  assert.ok(low.r.headline.value_rec < mid.r.headline.value_rec && low.r.headline.ready_rec < mid.r.headline.ready_rec);
  assert.equal(mid.S.DEAR.S, 0); assert.ok(mid.S.NEW.S >= 2 && mid.S.PAIR.S >= 2 && mid.S.OFTEN.S >= 4);
  assert.ok(Math.abs(mid.S.OFTEN.requests - 5) < 1e-9 && Math.abs(mid.S.OFTEN.mu - 20) < 1e-9);
  assert.equal(mid.S.BODY.S, 0); assert.equal(e.part('BODY').fy.at(-1), 0);
  const [a, b] = e.whatIf({ request_value: 20000, review_period: 0.25 }, [{ request_value: 2000 }, {}]);
  assert.equal(a.headline.value_rec, low.r.headline.value_rec); assert.equal(b.headline.value_rec, mid.r.headline.value_rec);
  // without a limit, the MILP gives the best level of each part alone; a budget holds, and gives fewer ready requests
  const free = plan(20000).S, k = new Map((e.st.monthly.parts as string[]).map((m, i) => [m, i])), wait = 1 + Math.max(0.25 / 2, 12 / 365.25);
  for (const m of ['OFTEN', 'DEAR', 'NEW', 'PAIR']) {
    const l = levels(e.st.demand, k.get(m)!, wait), v = l.S.map((_, j) => 20000 * free[m].requests * l.ready[j] - free[m].unit_cost * l.stock[j]);
    assert.equal(free[m].S, l.S[v.indexOf(Math.max(...v))], m);
  }
  const [cut] = e.whatIf({ request_value: 20000, review_period: 0.25 }, [{ budget: mid.r.headline.value_rec / 2 }]);
  assert.ok(cut.headline.value_rec <= mid.r.headline.value_rec / 2 + 1e-6 && cut.headline.ready_rec < mid.r.headline.ready_rec);
}
// a daily check needs less stock than a weekly check, and the rules say "day"
{
  const e: any = new Engine(highs); e.loadTables([sales, ...sup]);
  const day = 12 / 365.25, daily = e.run({ request_value: 20000, review_period: day });
  assert.ok(daily.rules.every((g: any) => g.rule.includes('every day.') || g.rule.startsWith('Do not keep')));
  const [week, month] = e.whatIf({ request_value: 20000 }, [{ review_period: 7 * day }, { review_period: 1 }]);
  assert.ok(daily.headline.value_rec < week.headline.value_rec && week.headline.value_rec < month.headline.value_rec);
  assert.deepEqual([1, 7, 10].map(d => reviewText(d * day)).concat([0.25, 0.5, 1, 2].map(reviewText)), ['day', 'week', '10 days', 'week', '2 weeks', '1 month', '2 months']);
}
