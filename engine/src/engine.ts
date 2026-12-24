// The planner session: same functions and result shapes as docs/py/webapp.py, without JSON strings.
import { buildFromTables, type Caps, type Master, type Monthly, type RawTable, type Lines } from './pipeline';
import { segment, summary, subsetMonthly, DEFAULT_METHOD_MAP, type Seg } from './segmentation';
import { backtestMae, forecastByAssignment, forecastSelected, residualSigma, selectMethods, type Fc, type SelRow } from './forecasting';
import { applyCap, buildCandidates, evaluateLevels, fillOneDay, makeParams, solve, type Inp, type Params, type SolveResult } from './optimization';
import { build as buildRec, classify, reason, GROUP_NAMES, type PlanT } from './recommend';
import { compare } from './simulation';
import { partPhi } from './fleet';
import { deadStock, deadSummary, deadList, clearRows, recentRows, warnRows, DEAD_CSV_COLS, type DeadFilter, type DeadResult } from './deadstock';
import { clearGroup, soldLater } from './cleargroups';
import { salesMix } from './classes';
import { dataFlags } from './dataflags';
import { lineAmounts, type Amounts } from './amounts';
import { joinSupply, partFacts, leadTimes, plannerStock, readSupply, receivedIn, DAYS_PER_MONTH, splitTables, supplyReport, type Supply, type SupplyFiles } from './supply';
import { oldStock } from './oldstock';
import { RULE_MIN_DATA, ruleLevel, usualOrders, type RuleEffect } from './stockrule';
import { openList, OPEN_COLS, ORDER_COLS, jobParts, orderRows, supplyPage, supplySummary, type OpenFilter } from './supplypage';
import { canServe, demand, isBodyRepair, levels as levelsOf, requestCandidates, unitForecast, type Demand } from './requests';
import { cmpStr, csvCell, fmtG, median, parseCsv, parsePeriod, perStr, rng, toNum } from './util';

export type Split = { columns: string[]; data: unknown[][] };
const or0 = (v: number) => (Number.isNaN(v) ? 0 : v);
const r3 = (v: unknown) => (typeof v === 'number' ? (Number.isFinite(v) ? Math.round(v * 1000) / 1000 : null) : v ?? null);
const split = (columns: string[], rows: unknown[][]): Split => ({ columns, data: rows.map(r => r.map(r3)) });

const STOCK_ALIASES: Record<string, string> = {
  'part number': 'material', 'part no': 'material', part_no: 'material', stock: 'on_hand', 'on hand': 'on_hand',
  'qty on hand': 'on_hand', 'on order': 'on_order',
};
const STOCK_NUM = ['on_hand', 'on_order', 'lead_time', 'volume', 'pack_size', 'salvage_value', 'unit_cost'];
const PANDAS_NA = new Set(['', '#N/A', '#N/A N/A', '#NA', '-1.#IND', '-1.#QNAN', '-NaN', '-nan', '1.#IND', '1.#QNAN', '<NA>', 'N/A', 'NA', 'NULL', 'NaN', 'None', 'n/a', 'nan', 'null']);

interface Stock { parts: string[]; cols: Record<string, (number | boolean)[]> }

export class Engine {
  st: any = {};
  private jobs: { l: Lines; r: Supply['receipts']; parts: Set<string> } | null = null;
  constructor(public highs: any) {}

  get loaded() { return !!this.st.monthly; }

  loadTables(tables: RawTable[], demo = false) {
    // orders, receipts and stock files have part numbers and quantities too: do not count them as sales
    const sp = splitTables(tables);
    if (sp.supply.length && !sp.sales.length) return this.loadSupply(sp.supply);
    const unread = (used: string[]) => [...new Set(sp.sales.map(t => t.file))].filter(f => !used.includes(f));
    let d;
    try { d = buildFromTables(sp.sales); } catch (e: any) {
      if (sp.supply.length) return { ...this.loadSupply(sp.supply, demo), ignored: unread([]) };
      return { error: String(e.message || e) };
    }
    if (this.supplyDemo !== demo) this.clearSupply(); // fake and real files do not mix
    const files = { sales: d.files, ignored: unread(d.files) };
    const caps = d.capabilities;
    const phi = caps.has_customer ? partPhi(d.lines, d.monthly) : new Float64Array(d.monthly.parts.length);
    this.st = { monthly: d.monthly, master: d.master, lines: d.lines, phi, caps, audit: d.audit, stock: null };
    if (sp.supply.length || this.supplyFiles.size) {
      const r = this.loadSupply(sp.supply, demo);
      return { ...files, caps, audit: d.audit, source: 'upload', supply: r.supply, stock: r.stock };
    }
    return { ...files, caps, audit: d.audit, source: 'upload' };
  }

