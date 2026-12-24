// Web Worker: the planner runs here, so the page stays responsive.
// Messages in:  {id, fn, args}   out: {id, result} | {id, error} | {type:'progress', text}
import loadHighs from 'highs';
import { Engine, type RawTable } from './engine';
import { parseCsv } from './util';
import { splitTables } from './supply';
import { readXlsx } from './xlsx_fast';
import { readParallel, serveReader, type InFile } from './readers';

declare const self: any;
const base = new URL('.', self.location.href).href;
const progress = (text: string) => self.postMessage({ type: 'progress', text });
let engine: Engine | null = null;

async function boot() {
  const highs = await loadHighs({ locateFile: (f: string) => base + 'vendor/' + f });
  engine = new Engine(highs);
}
// The same file also runs as a helper that only reads Excel sheets (see readers.ts).
const HELPER = self.name === 'reader';
const ready = HELPER ? new Promise<void>(() => {}) : boot();

async function getText(path: string) {
  const r = await fetch(base + path, { cache: 'no-cache' });
  if (!r.ok) throw new Error(`${path}: HTTP ${r.status}`);
  return r.text();
}

const isXlsx = (name: string) => /\.xls[xm]$/i.test(name);

async function readTables(files: InFile[]): Promise<RawTable[]> {
  for (const f of files) if (!isXlsx(f.name) && !/\.csv$/i.test(f.name))
    throw new Error(`The planner cannot read ${f.name}. Open it in Excel, save it as an Excel Workbook (.xlsx) or CSV, and load the new file.`);
  // Large Excel files: use some helper workers. If they cannot run, read the files one by one here.
  const books = files.filter(f => isXlsx(f.name));
  const size = books.reduce((a, f) => a + f.data.byteLength, 0);
  const helpers = Math.min(4, (self.navigator?.hardwareConcurrency || 2));
  let ready: RawTable[][] | null = null;
  if (size > 1e6 && helpers > 1) {
    try { ready = await readParallel(books, helpers, progress); } catch (err) { console.warn('Reading the files one by one', err); }
  }
  const tables: RawTable[] = [];
  for (const f of files) {
    if (!isXlsx(f.name)) {
      progress(`Reading ${f.name}…`);
      tables.push({ file: f.name, sheet: '', rows: parseCsv(new TextDecoder().decode(f.data)) });
    } else if (ready) tables.push(...ready[books.indexOf(f)]);
    else {
      try { tables.push(...await readXlsx(f.name, f.data, progress)); }
      catch (err: any) { throw new Error(`The planner cannot read ${f.name} (${err?.message || err}). Open it in Excel, save it again as an Excel Workbook (.xlsx), and load the new file.`); }
    }
  }
  return tables;
}

const isStockTemplate = (t?: RawTable) => {
  const h = (t?.rows[0] ?? []).map(c => String(c ?? '').trim().toLowerCase());
  return h.some(c => c === 'on_hand' || c === 'on hand' || c === 'stock' || c === 'qty on hand');
};

