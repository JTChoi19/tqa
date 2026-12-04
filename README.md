# TQA Parts Stock Planner

Prepared for the Toyota Quezon Avenue parts team. Not an official Toyota product.

The planner reads Parts Retail Sales (PRS) data, puts parts into groups, forecasts each part,
and uses a MILP to select the stock level for each part. The first page gives the decisions:
which parts to stop stocking, keep less of, keep more of, or start stocking.

There are two front ends. Both use the modules in `tqa/` and give the same results.

| Front end | Where | Use it when |
|---|---|---|
| Streamlit app | `app.py` (this folder) | You want to run it on your computer or on a server. |
| Browser artifact | `web/` (published as a Claude artifact) | You want to open it with no set-up. |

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
   `requirements.txt` and `.streamlit/config.toml`. You do not need `web/`, `legacy/` or `tools/`.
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

## Demo data

The demo data is invented. The part numbers start with `DEMO-`, every part name ends with "(demo)",
and the customers, prices and costs are made up. Its results say nothing about TQA. To make it again, run
`python tools/make_demo.py`.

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
| `web/` | Browser artifact source (Pyodide). It holds the same demo files in `web/data/`. |
| `legacy/app_v1.py` | The first analyst app. It is kept for reference and is not maintained. |
| `MODEL_NOTES.md` | Model, approved edits and placeholder values. |

The technical documentation (data quirks, program limits, open questions for TQA) is in the Claude Doc
"TQA Parts Planner: technical documentation".