  /** Purchase orders, goods receipts and the stock month file. They stay loaded when new sales files come in. */
  supplyFiles: SupplyFiles = new Map();
  supply: Supply | null = null;
  supplyDemo = false;
  lead: ReturnType<typeof leadTimes> = null;
  loadSupply(tables: RawTable[], demo = false) {
    const known = new Set(splitTables(tables).supply.map(t => t.file));
    if (tables.length && !known.size) return { error: 'These files are not purchase orders, goods receipts or a stock month file. Check the column names.' };
    if (this.supplyDemo !== demo) this.clearSupply();
    this.supplyDemo = demo;
    const files = readSupply(tables, this.supplyFiles);
    this.supplyFiles = files;
    this.supply = joinSupply(files);
    this.lead = leadTimes(this.supply);
    this.fillGaps();
    this.st.dead = null;
    const t = plannerStock(this.supply);
    if (t) this.st.stock = t as Stock;
    return { source: 'supply', ignored: [...new Set(tables.map(t => t.file))].filter(f => !known.has(f)), supply: supplyReport(files, this.supply), stock: t && this.st.monthly ? this.stockInfo() : null };
  }
  clearSupply() {
    this.st.stock = null; // also a stock file from the template
    this.supplyFiles = new Map(); this.supply = null; this.lead = null; this.st.dead = null; this.supplyDemo = false;
    this.fillGaps();
    return { ok: true };
  }

  /** A month without sales data gets the units received in that month. Without receipts it keeps the average of the months before and after. */
  private fillGaps() {
    const ST = this.st, M: Monthly | undefined = ST.monthly, months: string[] = ST.audit?.missing_months ?? [];
    if (!M || !months.length) return;
    const n = M.parts.length, T = M.T, cols = months.map(m => M.periods.findIndex(p => perStr(p) === m));
    ST.average ??= cols.map(t => Float64Array.from({ length: n }, (_, i) => M.X[i * T + t]));
    const from: string[] = [];
    cols.forEach((t, k) => {
      const got = this.supply && receivedIn(this.supply, M.periods[t]);
      if (got) from.push(months[k]);
      for (let i = 0; i < n; i++) M.X[i * T + t] = got ? Math.max(got.get(M.parts[i]) ?? 0, 0) : ST.average[k][i];
    });
    ST.audit.missing_months_from_receipts = from;
  }

  loadStock(text: string) {
    if (!this.loaded) return { error: 'Load the sales files first. Then load the stock file.' };
    if (!text || !text.trim()) { this.st.stock = null; return { rows: 0 }; }
    const rows = parseCsv(text, false).map(r => r.map(c => (c == null || PANDAS_NA.has(c) ? null : c)));
    if (!rows.length) { this.st.stock = null; return { rows: 0 }; }
    const head = rows[0].map(c => String(c ?? '').replace(/﻿/g, '').trim().toLowerCase()).map(c => STOCK_ALIASES[c] ?? c);
    const mi = head.indexOf('material');
    if (mi < 0) return { error: "The stock file needs a 'material' (part number) column." };
    const seen = new Set<string>(), parts: string[] = [], cols: Record<string, (number | boolean)[]> = {};
    const used = head.map((h, i) => [h, i] as const).filter(([h]) => STOCK_NUM.includes(h) || h === 'critical');
    for (const [h] of used) cols[h] = [];
    for (const r of rows.slice(1)) {
      const m = String(r[mi] ?? 'nan').trim();
      if (seen.has(m)) continue;
      seen.add(m); parts.push(m);
      for (const [h, i] of used) {
        const v = r[i];
        if (h === 'critical') cols[h].push(v != null && /^(true|1|1\.0|yes|y|x|t)$/i.test(String(v).trim()));
        else cols[h].push(toNum(v));
      }
    }
    this.st.stock = { parts, cols } as Stock;
    // the newest stock file is used: this one replaces a stock month file
    if (this.supply?.stock) {
      for (const [f, d] of this.supplyFiles) if (d.stock) this.supplyFiles.delete(f);
      this.supply = joinSupply(this.supplyFiles);
    }
    return { ...this.stockInfo(), supply: this.supplyFiles.size ? supplyReport(this.supplyFiles, this.supply!) : null, columns: head.filter((_, i) => i !== mi) };
  }
  private stockInfo() {
    const { parts, cols } = this.st.stock as Stock, known = new Set(this.st.monthly.parts as string[]);
    const matched = parts.filter(p => known.has(p)).length;
    return { rows: parts.length, matched, unmatched: parts.length - matched, columns: Object.keys(cols) };
  }

