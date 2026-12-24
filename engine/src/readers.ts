// Read several Excel files at the same time. Each helper worker reads some of the sheets of every file, because
// one sheet takes about the same time as the next. The cell text comes back packed (each different text once, plus
// a number for each cell), which is much faster to pass between workers than millions of separate texts.
import type { RawTable } from './pipeline';
import { readXlsx } from './xlsx_fast';

declare const self: any;
export type InFile = { name: string; data: ArrayBuffer };
export type Packed = { file: string; sheet: string; order: number; rows: number; cols: number; text: string[]; cells: Int32Array };

export function pack(t: RawTable, order: number): Packed {
  const R = t.rows.length, W = R ? t.rows[0].length : 0;
  const cells = new Int32Array(R * W), text: string[] = [], ids = new Map<string, number>();
  let p = 0;
  for (const row of t.rows) for (let c = 0; c < W; c++, p++) {
    const v = row[c];
    if (v == null) continue; // 0 = blank cell
    let id = ids.get(v);
    if (id === undefined) { text.push(v); id = text.length; ids.set(v, id); }
    cells[p] = id;
  }
  return { file: t.file, sheet: t.sheet, order, rows: R, cols: W, text, cells };
}

export function unpack(p: Packed): RawTable {
  const rows: (string | null)[][] = new Array(p.rows);
  let k = 0;
  for (let r = 0; r < p.rows; r++) {
    const row: (string | null)[] = new Array(p.cols);
    for (let c = 0; c < p.cols; c++) { const id = p.cells[k++]; row[c] = id ? p.text[id - 1] : null; }
    rows[r] = row;
  }
  return { file: p.file, sheet: p.sheet, rows };
}

/** The helper side: read the sheets with number k, k + n, k + 2n, ... of each file. */
export function serveReader() {
  self.onmessage = async (e: MessageEvent) => {
    const { files, k, n } = e.data as { files: InFile[]; k: number; n: number };
    try {
      for (let f = 0; f < files.length; f++) {
        const out = await readXlsx(files[f].name, files[f].data, text => self.postMessage({ progress: text }), { k, n });
        for (const t of out) { const p = pack(t, t.order!); self.postMessage({ f, table: p }, [p.cells.buffer]); }
      }
      self.postMessage({ done: true });
    } catch (err: any) { self.postMessage({ error: String(err?.message || err) }); }
  };
}

/** Tables of each file, in sheet order. Throws if a helper cannot start or cannot read a file. */
export async function readParallel(files: InFile[], helpers: number, progress: (t: string) => void): Promise<RawTable[][]> {
  const got: Packed[][] = files.map(() => []);
  const pool: Worker[] = [];
  try {
    await Promise.all(Array.from({ length: helpers }, (_, k) => new Promise<void>((resolve, reject) => {
      const w = new Worker(self.location.href, { type: 'module', name: 'reader' });
      pool.push(w);
      w.onerror = e => { e.preventDefault(); reject(new Error(e.message || 'the reader did not start')); };
      w.onmessage = e => {
        const m = e.data;
        if (m.progress) progress(m.progress);
        else if (m.table) got[m.f].push(m.table);
        else if (m.error) reject(new Error(m.error));
        else if (m.done) resolve();
      };
      w.postMessage({ files, k, n: helpers });
    })));
  } finally { for (const w of pool) w.terminate(); }
  return got.map(list => list.sort((a, b) => a.order - b.order).map(unpack));
}
