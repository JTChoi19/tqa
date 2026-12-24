// Checks for files that are damaged or hostile. usage: npm run safetycheck   (it uses only the fake demo data)
// The files are read in a worker thread, so that a reader that never stops is a failed check, not a test that hangs.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { deflateRawSync } from 'node:zlib';
import loadHighs from 'highs';
import { Engine, type RawTable } from '../src/engine';
import { csvCell, parseCsv } from '../src/util';
import { readXlsx } from '../src/xlsx_fast';

/** A small .xlsx file with the given parts. */
function zip(parts: Record<string, string | Buffer>): Uint8Array {
  const local: Buffer[] = [], dir: Buffer[] = [];
  let at = 0;
  for (const [name, text] of Object.entries(parts)) {
    const n = Buffer.from(name), d = Buffer.isBuffer(text) ? text : deflateRawSync(text);
    const h = Buffer.alloc(30); h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(8, 8); h.writeUInt32LE(d.length, 18); h.writeUInt16LE(n.length, 26);
    const c = Buffer.alloc(46); c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(8, 10); c.writeUInt32LE(d.length, 20); c.writeUInt16LE(n.length, 28); c.writeUInt32LE(at, 42);
    local.push(h, n, d); dir.push(c, n); at += 30 + n.length + d.length;
  }
  const cd = Buffer.concat(dir), e = Buffer.alloc(22);
  e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(dir.length / 2, 8); e.writeUInt16LE(dir.length / 2, 10); e.writeUInt32LE(cd.length, 12); e.writeUInt32LE(at, 16);
  return new Uint8Array(Buffer.concat([...local, cd, e]));
}
const cell = (ref: string, v: string) => `<row r="${ref.replace(/\D/g, '')}"><c r="${ref}"><v>${v}</v></c></row>`;
const sheet = (rows: string, dim = '') => `<worksheet>${dim}<sheetData>${rows}</sheetData></worksheet>`;
const book = (sheetXml: string | Buffer, more: Record<string, string> = {}) => zip({ 'xl/workbook.xml': '<workbook><sheets><sheet name="A" sheetId="1" r:id="r1"/></sheets></workbook>',
  'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="r1" Target="worksheets/sheet1.xml"/></Relationships>', 'xl/worksheets/sheet1.xml': sheetXml, ...more });
const one = sheet(cell('A1', '1'));