  /** Make the plan. With commit = false (what-if), the forecasts of the last plan are used again and the session is not changed. */
  run(s: Record<string, any> = {}, commit = true) {
    const ST = this.st, M: Monthly = ST.monthly, caps: Caps = ST.caps, master: Master = ST.master;
    const n = M.T;
    const tm: Record<string, number> = {};
    let t0 = performance.now();
    const lap = (k: string) => { const t = performance.now(); tm[k] = Math.round(t - t0); t0 = t; };
    let S: Seg, sel: SelRow[] | null = null, fc: Fc, sigma: Float64Array;
    const beta = 0.1;
    if (!commit && ST.fc) ({ S, sel, fc, sigma } = ST);
    else {
      S = segment(M, master, { nonmoving_months: Math.min(12, Math.max(2, n - 1)), new_part_months: Math.min(6, Math.max(1, Math.floor(n / 3))) });
      if (caps.forecast_selection) {
        sel = selectMethods(M, S.pattern, caps.holdout, beta);
        fc = forecastSelected(M, S.pattern, sel, beta);
      } else fc = forecastByAssignment(M, S.method, 0.3, beta);
      lap('groups_and_forecasts');
      sigma = residualSigma(M, fc, n >= 8 ? 3 : 1);
      for (let i = 0; i < sigma.length; i++) if (Number.isNaN(sigma[i])) sigma[i] = Math.sqrt(Math.max(fc.next[i], 0));
      if (!caps.has_cost) { S.unit_cost.fill(1); S.unit_margin.fill(0.25); }
      const med = median([...S.unit_cost]);
      for (let i = 0; i < S.unit_cost.length; i++) {
        if (Number.isNaN(S.unit_cost[i])) S.unit_cost[i] = Number.isNaN(med) ? 1 : med;
        if (Number.isNaN(S.unit_margin[i])) S.unit_margin[i] = 0;
      }
    }
    const p = makeParams(s);
    const stock: Stock | null = ST.stock;
    const inp = prepareInputs(S, fc.next, sigma, ST.phi, stock, p, Math.trunc(s.scope ?? 12));
    // real delivery times from the orders and receipts. A lead time in the stock file template wins
    const lead = this.lead;
    if (lead) {
      const old = inp.lead_time;
      inp.lead_time = Float64Array.from(inp.parts, (q, i) => (old && !Number.isNaN(old[i]) ? old[i] : (lead.by.get(q) ?? lead.usual) / DAYS_PER_MONTH));
    }
    // what-if: delivery takes lead_delta months longer (or shorter) for every part
    const dl = Number(s.lead_delta) || 0;
    if (dl) {
      p.lead_time = Math.max(0, p.lead_time + dl);
      if (inp.lead_time) inp.lead_time = inp.lead_time.map(v => (Number.isNaN(v) ? v : Math.max(0, v + dl)));
    }
    lap('inputs');
    const candAll = buildCandidates(inp, p);
    const cand = applyCap(candAll, inp, p);
    lap('candidates');
    // with request_value, the goal of the MILP is the requests that the stock serves (requests.ts), below. Without it, the goal is the lowest yearly cost
    const reqValue = Number(s.request_value) || 0;
    const dem: Demand | null = reqValue > 0 ? (!commit && ST.demand) || demand(ST.lines, M, this.missing()) : null;
    let res: SolveResult = dem ? { ok: true, message: '', status: 7, plan: [], gap: 0, slack: 0 } : solve(this.highs, inp, p, cand);
    lap('solver');
    if (!res.ok) return { error: `The optimiser found no plan: ${res.message}` };
    const N = inp.parts.length;
    const hasStock = !!(stock && inp.on_hand && inp.on_hand.some(v => !Number.isNaN(v)));
    const Pi = Float64Array.from({ length: N }, (_, i) => (inp.lead_time && !Number.isNaN(inp.lead_time[i]) ? inp.lead_time[i] : p.lead_time) + p.review_period);
    const mIdx = new Map(M.parts.map((q, i) => [q, i]));
    let level: (i: number) => number, basis: string;
    if (hasStock) {
      // stock on hand plus stock on order is compared with the new maximum, which is also an "order up to" level
      level = i => or0(inp.on_hand![i]) + (inp.on_order ? or0(inp.on_order[i]) : 0);
      basis = 'Stock on hand and on order from your file';
    } else {
      const w = Math.min(12, n);
      level = i => {
        const r = mIdx.get(inp.parts[i]);
        if (r === undefined) return 0;
        let sum = 0;
        for (let t = n - w; t < n; t++) sum += M.X[r * n + t];
        return Math.ceil((sum / w) * Pi[i]);
      };
      const piMean = inp.lead_time ? Pi.reduce((a, b) => a + b, 0) / Math.max(N, 1) : p.lead_time + p.review_period;
      basis = `Estimated current rule: average monthly sales of the last ${w} months × ${fmtG(piMean)} months`;
    }
    const cur = evaluateLevels(candAll, N, level);
    // the rule for parts that rarely sell: skip them, and keep one usual order of the parts that sell in more months
    const rule = { min_months: !dem && n >= RULE_MIN_DATA ? Number(s.min_months) || 0 : 0, usual_max_cost: Number(s.usual_max_cost) || 0, min_requests: Number(s.min_requests) || 0 };
    const usual = rule.min_months ? usualOrders(ST.lines, M.periods[n - 1]) : null;
    const levels = new Float64Array(N), effect: RuleEffect[] = new Array(N).fill(null);
    for (const row of res.plan!) {
      const i = cand.part[row.cand], q = mIdx.get(inp.parts[i]), u = usual?.get(inp.parts[i]);
      const x = q === undefined ? { S: cand.S[row.cand], effect: null }
        : ruleLevel(cand.S[row.cand], S.demand_months[q], u?.requests ?? 0, u?.usual ?? 0, inp.unit_cost[i], inp.pack_size ? or0(inp.pack_size[i]) : 0, !!inp.critical?.[i], rule);
      levels[i] = x.S; effect[i] = x.effect;
    }
    // a request waits half of the time between orders before the next order goes out, and one day or more
    const months = (i: number) => Pi[i] - p.review_period + Math.max(p.review_period / 2, 1 / DAYS_PER_MONTH), ready = new Float64Array(N), shelf = new Float64Array(N);
    if (dem) {
      const at = inp.parts.map(m => mIdx.get(m)), scope = Math.trunc(s.scope ?? 12), rate = Float64Array.from(at, q => (q === undefined ? 0 : dem.rate[q]));
      const rc = requestCandidates(N, i => {
        const q = at[i];
        return q !== undefined && S.msld[q] < scope && inp.unit_cost[i] > 0 ? levelsOf(dem, q, months(i), { pack: inp.pack_size ? or0(inp.pack_size[i]) : 1 }) : null;
      }, i => rate[i], inp.unit_cost, reqValue);
      res = solve(this.highs, { ...inp, mu: rate }, { ...p, service_target: 0, disposal: false }, rc);
      lap('solver');
      if (!res.ok) return { error: `The optimiser found no plan: ${res.message}` };
      for (const row of res.plan!) { const i = rc.part[row.cand]; levels[i] = rc.S[row.cand]; ready[i] = rc.fill[row.cand]; shelf[i] = rc.OH[row.cand]; }
      res.plan = [];
    }
    const nearest = evaluateLevels(candAll, N, i => levels[i]);
    if (dem) for (let i = 0; i < N; i++) {
      // units above the new level: clear them when the cost to hold them is more than the loss now
      const extra = Math.max((inp.on_hand ? or0(inp.on_hand[i]) : 0) - levels[i], 0), uc = inp.unit_cost[i], sv = inp.salvage_value?.[i] ?? NaN;
      const loss = Math.max(uc - (Number.isNaN(sv) ? p.salvage_rate * uc : sv), 0), hold = candAll.h[nearest[i]] * p.excess_horizon_years, out = p.disposal && hold > loss ? extra : 0;
      res.plan!.push({ cand: nearest[i], excess_kept: extra - out, dispose_qty: out, writedown: out * loss, excess_hold_cost: (extra - out) * hold });
    }
    // plan table
    const t: PlanT[] = [];
    for (const row of res.plan!) {
      const i = dem ? candAll.part[row.cand] : cand.part[row.cand], c = cur[i], r = mIdx.get(inp.parts[i]), lv = levels[i], fx = effect[i];
      // a usual order can be more than the highest level of the model: the extra units stay on the shelf
      const j = fx ? nearest[i] : row.cand, C = fx || dem ? candAll : cand, over = lv - C.S[j];
      const mu = !dem ? inp.mu[i] : r === undefined ? 0 : dem.units[r];
      const grp = r === undefined ? null : S.pattern[r];
      // with a stock file, "now" is the real stock, not the nearest level that the model can choose
      const oh = hasStock ? Math.max(or0(inp.on_hand![i]), 0) : 0;
      const curS = hasStock ? Math.max(level(i), 0) : candAll.S[c];
      const curFill = dem ? (r === undefined ? 1 : hasStock ? canServe(dem, r, oh) : levelsOf(dem, r, months(i), { only: curS }).ready[0]) : hasStock ? fillOneDay(oh, inp.mu[i], inp.sigma[i]) : candAll.fill[c];
      const curCost = hasStock ? candAll.h[c] * oh + 12 * Math.max(or0(inp.mu[i]), 0) * (1 - curFill) * candAll.s[c] + candAll.order[c] : candAll.cost[c];
      const action = classify(lv, curS);
      let drop = false;
      if (r !== undefined && n > 3) {
        let a = 0, b = 0;
        for (let q = 0; q < n; q++) { if (q >= n - 3) a += M.X[r * n + q]; else b += M.X[r * n + q]; }
        const recent3 = a / 3, prior = b / (n - 3);
        drop = recent3 < 0.1 * prior && prior >= 1;
      }
      const pt: PlanT = {
        material: inp.parts[i], description: r === undefined ? null : S.description[r], group: grp,
        group_name: grp ? GROUP_NAMES[grp] : null, action, current_level: curS, S: lv, mu, fill_rate: dem ? ready[i] : C.fill[j],
        reason: reason(action, mu, r === undefined ? 0 : S.demand_months[r], n, drop, fx), OH: dem ? shelf[i] : C.OH[j] + over, cost: C.cost[j] + over * C.h[j],
        unit_cost: inp.unit_cost[i], dispose_qty: row.dispose_qty, writedown: row.writedown,
        months_cover: mu > 0 ? lv / mu : NaN, cur_fill: curFill, cur_OH: hasStock ? oh : candAll.OH[c], cur_cost: curCost,
        on_shelf: hasStock ? oh > 0 : curS > 0,
      };
      if (dem) pt.requests = r === undefined ? 0 : dem.rate[r];
      if (inp.on_hand) pt.on_hand = inp.on_hand[i];
      if (hasStock) {
        pt.order_qty = Math.max(lv - level(i), 0);
      }
      t.push(pt);
    }
    const out: any = buildRec(t, p.review_period, hasStock);
    lap('decisions');
    if (!commit) return { headline: out.headline, actions: out.actions.map((a: any) => ({ action: a.action, parts: a.parts })), slack: res.slack, timing_ms: tm };
    Object.assign(ST, { S, fc, sigma, sel, demand: dem, plan: t, inp, p, beta, hasOnHand: !!inp.on_hand, hasStock, dead: null, pms: null });
    Object.assign(out, {
      basis, has_stock: hasStock, request_value: reqValue, rule: { on: !!rule.min_months, skipped: effect.filter(e => e === 'rare').length, usual: effect.filter(e => e === 'usual').length }, lead: lead && { median: lead.median, usual: lead.usual, own: lead.own }, months: n, gap: res.gap, slack: res.slack, message: res.message,
      methods: sel ? split(['segment', 'method', 'alpha', 'parts', 'source'], sel.map(r => [r.segment, r.method, r.alpha, r.parts, r.source])) : null,
      next_period: perStr(M.periods[n - 1] + 1), timing_ms: tm,
    });
    return out;
  }

