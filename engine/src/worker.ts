// Web Worker: the planner runs here, so the page stays responsive.
// Messages in:  {id, fn, args}   out: {id, result} | {id, error} | {type:'progress', text}
import loadHighs from 'highs';
import { Engine, type RawTable } from './engine';
import { parseCsv } from './util';
import { splitTables } from './supply';
import { readXlsx } from './xlsx_fast';

declare const self: any;
const base = new URL('.', self.location.href).href;
const progress = (text: string) => self.postMessage({ type: 'progress', text });
let engine: Engine | null = null;

async function boot() {
  const highs = await loadHighs({ locateFile: (f: string) => base + 'vendor/' + f });
  engine = new Engine(highs);
}
const ready = boot();

let xlsxLoaded = false;
function xlsx(): any {
  if (!xlsxLoaded) {
    progress('Loading the Excel reader…');
    // module workers cannot use importScripts; evaluate the vendored UMD build instead
    const req = new XMLHttpRequest();
    req.open('GET', base + 'vendor/xlsx.full.min.js', false);
    req.send();
    if (req.status !== 200) throw new Error(`vendor/xlsx.full.min.js: HTTP ${req.status}. Check that the file is in the vendor folder.`);
    (0, eval)(req.responseText);
    xlsxLoaded = true;
  }
  return self.XLSX;
}

async function getText(path: string) {
  const r = await fetch(base + path, { cache: 'no-cache' });
  if (!r.ok) throw new Error(`${path}: HTTP ${r.status}`);
  return r.text();
}

async function readTables(files: { name: string; data: ArrayBuffer }[]): Promise<RawTable[]> {
  const tables: RawTable[] = [];
  for (const f of files) {
    if (/\.csv$/i.test(f.name)) {
      progress(`Reading ${f.name}…`);
      tables.push({ file: f.name, sheet: '', rows: parseCsv(new TextDecoder().decode(f.data)) });
      continue;
    }
    if (/\.xls[xm]$/i.test(f.name)) {
      try { tables.push(...await readXlsx(f.name, f.data, progress)); continue; }
      catch (err) { console.warn('Fast Excel reader failed, using SheetJS', err); }
    }
    const X = xlsx();
    progress(`Reading ${f.name}…`);
    const wb = X.read(new Uint8Array(f.data), { type: 'array', cellDates: true, dense: true });
    for (const sn of wb.SheetNames) {
      progress(`Reading ${f.name}, sheet ${sn}…`);
      tables.push({ file: f.name, sheet: sn, rows: parseCsv(X.utils.sheet_to_csv(wb.Sheets[sn], { dateNF: 'yyyy-mm-dd' })) });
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
  dead_csv(f: any, s: any) { return engine!.deadCsv(f, s); },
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

self.onmessage = async (e: MessageEvent) => {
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
