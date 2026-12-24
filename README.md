# TQA Parts Planner

Prepared for the Toyota Quezon Avenue parts team. Not an official Toyota product.

The planner reads Parts Retail Sales (PRS) data, puts parts into groups, forecasts each part,
and uses a MILP to select the stock level for each part. The Stock decisions page gives the decisions:
which parts to stop stocking, keep less of, keep more of, or start stocking. The Clear page lists
the parts on the shelf that do not sell, the largest value first. For each part, management selects scrap, write off,
discount or keep, then prints one approval sheet or downloads the decisions. Parts that show use in the stock file, and
parts that first came in during the last 12 months, are not in the list. A count sheet lists the parts to count first.

The **Order** page has three lists: the fast-moving parts to order now with the quantity and the cost, the late orders to
follow up, and the parts that came in again but do not move. The first list also has the parts that the stock file shows
as used without a sales line. The Customer retention page follows each vehicle (VIN) on the workshop lines: who comes back for the next PMS, and who is due, late
or lost. It shows plates and models, not customer names. With an optional vehicle sales file, it also shows how
many sold vehicles came for their first service. The Forecast check page compares the forecast with real sales
(a test on past months, or a forecast saved in the browser after an earlier upload). The Summary prints on
one page.

The Stock decisions page has a **What if?** section: change the service target, the delivery time or a stock
budget and compare the result with the plan (the plan itself does not change), or draw the stock budget
against the share of parts ready. The **Sales mix** page shows the Pareto curve, the ABC-XYZ part classes,
gross profit by material group, and a margin check (parts sold below cost, low margin, high discount). The
Load data page has a **Data check** (repeated sheets, missing months, returns, cancelled lines, dates outside the
sheet month, sudden spikes, and amounts given per unit). The Customer retention page also estimates the
**parts for the coming PMS visits**.

A switch at the top selects the view. **Management** shows the Summary (the share of
stock value that does not move against the limit, the stock value for each service level, and the sales from old stock),
the stock decisions and the Clear page. **Parts team** shows the stock decisions, the full
parts list, and the Clear page.

The planner is a static web page (`docs/`). All calculations run in the user's browser, in a
background script (Web Worker). Uploaded files do not leave the computer. The user can select "Remember my files and settings" on the Load data page to keep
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
npm run deadcheck -- ../demo/demo_sales.csv --stock ../demo/demo_stock.csv   # prints the dead stock summary
```

| File | What it holds |
|---|---|
| `src/worker.ts` | The Web Worker: messages from the page, file reading, progress text. |
| `src/xlsx_fast.ts` | Fast `.xlsx` reader (uses the browser's own unzip). It does not read `.xls`. |
| `src/readers.ts` | Reads large Excel files with some helper workers at the same time. |
| `src/engine.ts` | One planning session: load data, run the plan, the parts list, one part, the CSV, How it works. |
| `src/pipeline.ts` | Reads and cleans PRS tables, builds the part × month demand and the part master. |
| `src/segmentation.ts` | Part groups (ADI/CV², new and non-moving parts). |
| `src/forecasting.ts` | SES, Croston, SBA, TSB, MA12, method selection, residual σ, backtest MAE. |
| `src/stats.ts` | Poisson and negative binomial functions (same as SciPy). |
| `src/optimization.ts` | Candidate levels, cost model and the MILP (HiGHS solver, `highs` package). |
| `src/recommend.ts` | Turns the plan into decisions and plain-language reasons. |
| `src/simulation.ts` | Inventory replay for the test on past months. |
| `src/fleet.ts` | Fleet-customer weight (φ). |
| `src/retention.ts` | Customer retention: vehicles (VIN) and PMS visits from the workshop lines, return rates, due and late list. |
| `src/forecastcheck.ts` | Forecast check: saved or test forecast against the sales of later months, parts that drifted. |
| `src/vehsales.ts` | Optional vehicle sales file (wholesale or releases): from sale to first service. |
| `src/classes.ts` | Sales mix: Pareto curve, ABC-XYZ classes, margin check. |
| `src/dataflags.ts` | Data check on the uploaded sales lines. |
| `src/supply.ts` | Purchase orders, goods receipts and the stock month file as SAP exports them: finds the file type from the column names, skips total rows, and reports missing months and old open orders. |
| `src/amounts.ts` | Finds exports where SRP and cost are per unit but the discount is per line (the TQA PRS export), and the pipeline then rebuilds the sale-line totals. Same rule in the Python reference. |
| `src/pmsparts.ts` | Parts for the coming PMS visits (vehicles due × return rate × parts per check-up). |
| `src/deadstock.ts` | Dead and slow stock: status per part, stock value, suggested action, vehicle models that leave the fleet. |
| `src/oldstock.ts` | Sales from old stock: how long before each sale the part last came in. |
| `src/util.ts` | CSV reader, date reader, rounding and other helpers. |

## Demo data

The demo data is invented. The part numbers start with `DEMO-`, every part name ends with "(demo)",
and the customers, prices and costs are made up. Its results say nothing about TQA. To make it again,
run `python tools/make_demo.py` (it writes `demo/` and `docs/data/`). `demo_vehicle_sales.csv` is a fake
vehicle sales file for the "From sale to first service" section. The demo sales also have the columns
Original SRP and Discount Amount, 8 parts with a high discount, and a few clearance lines sold below cost, so the
margin check has examples.

Do not add any real PRS export to the repository.

## Other files

| Path | What it holds |
|---|---|
| `demo/` | Fake demo data (same files as `docs/data/`). |
| `tools/make_demo.py` | Makes the demo files again. Nothing in it comes from TQA data. |
| `MODEL_NOTES.md` | Model, approved edits and placeholder values. |