  /** The months with no sales data. */
  private missing(): number[] { return (this.st.audit?.missing_months ?? []).map(parsePeriod); }

  /** What-if: the plan with other settings. Each variant is merged into the base settings. The session plan does not change. */
  whatIf(base: Record<string, any>, variants: Record<string, any>[]) {
    if (!this.st.plan) return { error: 'Make a plan first.' };
    return variants.map(v => {
      const r: any = this.run({ ...base, ...v }, false);
      return r.error ? { settings: v, error: r.error } : { settings: v, ...r };
    });
  }

  /** Parts whose number or name has the text: all parts in the sales files and in the stock file. The exact number comes first. */
  find(text: string) {
    const q = text.trim().toUpperCase(), stock = this.supply?.stock, name = new Map<string, string>(), hand = new Map<string, number>();
    stock?.parts.forEach((p, i) => { name.set(p, stock.description[i]); hand.set(p, stock.on_hand[i]); });
    (this.st.S as Seg).parts.forEach((p, i) => { if (this.st.S.description[i]) name.set(p, String(this.st.S.description[i])); else if (!name.has(p)) name.set(p, ''); });
    const st: Stock | null = this.st.stock;
    if (!stock && st?.cols.on_hand) st.parts.forEach((p, i) => { hand.set(p, st.cols.on_hand[i] as number); if (!name.has(p)) name.set(p, ''); });
    const rank = (p: string) => (p.toUpperCase() === q ? 0 : p.toUpperCase().startsWith(q) ? 1 : 2);
    const hit = q ? [...name].filter(([p, d]) => p.toUpperCase().includes(q) || d.toUpperCase().includes(q)).sort((a, b) => rank(a[0]) - rank(b[0]) || cmpStr(a[0], b[0])) : [];
    return {
      total: hit.length,
      rows: split(['material', 'description', ...(hand.size ? ['on_hand'] : [])], hit.slice(0, 50).map(([p, d]) => [p, d, ...(hand.size ? [hand.get(p) ?? 0] : [])])),
    };
  }

