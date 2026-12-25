# TQA Parts Planner

Prepared for the Toyota Quezon Avenue parts team. Not an official Toyota product.

The planner reads the sales, stock, order and receipt files that SAP exports. It counts the customer requests
of each part to select the stock level. The page has five parts:

- **Summary** (management): the share of the stock value that does not move against the TMP limit, with one bar for each
  stock month file (only the totals are kept, and only with "Remember my files and settings"), an early warning for parts
  that are about to stop moving, the stock value for
  each choice of stock money, and the sales that came from old stock. It prints on one page.
- **Clear** (management): the parts on the shelf that do not sell, in three groups by the age of the last sale or receipt.
  Each group has one suggested action (scrap or write off, discount, or keep 6 more months) and one approval. "Sold later" shows how
  many parts like these sold again in a test on past months. Hold back a part, or paste a list of parts to hold back. Print
  a one-page approval sheet, or download the full part list. Parts that show use in the stock file, and parts that first
  came in during the last 12 months, are not in a group. Parts from a new stock file need a new approval.
- **Order** (parts team): one order list that is ready to download, with the fast-moving parts to order now. The top of
  the page says how many order lines are late. The page cuts very large quantities, and it asks what to do with parts that
  are possibly bought for each job. A budget adds parts that sell sometimes and have an empty shelf. Two smaller lists have the late orders to follow up, and the parts not to
  order again: they came in again but do not move, or they have an early warning.
- **Count** (parts team): 25 parts to count each day (a setting). Type the units on the shelf, then see the SAP number and the
  difference. Skip parts that you cannot count today. Download the counts to correct SAP. The Clear and Order pages show the counts that differ from SAP.
- **Method** (analysts): how the planner works, the test of the forecast methods, the part classes and groups, the full stock
  plan and the old open orders as files, seven settings, and the fixed values that the planner uses.

**Files** in the header opens the page to load data: one drop area for the four SAP exports, then the page shows the
result. New sales files replace the old ones; the other files add to them. It also has a data check (repeated sheets, missing months, returns,
cancelled lines, dates outside the sheet month, sudden spikes, and amounts given per unit). **Find a part** in the header
opens the sales history and the decision of one part. The page opens on the last used page.

The planner is a static web page (`docs/`). All calculations run in the user's browser, in a
background script (Web Worker). Uploaded files do not leave the computer. The user can select "Remember my files and settings" on the Files page to keep
them in the browser (IndexedDB); this is off by default. There is no server and
nothing to install for users.

| Part | Folder | What it is |
|---|---|---|
| Website | `docs/` | The page (`index.html`), the planner engine (`engine.js`), the solver (`vendor/`), the Noto Sans font files (`fonts/`, open licence in `OFL.txt`), and the fake demo data (`data/`). This folder is what GitHub Pages publishes. |
| Engine source | `engine/` | TypeScript source of `engine.js`, the build script and the parity test. |

## Put the website on GitHub Pages

GitHub Pages can serve only the repository root or a `docs/` folder **at the root**, so make
`tqa_platform` the root of the repository: `docs/`, `engine/`, `tqa/` and the other files sit at the
top level, not inside a `tqa_platform/` folder.

1. Upload the contents of `tqa_platform/` (not the folder itself) to the repository. Keep the hidden
   file `docs/.nojekyll`.
2. In GitHub, open **Settings > Pages**. Set **Source** to "Deploy from a branch", the branch to `main`
   and the folder to `/docs`. Save.
3. Wait one or two minutes, then open `https://<user>.github.io/<repository>/`.

The first visit downloads about 4.5 MB (mostly the solver, `vendor/highs.wasm`), all from the same
site. The page needs no outside download (no CDN), so company networks that block CDNs do not stop it.
The browser keeps the files, so later visits start in about a second.

To check the page on your computer, serve the folder (a page opened as a file cannot start a Web Worker):

```bash
cd docs
python -m http.server 8000      # then open http://localhost:8000
```

## Change the engine

You need Node.js 20 or newer.

```bash
cd engine
npm install
npm run build        # writes docs/engine.js and copies vendor/highs.wasm
npm run typecheck
npm run supplycheck  # checks the orders, receipts and stock file reader on the demo files
npm run safetycheck  # checks damaged Excel files, and formulas in the CSV files
npm run deadcheck -- ../demo/demo_sales.csv --stock ../demo/demo_stock.csv   # prints the dead stock summary
```

| File | What it holds |
|---|---|
| `src/worker.ts` | The Web Worker: messages from the page, file reading, progress text. |
| `src/xlsx_fast.ts` | Fast `.xlsx` reader (uses the browser's own unzip). It does not read `.xls`. |
| `src/readers.ts` | Reads large Excel files with some helper workers at the same time. |
| `src/engine.ts` | One planning session: load data, run the plan, find a part, one part, the CSV files, the Method page. |
| `src/pipeline.ts` | Reads and cleans PRS tables, builds the part × month demand and the part master. |
| `src/segmentation.ts` | Part groups (ADI/CV², new and non-moving parts). |
| `src/forecasting.ts` | SES, Croston, SBA, TSB, MA12, method selection, residual σ, backtest MAE. |
| `src/stats.ts` | Poisson and negative binomial functions (same as SciPy). |
| `src/requests.ts` | Customer requests of each part, and the candidate levels with the requests that they serve. |
| `src/optimization.ts` | The MILP that selects the levels (HiGHS solver, `highs` package), and the cost model of the thesis. |
| `src/recommend.ts` | Turns the plan into decisions and plain-language reasons. |
| `src/simulation.ts` | Inventory replay for the test of the forecast methods. |
| `src/fleet.ts` | Fleet-customer weight (φ). |
| `src/classes.ts` | Part classes (ABC-XYZ) for the Method page. |
| `src/dataflags.ts` | Data check on the uploaded sales lines. |
| `src/supply.ts` | Purchase orders, goods receipts and the stock month file as SAP exports them: finds the file type from the column names, skips total rows, and reports missing months and old open orders. |
| `src/amounts.ts` | Finds exports where SRP and cost are per unit but the discount is per line (the TQA PRS export), and the pipeline then rebuilds the sale-line totals. Same rule in the Python reference. |
| `src/deadstock.ts` | Dead and slow stock: status per part, stock value, suggested action, vehicle models that leave the fleet. |
| `src/oldstock.ts` | Sales from old stock: how long before each sale the part last came in. |
| `src/util.ts` | CSV reader, date reader, rounding and other helpers. |

## Demo data

The demo data is invented. The part numbers start with `DEMO-`, every part name ends with "(demo)",
and the customers, prices and costs are made up. Its results say nothing about TQA. To make it again,
run `python tools/make_demo.py` (it writes `demo/` and `docs/data/`). `demo_vehicle_sales.csv` and `demo_stock.csv`
are only in `demo/`: the checks use them.

Do not add any real PRS export to the repository.

## Other files

| Path | What it holds |
|---|---|
| `demo/` | Fake demo data. `docs/data/` has a copy of the files that the page uses. |
| `tools/make_demo.py` | Makes the demo files again. Nothing in it comes from TQA data. |
| `MODEL_NOTES.md` | Model, approved edits and placeholder values. |