if (!isMainThread) {
  const d: Uint8Array = workerData;
  readXlsx('f.xlsx', d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength) as ArrayBuffer)
    .then(t => parentPort!.postMessage({ rows: t[0].rows }), e => parentPort!.postMessage({ error: String(e.message) }));
} else {
  const read = (data: Uint8Array) => new Promise<{ rows?: (string | null)[][]; error?: string }>(done => {
    const w = new Worker(fileURLToPath(import.meta.url), { workerData: data });
    const end = (r: any) => { clearTimeout(t); w.terminate(); done(r); };
    const t = setTimeout(() => end({ error: 'did not stop' }), 20000);
    w.on('message', end); w.on('error', e => end({ error: 'crash: ' + e.message }));
  });
  const stops = async (name: string, data: Uint8Array, why: RegExp) => { const r = await read(data); assert.match(r.error ?? 'no error', why, name); };

  // good files, also with unusual but correct XML
  assert.deepEqual((await read(book(one))).rows, [['1']]);
  assert.deepEqual((await read(book('<worksheet><sheetData/></worksheet>'))).rows, []);
  assert.deepEqual((await read(book(sheet('<row><c t="s"><v>0</v></c><c t="s"><v>1</v></c></row>'),
    { 'xl/sharedStrings.xml': '<sst><si><t>A</t><rPh sb="0" eb="1"><t>no</t></rPh><r><t>B</t></r></si><si/></sst>' }))).rows, [['AB']]);
  assert.deepEqual((await read(book(one, { 'xl/styles.xml': '<styleSheet><numFmts><numFmt numFmtId="164" formatCode="[>5]0.00"/></numFmts><cellXfs><xf numFmtId="2"/></cellXfs></styleSheet>' }))).rows, [['1.00']]);
  // the stated size is far too large: the cells give the size
  assert.deepEqual((await read(book(sheet(cell('B2', '7'), '<dimension ref="A1:XFD1048576"/>')))).rows, [['7']]);

  // damaged files
  await stops('strings stop', book(one, { 'xl/sharedStrings.xml': '<sst><si><t>a</t>' }), /damaged/);
  await stops('text stops', book(one, { 'xl/sharedStrings.xml': '<sst><si><t>a</si></sst>' }), /damaged/);
  await stops('sheet stops', book('<worksheet><sheetData><row r="1"><c r="A1"><v>1</v>'), /damaged/);
  await stops('cell stops', book(sheet('<row r="1"><c r="A1"><v>1</v></row>')), /damaged/);
  await stops('styles stop', book(one, { 'xl/styles.xml': '<styleSheet><cellXfs><xf numFmtId="0"/>' }), /damaged/);
  await stops('row out of range', book(sheet(cell('A999999999', '1'))), /damaged/);
  await stops('column out of range', book(sheet(cell('ZZZZ1', '1'))), /damaged/);
  await stops('cut file', book(one).slice(0, 200), /not a zip/);
  // too large: two cells far apart, and a small file that unzips to more than the limit
  await stops('grid', book(sheet(cell('A1', '1') + cell('XFD1048576', '1'))), /too large/);
  await stops('unzipped size', book(deflateRawSync(Buffer.alloc(410e6, 32), { level: 1 })), /too large/);

  // formulas: text from the files must not start like a formula in any CSV file of the engine
  for (const [a, b] of [['=1+1', "'=1+1"], ['+1', "'+1"], ['-A', "'-A"], ['@x', "'@x"], [' =1', "' =1"], ['=A,"b"', `"'=A,""b"""`], ['Oil filter', 'Oil filter'], ['04-1', '04-1']]) assert.equal(csvCell(a), b);
  assert.equal(csvCell(-5), '-5'); assert.equal(csvCell(null), ''); assert.equal(csvCell(NaN), '');
  const demo = (f: string): RawTable => ({ file: f, sheet: '', rows: parseCsv(readFileSync(new URL('../../demo/' + f, import.meta.url), 'utf8')) });
  const bad = (t: RawTable): RawTable => { const h = t.rows[0].map(c => c!.trim()), m = h.indexOf('Material'), d = h.findIndex(c => /^(Material Description|Short Text|Description)$/.test(c));
    return { ...t, rows: t.rows.map((r, i) => i ? r.map((c, j) => (j === m ? '=' + c : j === d ? '@' + c : c)) : r) }; };
  const e = new Engine(await loadHighs());
  assert.ok(!(e.loadTables([bad(demo('demo_sales.csv'))]) as any).error);
  assert.ok(!(e.loadSupply(['demo_orders.csv', 'demo_receipts.csv', 'demo_stock_month.csv'].map(f => bad(demo(f)))) as any).error);
  assert.ok(!(e.run({ min_months: 3, usual_max_cost: 10000 }) as any).error);
  for (const [name, text] of [['plan', e.planCsv()], ['order', e.orderCsv()], ['late', e.openCsv({ status: 'Late' })], ['old', e.openCsv({ status: 'Old' })]]) {
    const rows = parseCsv(text).slice(1);
    assert.ok(rows.length && rows.some(r => r.some(c => c?.startsWith("'="))), name + ' has the test parts');
    for (const r of rows) for (const c of r) assert.ok(c == null || !/^\s*[=+@]/.test(c) && !/^\s*-(?![\d.]+$)/.test(c), `${name}: ${c}`);
  }
  console.log('safety checks passed.');
}