  part(material: string) {
    const M: Monthly = this.st.monthly, fc: Fc = this.st.fc, S: Seg = this.st.S;
    const i = M.parts.indexOf(material);
    const r = (this.st.plan as PlanT[]).find(x => x.material === material);
    const keys = ['action', 'current_level', 'S', 'mu', 'fill_rate', 'reason']
      .concat(this.st.hasOnHand ? ['on_hand'] : [], this.st.hasStock ? ['order_qty'] : [], ['dispose_qty']);
    const stock = this.supply?.stock, k = stock ? stock.parts.indexOf(material) : -1; // a part without sales can still be in the stock file
    const clean = (v: unknown) => (typeof v === 'number' && Number.isNaN(v) ? null : v ?? null);
    return {
      material,
      x: M.periods.map(perStr), y: i < 0 ? [] : Array.from(M.X.subarray(i * M.T, (i + 1) * M.T)),
      fx: [...M.periods, M.periods[M.T - 1] + 1].map(perStr),
      fy: i < 0 ? [] : this.st.demand ? unitForecast(this.st.lines, M, i, this.missing()).map(v => Math.round(v * 100) / 100) : Array.from(fc.F.subarray(i * fc.W, (i + 1) * fc.W), v => Math.round(v * 100) / 100),
      desc: String((i < 0 ? null : S.description[i]) ?? (k < 0 ? '' : stock!.description[k])), on_hand: k < 0 ? null : stock!.on_hand[k], group: i < 0 ? '' : GROUP_NAMES[S.pattern[i]] ?? '',
      method: i < 0 ? '' : this.st.demand ? 'Average of the last 12 months, recent months count more' : String(fc.used[i]),
      rec: r ? Object.fromEntries(keys.map(k => [k, clean((r as any)[k])])) : null,
    };
  }

