# TQA Parts Stock Planner

Prepared for the Toyota Quezon Avenue parts team. Not an official Toyota product.

The planner reads Parts Retail Sales (PRS) data, puts parts into groups, forecasts each part,
and uses a MILP to select the stock level for each part. The first page gives the decisions:
which parts to stop stocking, keep less of, keep more of, or start stocking.

The planner is a static web page (`docs/`). All calculations run in the user's browser, in a
background script (Web Worker). Uploaded files do not leave the computer. There is no server and
nothing to install for users.

| Part | Folder | What it is |
|---|---|---|
| Website | `docs/` | The page (`index.html`), the planner engine (`engine.js`), the solver and the Excel reader (`vendor/`), and the fake demo data (`data/`). This folder is what GitHub Pages publishes. |
| Engine source | `engine/` | TypeScript source of `engine.js`, the build script and the parity test. |
| Python reference | `tqa/` | The original Python model. It is frozen and is used only to check that the TypeScript engine gives the same results. |

## Put the website on GitHub Pages

GitHub Pages can serve only the repository root or a `docs/` folder **at the root**, so make
`tqa_platform` the root of the repository: `docs/`, `engine/`, `tqa/` and the other files sit at the
top level, not inside a `tqa_platform/` folder.

1. Upload the contents of `tqa_platform/` (not the folder itself) to the repository. Keep the hidden
   file `docs/.nojekyll`. Delete the old `docs/py/` folder if it is still in the repository: the page
   does not use Python any more.
2. In GitHub, open **Settings > Pages**. Set **Source** to "Deploy from a branch", the branch to `main`
   and the folder to `/docs`. Save.
3. Wait one or two minutes, then open `https://<user>.github.io/<repository>/`.

The first visit downloads about 4.5 MB (mostly the solver, `vendor/highs.wasm`), all from the same
site. The page needs no outside download (no CDN), so company networks that block CDNs do not stop it.
The browser keeps the files, so later visits start in about a second. The Excel reader
(`vendor/xlsx.full.min.js`, 0.9 MB) loads only when a file is not a normal `.xlsx` (for example `.xls`).

To check the page on your computer, serve the folder (a page opened as a file cannot start a Web Worker):

```bash
cd docs
python -m http.server 8000      # then open http://localhost:8000
```

## Speed

Measured in Chrome with the two PRS files (149,152 lines, 11,774 parts, 22 months):

| Step | Old site (Python in the browser) | Now (measured) |
|---|---|---|
| First start | 20 to 60 s (about 40 MB download) | about 1 s (4.5 MB) |
| Read the two Excel files and make the plan | about 40 s or more (SheetJS alone took 27 s; Python 12 s on a desktop CPU, slower in the browser) | 4.7 s |
| Calculate the plan | 2.4 to 3.3 s on a desktop CPU, slower in the browser | 0.5 s |
| Test on past months (How it works) | 1.8 s on a desktop CPU, slower in the browser | under 1 s |

The page shows "Calculated in … s" under the decisions.

## Change the engine

You need Node.js 20 or newer.

```bash
cd engine
npm install
npm run build        # writes docs/engine.js and copies vendor/highs.wasm and vendor/xlsx.full.min.js
npm run typecheck
```

| File | What it holds |
|---|---|
| `src/worker.ts` | The Web Worker: messages from the page, file reading, progress text. |
| `src/xlsx_fast.ts` | Fast `.xlsx` reader (uses the browser's own unzip). Other formats go to SheetJS. |
| `src/engine.ts` | One planning session: load data, run the plan, the parts list, one part, the CSV, How it works. |
| `src/pipeline.ts` | Reads and cleans PRS tables, builds the part × month demand and the part master. |
| `src/segmentation.ts` | Part groups (ADI/CV², new and non-moving parts). |
| `src/forecasting.ts` | SES, Croston, SBA, TSB, MA12, method selection, residual σ, backtest MAE. |
| `src/stats.ts` | Poisson and negative binomial functions (same as SciPy). |
| `src/optimization.ts` | Candidate levels, cost model and the MILP (HiGHS solver, `highs` package). |
| `src/recommend.ts` | Turns the plan into decisions and plain-language reasons. |
| `src/simulation.ts` | Inventory replay for the test on past months. |
| `src/fleet.ts` | Fleet-customer weight (φ). |
| `src/util.ts` | CSV reader, date reader, rounding and other helpers. |

### Parity test against the Python reference

The test runs the TypeScript engine and the Python reference on the same files and compares every
part's new maximum, current level and decision, the headline, the rules and the test on past months.

```bash
python -m venv .venv && .venv/bin/pip install -r requirements.txt     # pandas 2.2, as the old site used
cd engine
PY=../.venv/bin/python npm run parity -- demo ../docs/data/demo_sales.csv --stock ../docs/data/demo_stock.csv --bt
PY=../.venv/bin/python npm run parity -- prs "/path/to/PRS 2025.xlsx" "/path/to/PRS 2026.xlsx" --bt
```

Result on 2026-12-04: identical plans for every part on the demo (with and without stock) and on the
PRS 2025, PRS 2026 and both files together (8,227 parts). Only the last decimal places of sums differ.

## Demo data

The demo data is invented. The part numbers start with `DEMO-`, every part name ends with "(demo)",
and the customers, prices and costs are made up. Its results say nothing about TQA. To make it again,
run `python tools/make_demo.py` (it writes `demo/` and `docs/data/`).

Do not add any real PRS export to the repository.

## Other files

| Path | What it holds |
|---|---|
| `tqa/` | Python reference model (pipeline, segmentation, forecasting, simulation, optimization, recommend, fleet). |
| `demo/` | Fake demo data (same files as `docs/data/`). |
| `tools/make_demo.py` | Makes the demo files again. Nothing in it comes from TQA data. |
| `MODEL_NOTES.md` | Model, approved edits and placeholder values. |

The technical documentation (data quirks, program limits, open questions for TQA) is in the Claude Doc
"TQA Parts Planner: technical documentation".
