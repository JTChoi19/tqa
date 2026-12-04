# TQA Parts Stock Planner

Prepared for the Toyota Quezon Avenue parts team. Not an official Toyota product.

The planner reads Parts Retail Sales (PRS) data, puts parts into groups, forecasts each part,
and uses a MILP to select the stock level for each part. The first page gives the decisions:
which parts to stop stocking, keep less of, keep more of, or start stocking.

There are two front ends. Both use the modules in `tqa/` and give the same results.

| Front end | Where | Use it when |
|---|---|---|
| Streamlit app | `app.py` (this folder) | You want to run it on your computer or on a server. |
| Browser version | `docs/` (GitHub Pages, and published as a Claude artifact) | You want to open it with no set-up. |

## Run on your computer

You need Python 3.10 or newer.

```bash
cd tqa_platform
python -m venv .venv
source .venv/bin/activate          # Windows: .venv\Scripts\activate
pip install -r requirements.txt
streamlit run app.py
```

The app opens at http://localhost:8501 with no data loaded. Upload your files, or select
**Try the demo data** to see how it works. The plan takes about 5 seconds to calculate.

To use your own data, open **Load data** and upload the PRS files (Excel or CSV). You can also
upload a stock-on-hand CSV to get an order list and a clear-out list. The page shows the
necessary columns and has a template for the stock file.

Options:

- `TQA_DEMO_DIR`: folder with the demo files (`demo_sales.csv`, `demo_stock.csv`). The default is `demo/`.
- `.streamlit/config.toml`: theme colours and the upload limit (200 MB for each file).

## Deploy on Streamlit Community Cloud

The app and the repository hold no TQA data. Sales and stock files that users upload stay in the
server's memory for that session only and are not saved. A public repository is therefore safe. If you
still want to limit who can open the app, use step 6.

1. Put the `tqa_platform` folder in a GitHub repository. Include `app.py`, `tqa/`, `demo/`,
   `requirements.txt` and `.streamlit/config.toml`. You do not need `docs/`, `legacy/` or `tools/` for the Streamlit app.
   Do not add any real PRS export to the repository.
2. Go to https://share.streamlit.io and sign in with GitHub. If the repository is private, give Streamlit
   access to private repositories when it asks.
3. Select **Create app**, then **Deploy a public app from GitHub**.
4. Select the repository and the branch. For **Main file path**, enter `app.py`
   (or `tqa_platform/app.py` if the folder is not at the root of the repository).
5. Open **Advanced settings** and select Python 3.12. You do not need secrets. Select **Deploy**.
   The first build installs the packages and takes a few minutes.
6. Optional: in the app, open **Share**. Select "Only specific people can view this app" and add the
   email addresses of the TQA team.

After a push to the branch, the app updates by itself. Apps on Community Cloud go to sleep when nobody
uses them; the first visit after that takes about a minute. Community Cloud has limited memory, so very
large uploads (for example many years of PRS files at once) can fail. Use CSV files or a smaller date
range if this happens.

## Put the browser version on GitHub Pages

The browser version (`docs/`) is a static site. It needs no server. GitHub Pages can serve only the
repository root or a `docs/` folder **at the root**, so make `tqa_platform` the root of the repository:
`app.py`, `docs/`, `tqa/` and the other files sit at the top level, not inside a `tqa_platform/` folder.

1. Upload the contents of `tqa_platform/` (not the folder itself) to the repository. Keep the hidden file
   `docs/.nojekyll`. It tells GitHub Pages to publish every file. (The page also works without it.)
2. In GitHub, open **Settings > Pages**. Set **Source** to "Deploy from a branch", the branch to `main`
   and the folder to `/docs`. Save.
3. Wait one or two minutes, then open `https://<user>.github.io/<repository>/`.

The same repository can also run the Streamlit app (main file path `app.py`).

The first visit downloads the Python engine (about 40 MB from cdn.jsdelivr.net) and takes 20 to 60
seconds. If the page says "The calculator could not start", it names the step that failed and the reason.
A company network that blocks cdn.jsdelivr.net stops the engine; try another network.

## Demo data

The demo data is invented. The part numbers start with `DEMO-`, every part name ends with "(demo)",
and the customers, prices and costs are made up. Its results say nothing about TQA. To make it again, run
`python tools/make_demo.py` (it writes `demo/` and `docs/data/`).

## Files

| Path | What it holds |
|---|---|
| `app.py` | Streamlit app: Decisions, Parts list, Load data, Settings, How it works. |
| `tqa/service.py` | One planning session: load data, run the plan, answer each page. |
| `tqa/pipeline.py` | Reads and cleans PRS files, builds the part × month demand. |
| `tqa/segmentation.py` | Part groups (ADI/CV², ABC, new and non-moving parts). |
| `tqa/forecasting.py` | SES, Croston, SBA, TSB, method selection and backtest. |
| `tqa/simulation.py` | Inventory replay for the backtest. |
| `tqa/optimization.py` | Cost model and MILP (HiGHS through SciPy). |
| `tqa/recommend.py` | Turns the MILP plan into decisions and plain-language reasons. |
| `tqa/fleet.py` | Fleet-customer weight (φ). |
| `demo/` | Fake demo data: 160 invented parts (DEMO-0001 to DEMO-0160), 18 months of invented sales, and a stock file. |
| `tools/make_demo.py` | Makes the demo files again. Nothing in it comes from TQA data. |
| `docs/` | Browser version (Pyodide), ready for GitHub Pages. `docs/py/tqa/` is a copy of `tqa/`, and `docs/data/` holds the same demo files. After a change to `tqa/`, copy it to `docs/py/tqa/`. |
| `legacy/app_v1.py` | The first analyst app. It is kept for reference and is not maintained. |
| `MODEL_NOTES.md` | Model, approved edits and placeholder values. |

The technical documentation (data quirks, program limits, open questions for TQA) is in the Claude Doc
"TQA Parts Planner: technical documentation".