  planCsv(): string {
    const t: PlanT[] = this.st.plan;
    const cols: [string, keyof PlanT][] = [['description', 'description'], ['group_name', 'group_name'], ['action', 'action'],
      ['current_level', 'current_level'], ['recommended_max', 'S'], ['forecast_per_month', 'mu'], ['ready_when_asked', 'fill_rate'], ['reason', 'reason']];
    if (this.st.hasOnHand) cols.push(['on_hand', 'on_hand']);
    if (this.st.hasStock) cols.push(['units_below_new_maximum', 'order_qty']);
    cols.push(['dispose_qty', 'dispose_qty']);
    const lines = [['material', ...cols.map(c => c[0])].join(',')];
    for (const r of t) lines.push([csvCell(r.material), ...cols.map(([, k]) => csvCell(r[k]))].join(','));
    return lines.join('\n') + '\n';
  }

  // ---- dead and slow stock ----
  private deadRes(s: Record<string, any> = {}): DeadResult {
    const ST = this.st, key = JSON.stringify(s);
    if (!ST.dead || ST.deadKey !== key) {
      ST.dead = deadStock(ST.monthly, ST.S, ST.lines ?? null, ST.stock, ST.plan ?? null, !!ST.caps.has_vehicle, s, this.supply ? partFacts(this.supply) : null);
      ST.deadKey = key;
    }
    return ST.dead;
  }

  dead(s: Record<string, any> = {}) {
    const out: any = deadSummary(this.deadRes(s)), k = this.supply?.stock ? supplyReport(this.supplyFiles, this.supply).stock : null;
    // the share of stock value that does not move, by the rule of the stock month file (SAP code J) when it is loaded
    out.not_moving = k && k.not_moving ? { value: k.not_moving_value, total: k.value } : { value: out.stuck_value, total: out.total_value };
    return out;
  }

  /** Every part to decide on, with its group, for the Clear page. */
  clearList(s: Record<string, any> = {}) {
    const rows = clearRows(this.deadRes(s)), t = this.deadRows(rows);
    return { columns: [...t.columns, 'clear_group'], data: t.data.map((r, i) => [...r, clearGroup(rows[i])]) };
  }

  /** How many parts like the ones in each group sold later. Empty when the files cannot show it. */
  soldLater() { return this.supply ? soldLater(this.st.monthly, this.supply.stock, this.supply.receipts) : []; }

  deadParts(f: DeadFilter = {}, s: Record<string, any> = {}) {
    const l = deadList(this.deadRes(s), f);
    return { total: l.total, rows: this.deadRows(l.rows.slice(0, 300)) };
  }

  private deadRows(rows: any[]) {
    return split(DEAD_CSV_COLS.map(c => c[0]), rows.map(r => DEAD_CSV_COLS.map(([, k]) => r[k])));
  }

  /** Line sales and cost for the money pages (the pipeline rebuilds them when the file gives unit values, see amounts.ts). */
  amounts(): Amounts {
    if (!this.st.amounts) this.st.amounts = lineAmounts(this.st.lines, this.st.audit ?? {});
    return this.st.amounts;
  }

  // ---- part classes (ABC-XYZ) ----
  mix(s: Record<string, any> = {}) {
    const ST = this.st;
    return salesMix(ST.lines, this.amounts(), ST.monthly, s);
  }

  // ---- data check ----
  flags(s: Record<string, any> = {}) {
    return dataFlags(this.st.lines, this.amounts(), this.st.monthly, this.st.audit ?? {}, this.st.master.description, s);
  }