const api: Record<string, (...a: any[]) => any> = {
  async ping() { await ready; return { ok: true }; },
  async load_upload(files: { name: string; data: ArrayBuffer }[]) {
    const tables = await readTables(files);
    progress('Cleaning the sales lines…');
    return engine!.loadTables(tables);
  },
  async load_supply(files: { name: string; data: ArrayBuffer }[]) {
    const tables = await readTables(files);
    progress('Checking the orders, receipts and stock…');
    // the stock file template is a CSV with other column names: it has its own reader
    const supply = new Set(splitTables(tables).supply.map(t => t.file));
    const tpl = files.filter(f => /\.csv$/i.test(f.name) && !supply.has(f.name) && isStockTemplate(tables.find(t => t.file === f.name)));
    if (!tpl.length) return engine!.loadSupply(tables);
    const r: any = supply.size ? engine!.loadSupply(tables.filter(t => !tpl.some(f => f.name === t.file))) : { source: 'template' };
    if (r.error) return r;
    const s: any = engine!.loadStock(new TextDecoder().decode(tpl[tpl.length - 1].data));
    return s.error ? s : { ...r, supply: s.supply, stock: s };
  },
  async load_demo_supply() {
    const names = ['demo_orders.csv', 'demo_receipts.csv', 'demo_stock_month.csv'];
    const r: any = engine!.loadSupply(await Promise.all(names.map(async n => ({ file: n, sheet: '', rows: parseCsv(await getText('data/' + n)) }))), true);
    if (!r.error) r.source = 'demo';
    return r;
  },
  clear_supply() { return engine!.clearSupply(); },
  async load_vehicles(files: { name: string; data: ArrayBuffer }[]) { return engine!.loadVehicles(await readTables(files)); },
  async load_demo_vehicles() {
    return engine!.loadVehicles([{ file: 'demo_vehicle_sales.csv', sheet: '', rows: parseCsv(await getText('data/demo_vehicle_sales.csv')) }], true);
  },
  vehicles(s: any) { return engine!.vehicleReport(s); },
  forecast_snapshot(label: string) { return engine!.forecastSnapshot(label); },
  forecast_check(snap: any, holdout: number) { progress('Checking the forecast…'); return engine!.forecastCheck(snap, holdout); },
  forecast_csv(snap: any, holdout: number) { return engine!.forecastCsv(snap, holdout); },
  async load_demo() {
    const text = await getText('data/demo_sales.csv');
    const r: any = engine!.loadTables([{ file: 'demo_sales.csv', sheet: '', rows: parseCsv(text) }], true);
    if (!r.error) r.source = 'demo';
    return r;
  },
  async load_demo_stock() { return engine!.loadStock(await getText('data/demo_stock.csv')); },
  load_stock(text: string) { return engine!.loadStock(text); },
  run(settings: Record<string, unknown>) { progress('Calculating the stock levels…'); return engine!.run(settings); },
  parts(f: any) { return engine!.parts(f); },
  part(m: string) { return engine!.part(m); },
  plan_csv() { return engine!.planCsv(); },
  dead(s: any) { return engine!.dead(s); },
  dead_parts(f: any, s: any) { return engine!.deadParts(f, s); },
  count_csv(s: any) { return engine!.countCsv(s); },
  dead_csv(f: any, s: any) { return engine!.deadCsv(f, s); },
  supply_view() { return engine!.supplyView(); },
  open_orders(f: any) { return engine!.openOrders(f); },
  open_csv(f: any) { return engine!.openCsv(f); },
  risk_csv() { return engine!.riskCsv(); },
  overview() { return engine!.overview(); },
  ret(s: any) { return engine!.ret(s); },
  ret_parts(f: any, s: any) { return engine!.retParts(f, s); },
  ret_csv(f: any, s: any) { return engine!.retCsv(f, s); },
  what_if(base: any, variants: any[]) { progress('Calculating the what-if plans…'); return engine!.whatIf(base, variants); },
  mix(s: any) { return engine!.mix(s); },
  mix_parts(f: any, s: any) { return engine!.mixParts(f, s); },
  mix_csv(f: any, s: any) { return engine!.mixCsv(f, s); },
  flags(s: any) { return engine!.flags(s); },
  pms(s: any, r: any) { return engine!.pms(s, r); },
  pms_csv(s: any, r: any) { return engine!.pmsCsv(s, r); },
  analyst(b: any) { if (b?.run) progress('Testing the plan on past months…'); return engine!.analyst(b); },
};

if (HELPER) serveReader();
else self.onmessage = async (e: MessageEvent) => {
  const { id, fn, args } = e.data;
  try {
    await ready;
    if (!api[fn]) throw new Error('Unknown function ' + fn);
    const result = await api[fn](...(args || []));
    self.postMessage({ id, result });
  } catch (err: any) {
    console.error(err);
    self.postMessage({ id, error: String(err?.message || err) });
  }
};
ready.then(() => self.postMessage({ type: 'ready' }), (err: any) => self.postMessage({ type: 'failed', error: String(err?.message || err) }));