  // ---- order page: parts to order, late deliveries, parts not to order again ----
  private supplyRes() {
    if (!this.supply) return null;
    const S: Seg | undefined = this.st.S, idx = new Map((S?.parts ?? []).map((p, i) => [p, i]));
    const M: Monthly | undefined = this.st.monthly;
    const sold_6m = (p: string) => { const i = idx.get(p); let n = 0; if (M && i !== undefined) for (let t = Math.max(0, M.T - 6); t < M.T; t++) n += M.X[i * M.T + t]; return n; };
    return supplyPage(this.supply, this.lead, this.st.hasStock ? this.st.plan : null, p => S?.movement[idx.get(p) ?? -1] === 'Fast-moving',
      { review_days: (this.st.p?.review_period ?? 0.25) * DAYS_PER_MONTH, sold_6m, job: this.jobParts() });
  }
  /** The result stays until the sales or the receipts change, because this reads the date of each sale line. */
  private jobParts(): Set<string> {
    const l: Lines | undefined = this.st.lines, r = this.supply?.receipts ?? null;
    if (!l) return new Set();
    if (this.jobs?.l !== l || this.jobs.r !== r) this.jobs = { l, r, parts: jobParts(l, r) };
    return this.jobs.parts;
  }
  supplyView() {
    const d = this.supplyRes();
    return d && { ...supplySummary(d), orders: split([...ORDER_COLS], orderRows(d).map(r => ORDER_COLS.map(k => r[k]))) };
  }
  openOrders(f: OpenFilter = {}) {
    const d = this.supplyRes();
    if (!d) return null;
    const l = openList(d, f);
    return { total: l.length, value: l.reduce((a, r) => a + r.value, 0), rows: split([...OPEN_COLS], l.slice(0, 300).map(r => OPEN_COLS.map(k => r[k]))) };
  }
  openCsv(f: OpenFilter = {}): string { const d = this.supplyRes(); return d ? toCsv([...OPEN_COLS], openList(d, f).map(r => OPEN_COLS.map(k => r[k]))) : ''; }
  /** Parts for the budget on the Order page: the plan stocks these parts, but the shelf is empty. The parts with the most requests (sale lines) in the last 12 months for each peso are first. */
  startList() {
    const d = this.supplyRes(), S: Seg = this.st.S;
    if (!d || !this.st.hasStock) return null;
    const now = new Set(d.risk.map(r => r.material)), at = new Map(S.parts.map((p, i) => [p, i]));
    const l: Lines = this.st.lines, M: Monthly = this.st.monthly, asked = new Map<string, number>();
    // the plan keeps no stock for body repair jobs, so they do not count here
    for (let i = 0; i < l.n; i++) if (l.qty[i] > 0 && l.period[i] > M.periods[M.T - 1] - 12 && !isBodyRepair(l, i)) asked.set(l.material[i], (asked.get(l.material[i]) ?? 0) + 1);
    const rows = (this.st.plan as PlanT[]).filter(r => (r.order_qty ?? 0) > 0 && !((r.on_hand ?? 0) > 0) && !now.has(r.material))
      .map(r => { const i = at.get(r.material); return { r, months: i === undefined ? 0 : S.demand_months[i], asked: asked.get(r.material) ?? 0, cost: r.order_qty! * r.unit_cost }; })
      .sort((a, b) => (b.asked / b.cost || 0) - (a.asked / a.cost || 0) || b.months - a.months || cmpStr(a.r.material, b.r.material));
    return split(['material', 'description', 'months_with_sales', 'requests_last_12_months', 'on_hand', 'order_qty', 'unit_cost', 'order_cost'],
      rows.map(({ r, months, asked, cost }) => [r.material, r.description ?? '', months, asked, or0(r.on_hand ?? 0), r.order_qty, r.unit_cost, cost]));
  }
  /** Parts not to order again: they came in again in the last 12 months but do not move ("again"), or they are about to stop moving ("warning"). */
  stopList(s: Record<string, any> = {}) {
    const d = this.deadRes(s), again = recentRows(d), warn = warnRows(d), t = this.deadRows([...again, ...warn]);
    return { columns: [...t.columns, 'why'], data: t.data.map((r, i) => [...r, i < again.length ? 'again' : 'warning']) };
  }

  /** How many sales came from old stock, for the Summary page. */
  oldStock() { return this.st.lines && this.supply ? oldStock(this.st.lines, this.st.monthly, this.supply.receipts) : null; }

  analyst(b: { run?: boolean } = {}) {
    const ST = this.st, S: Seg = ST.S;
    const pts: unknown[][] = [];
    S.parts.forEach((m, i) => { if (S.demand_months[i] >= 2) pts.push([m, S.ADI[i], Math.max(S.CV2[i], 1e-3), S.pattern[i], S.description[i]]); });
    if (pts.length > 3000) { // reproducible random sample
      const rnd = rng(0);
      for (let i = pts.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [pts[i], pts[j]] = [pts[j], pts[i]]; }
      pts.length = 3000;
    }
    const sel: SelRow[] | null = ST.sel;
    const out: any = {
      summary: split(['pattern', 'parts', 'units', 'revenue', 'share_parts'], summary(S).map(r => [r.pattern, r.parts, r.units, r.revenue, r.share_parts])),
      points: split(['material', 'ADI', 'CV2', 'pattern', 'description'], pts),
      methods: sel ? split(['segment', 'method', 'alpha', 'score', 'default_method', 'default_score', 'parts', 'source'],
        sel.map(r => [r.segment, r.method, r.alpha, r.score, r.default_method, r.default_score, r.parts, r.source])) : null,
    };
    if (b.run && ST.caps.backtest) out.backtest = this.backtest();
    return out;
  }

  backtest() {
    const ST = this.st, M: Monthly = ST.monthly, caps: Caps = ST.caps, hold = caps.holdout, beta = ST.beta;
    const train = subsetMonthly(M, M.parts.map((_, i) => i), M.T - hold);
    const Str = segment(train, ST.master);
    const act: number[] = [];
    for (let i = 0; i < train.parts.length; i++) {
      let s = 0;
      for (let t = 0; t < train.T; t++) s += train.X[i * train.T + t];
      if (s > 0) act.push(i);
    }
    const pattern = act.map(i => Str.pattern[i]);
    const uc = Float64Array.from(act, i => (caps.has_cost ? (Number.isNaN(Str.unit_cost[i]) ? 1 : Str.unit_cost[i]) : 1));
    const trainAct = subsetMonthly(train, act), full = subsetMonthly(M, act);
    const selTr = selectMethods(trainAct, pattern, Math.min(hold, Math.max(3, train.T - 6)), beta);
    const pick = new Map(selTr.map(r => [r.segment, r.method]));
    const sets: Record<string, string[]> = {
      'Recommended methods': pattern.map(p => pick.get(p)!),
      'Thesis fixed map': pattern.map(p => DEFAULT_METHOD_MAP[p]),
      'Current rule (12-month average)': pattern.map(() => 'MA12'),
    };
    const sim = compare(full, uc, pattern, sets, { holdout: hold, alpha: 0.3, beta });
    const mae = backtestMae(full, pattern, hold, 0.2, beta);
    const pivot = (o: Record<string, Record<string, number>>) => {
      const segs = Object.keys(o).sort(cmpStr), cols = [...new Set(segs.flatMap(s => Object.keys(o[s])))].sort(cmpStr);
      return split(['segment', ...cols], segs.map(s => [s, ...cols.map(c => o[s][c] ?? null)]));
    };
    return { holdout: hold, fill: pivot(sim.fill), stock: pivot(sim.stock), mae: pivot(mae) };
  }
}

function toCsv(head: string[], rows: unknown[][]): string {
  const cell = (v: unknown) => csvCell(typeof v === 'number' ? Math.round(v * 100) / 100 : v);
  return [head.join(','), ...rows.map(r => r.map(cell).join(','))].join('\n') + '\n';
}

export function prepareInputs(seg: Seg, mu: Float64Array, sigma: Float64Array, phi: Float64Array, stock: Stock | null, p: Params, scope: number): Inp {
  const N = seg.parts.length;
  const parts = seg.parts.slice();
  const msl: number[] = [], inScope: boolean[] = [];
  for (let i = 0; i < N; i++) {
    msl.push(seg.new_part[i] ? Math.min(seg.msfd[i], p.tau) : seg.msld[i]);
    inScope.push(seg.msld[i] < scope);
  }
  const col = { mu: [...mu], sigma: [...sigma], unit_cost: [...seg.unit_cost], unit_margin: [...seg.unit_margin], msl, avg: [...seg.mean_monthly], phi: [...phi] };
  const slow = seg.movement.map(m => m !== 'Fast-moving');
  const att: Record<string, number[]> = {};
  let critical: boolean[] | undefined;
  if (stock) {
    const sIdx = new Map(stock.parts.map((q, i) => [q, i]));
    const known = new Set(parts);
    const extra = stock.parts.filter(q => !known.has(q)).sort(cmpStr);
    let maxMsld = -Infinity;
    for (let i = 0; i < N; i++) maxMsld = Math.max(maxMsld, seg.msld[i]);
    for (const q of extra) {
      parts.push(q);
      col.mu.push(0); col.sigma.push(0); col.unit_margin.push(0); msl.push(maxMsld); slow.push(true); col.avg.push(0); col.phi.push(0);
      col.unit_cost.push(stock.cols.unit_cost ? (stock.cols.unit_cost[sIdx.get(q)!] as number) : NaN);
      inScope.push(false);
    }
    for (const c of ['on_hand', 'on_order', 'lead_time', 'volume', 'pack_size', 'salvage_value']) {
      if (stock.cols[c]) att[c] = parts.map(q => { const k = sIdx.get(q); return k === undefined ? NaN : (stock.cols[c][k] as number); });
    }
    if (stock.cols.critical) critical = parts.map(q => { const k = sIdx.get(q); return k === undefined ? false : !!stock.cols.critical[k]; });
    if (stock.cols.unit_cost) parts.forEach((q, i) => {
      const k = sIdx.get(q);
      const v = k === undefined ? NaN : (stock.cols.unit_cost[k] as number);
      if (!Number.isNaN(v)) col.unit_cost[i] = v;
    });
    if (att.on_hand) parts.forEach((_, i) => { if (att.on_hand[i] > 0) inScope[i] = true; });
  }
  const keep = parts.map((_, i) => inScope[i] && (Number.isNaN(col.unit_cost[i]) ? 0 : col.unit_cost[i]) > 0);
  const pickF = (a: number[]) => Float64Array.from(a.filter((_, i) => keep[i]));
  const inp: Inp = {
    parts: parts.filter((_, i) => keep[i]), mu: pickF(col.mu), sigma: pickF(col.sigma), unit_cost: pickF(col.unit_cost),
    unit_margin: pickF(col.unit_margin), months_since_last: pickF(col.msl), slow: slow.filter((_, i) => keep[i]),
    avg_monthly: pickF(col.avg), phi: pickF(col.phi),
  };
  for (const [c, a] of Object.entries(att)) (inp as any)[c] = pickF(a);
  if (critical) inp.critical = critical.filter((_, i) => keep[i]);
  return inp;
}

export type { RawTable, Lines };
