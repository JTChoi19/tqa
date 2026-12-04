"""Module 1 - Data pipeline.

Reads TQA Parts Retail Sales (PRS) workbooks (one sheet per month, SAP export),
harmonises the inconsistent column headers across sheets, cleans the lines and
produces:
  * `lines`   - one row per cleaned invoice line (canonical schema)
  * `monthly` - part x month demand matrix (units), zero-filled
  * `master`  - part master: description, group, unit cost, unit price, margin,
                last sale month, months since last sale, vehicle models served
"""
from __future__ import annotations

import re
from pathlib import Path

import numpy as np
import pandas as pd

try:
    from python_calamine import CalamineWorkbook
except ImportError:  # pragma: no cover
    CalamineWorkbook = None

# canonical name -> accepted header spellings (lower-cased, stripped)
ALIASES = {
    "invoice_date": ["invoice creation date", "invoice creation", "invoice date", "date", "sales date",
                     "transaction date", "posting date"],
    "period_col": ["period", "month", "year-month", "year_month"],
    "billing_date": ["billing date", "post billing date", "post bill", "document date"],
    "customer_code": ["customer code"],
    "customer_name": ["customer name", "customer"],
    "order_no": ["dbm order"],
    "billing_no": ["billing no."],
    "order_type": ["order type"],
    "order_desc": ["description"],
    "job_type": ["job type"],
    "job_desc": ["job description"],
    "material": ["material", "part number", "part no.", "part no", "part_no", "part_number", "partno",
                 "part code", "sku", "item code", "item no.", "material number"],
    "material_desc": ["material description", "part description", "part name", "item description",
                      "description of part"],
    "valuation_class": ["valuation class", "valuation"],
    "material_group": ["material group", "matl group"],
    "material_group_desc": ["material group desc.", "matl group description"],
    "qty": ["order quantity", "qty", "quantity", "units", "units sold", "qty sold", "quantity sold"],
    "srp": ["original srp"],
    "discount": ["discount amount"],
    "net_sales": ["srp less discount", "total amount (w/o vat)", "total amount (wo/vat)", "net sales",
                  "sales amount", "revenue", "amount"],
    "warranty": ["warranty charges"],
    "internal": ["internal charges"],
    "cost": ["purchased cost (w/o vat)", "purchase cost (w/out vat)", "total purchase cost", "cost",
             "total cost", "cost amount"],
    "cancel_flag": ["cancelled billing indicator"],
    "cancel_billing_no": ["cancellation billing no."],
    "model_text": ["model text 1", "model text", "vehicle model", "model"],
    "vin": ["vin"],
    "plate": ["lic. plate no.", "lic plate"],
    "km": ["km reading"],
    "status": ["order status description"],
}

NUMERIC = ["qty", "srp", "discount", "net_sales", "warranty", "internal", "cost", "km"]
MONTHS = {m: i for i, m in enumerate(
    ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"], 1)}


def _sheet_month(name: str, year: int | None):
    key = re.sub(r"[^A-Z]", "", name.upper())[:3]
    m = MONTHS.get(key)
    return pd.Period(year=year, month=m, freq="M") if (m and year) else None


def _harmonise(raw: pd.DataFrame) -> pd.DataFrame:
    cols = [str(c).strip().lower() for c in raw.columns]
    out = {}
    for canon, alts in ALIASES.items():
        for a in alts:  # first matching alias wins (order = priority)
            if a in cols:
                idx = cols.index(a)
                out[canon] = raw.iloc[:, idx]
                break
    # 2025 FEB-style exports: three unnamed "Cancellation" columns
    # (billing no., date, indicator) -> the third is the cancelled indicator.
    if "cancel_flag" not in out:
        hits = [i for i, c in enumerate(cols) if c == "cancellation"]
        if len(hits) >= 3:
            out["cancel_flag"] = raw.iloc[:, hits[2]]
    if "customer_name" not in out and "" in cols:
        out["customer_name"] = raw.iloc[:, cols.index("")]
    df = pd.DataFrame(out)
    # Shifted trailing columns (seen in 2025 FEB): text fields that actually hold
    # dates or document numbers are blanked rather than trusted.
    for c in ("model_text", "material_group_desc"):
        if c in df and df[c].notna().any():
            v = df[c].dropna().astype(str).str.strip()
            v = v[v != ""]
            if len(v) and (v.str.match(r"^\d{4}-\d{2}-\d{2}") | v.str.match(r"^[A-Z0-9]{10}$")).mean() > 0.5:
                df[c] = np.nan
    for c in ALIASES:
        if c not in df:
            df[c] = np.nan
    return df


def read_workbook(path: str | Path, year: int | None = None) -> pd.DataFrame:
    """Read every monthly sheet of a PRS workbook into the canonical schema."""
    path = Path(path)
    if year is None:
        m = re.search(r"(20\d\d)", path.name)
        year = int(m.group(1)) if m else None
    frames = []
    if CalamineWorkbook is not None:
        wb = CalamineWorkbook.from_path(str(path))
        sheets = [(s, wb.get_sheet_by_name(s).to_python()) for s in wb.sheet_names]
        sheets = [(s, pd.DataFrame(r[1:], columns=r[0])) for s, r in sheets if len(r) > 1]
    else:
        sheets = [(s, d) for s, d in pd.read_excel(path, sheet_name=None).items() if len(d)]
    for sheet, raw in sheets:
        df = _harmonise(raw)
        df["source_file"] = path.name
        df["source_sheet"] = sheet
        df["sheet_period"] = _sheet_month(sheet, year)
        frames.append(df)
    return pd.concat(frames, ignore_index=True) if frames else pd.DataFrame()


MATERIAL_ALIASES = set(ALIASES["material"])
REQUIRED_HELP = ("Each file needs a part number column (for example 'Material' or 'Part Number') and a "
                 "quantity column (for example 'Order Quantity' or 'Qty'). Each line also needs a date "
                 "column, or the sheet name must be a month (for example 'JAN').")


def header_row(rows: pd.DataFrame, look: int = 15) -> int | None:
    """Index of the first row (of the first `look`) that holds a part-number header."""
    for i in range(min(look, len(rows))):
        cells = {str(c).strip().lower() for c in rows.iloc[i].tolist()}
        if cells & MATERIAL_ALIASES:
            return i
    return None


def read_table(rows: pd.DataFrame, file: str, sheet: str = "") -> tuple[pd.DataFrame | None, str]:
    """Turn one raw sheet/CSV (no header applied, all text) into the canonical schema.
    Returns (frame or None, message)."""
    rows = rows.dropna(how="all")
    if rows.empty:
        return None, f"{file} {sheet}: empty, skipped"
    h = header_row(rows)
    if h is None:
        return None, f"{file} {sheet}: no part-number column found, skipped"
    raw = rows.iloc[h + 1:].copy()
    raw.columns = [("" if pd.isna(c) else str(c)) for c in rows.iloc[h].tolist()]
    df = _harmonise(raw)
    if df["qty"].isna().all():
        return None, f"{file} {sheet}: no quantity column found, skipped"
    df["source_file"], df["source_sheet"] = file, sheet
    dates = pd.to_datetime(df["invoice_date"], errors="coerce", format="mixed")
    if dates.isna().all() and df["billing_date"].notna().any():
        dates = pd.to_datetime(df["billing_date"], errors="coerce", format="mixed")
    m = MONTHS.get(re.sub(r"[^A-Z]", "", str(sheet).upper())[:3])
    year = None
    if dates.notna().any():
        year = int(dates.dt.year.mode().iat[0])
    else:
        ym = re.search(r"(20\d\d)", f"{file} {sheet}")
        year = int(ym.group(1)) if ym else None
    df["sheet_period"] = pd.Period(year=year, month=m, freq="M") if (m and year) else None
    if df["period_col"].notna().any():
        per = pd.to_datetime(df["period_col"].astype(str), errors="coerce", format="mixed").dt.to_period("M")
        df["sheet_period"] = per
    return df, f"{file} {sheet}: {len(df):,} lines read"


def build_from_tables(tables: list[tuple[str, str, pd.DataFrame]], impute_missing: bool = True) -> dict:
    """tables = [(file, sheet, raw rows without header)]. Same output as build(), plus a log."""
    frames, log = [], []
    for file, sheet, rows in tables:
        df, msg = read_table(rows, file, sheet)
        log.append(msg)
        if df is not None:
            frames.append(df)
    if not frames:
        raise ValueError("No usable sales lines. " + REQUIRED_HELP)
    raw = pd.concat(frames, ignore_index=True)
    lines, audit = clean_lines(raw)
    if lines.empty:
        raise ValueError("No sales lines with a valid month. " + REQUIRED_HELP)
    monthly, missing = monthly_demand(lines, impute_missing=impute_missing)
    master = part_master(lines, monthly)
    audit.update(missing_months=[str(p) for p in missing], missing_months_imputed=bool(impute_missing and missing),
                 parts=int(monthly.shape[0]), months=[str(p) for p in monthly.columns], read_log=log)
    caps = capabilities(lines, monthly)
    if not caps["has_cost"]:
        master[["unit_cost", "unit_margin"]] = np.nan
    if not caps["has_price"]:
        master["unit_price"] = np.nan
    return {"lines": lines, "monthly": monthly, "master": master, "audit": audit, "capabilities": caps}


def capabilities(lines: pd.DataFrame, monthly: pd.DataFrame) -> dict:
    """What the uploaded data can support. The app switches features on/off from this."""
    n = monthly.shape[1]
    has_cost = bool((lines["cost"].abs() > 0).mean() > 0.2)
    has_price = bool((lines["revenue"].abs() > 0).mean() > 0.2)
    return {
        "months": n,
        "has_cost": has_cost, "has_price": has_price,
        "has_customer": bool(lines["customer_name"].notna().mean() > 0.5),
        "has_vehicle": bool((lines["vehicle_model"] != "").mean() > 0.2),
        "segmentation": n >= 3,
        "forecast_selection": n >= 9,         # needs a holdout of >= 3 months and >= 6 to train
        "backtest": n >= 9,
        "full_backtest": n >= 13,
        "optimisation": n >= 3,
        "holdout": int(min(6, max(3, n // 4))) if n >= 9 else 0,
    }


def clean_lines(df: pd.DataFrame) -> tuple[pd.DataFrame, dict]:
    """Clean raw lines. Returns (lines, audit dict of what was dropped/kept)."""
    audit = {"raw_lines": len(df)}
    df = df.copy()
    for c in NUMERIC:
        col = df[c]
        if col.dtype == object:
            col = col.astype(str).str.replace(",", "", regex=False).str.strip()
        df[c] = pd.to_numeric(col, errors="coerce")
    df["material"] = df["material"].astype(str).str.strip()
    df = df[df["material"].ne("") & df["material"].ne("nan") & df["material"].ne("None")]
    audit["after_blank_material"] = len(df)

    df["date"] = pd.to_datetime(df["invoice_date"], errors="coerce", format="mixed")
    df["date"] = df["date"].fillna(pd.to_datetime(df["billing_date"], errors="coerce", format="mixed"))

    # Duplicate-sheet check: a sheet whose invoice dates fall mostly in a month
    # that another sheet already covers is a copy/paste error (e.g. 2025 APRIL = MARCH).
    audit["duplicate_sheets_removed"] = []
    key = df["source_file"] + "|" + df["source_sheet"].astype(str)
    dom = df.groupby(key)["date"].agg(lambda s: s.dt.to_period("M").mode().iat[0] if s.notna().any() else None)
    labelled = df.groupby(key)["sheet_period"].first()
    for k in dom.index:
        d, lab = dom[k], labelled[k]
        if d is not None and lab is not None and pd.notna(lab) and d != lab and (labelled == d).any():
            audit["duplicate_sheets_removed"].append(f"{k} (dates are {d}, already covered)")
            df = df[key != k]
            key = key[key != k]
    # period: date if consistent with sheet, else sheet month
    per = df["date"].dt.to_period("M")
    df["period"] = df["sheet_period"].where(df["sheet_period"].notna(), per)
    df["period"] = df["period"].fillna(per)
    df = df[df["period"].notna()]

    cancelled = df["cancel_flag"].astype(str).str.strip().str.upper().eq("X")
    audit["cancelled_lines_removed"] = int(cancelled.sum())
    df = df[~cancelled]

    df["qty"] = df["qty"].fillna(0)
    audit["return_lines (negative qty, netted)"] = int((df["qty"] < 0).sum())
    df["is_return"] = df["qty"] < 0
    # a cost column that holds totals vs unit costs cannot be told apart in a generic CSV;
    # SAP PRS holds line totals, which is what the master assumes
    for c in ["net_sales", "cost", "warranty", "internal"]:
        df[c] = df[c].fillna(0)
    # revenue actually recognised on the line (customer + warranty + internal)
    df["revenue"] = df["net_sales"]
    df["vehicle_model"] = df["model_text"].fillna("").astype(str).str.strip().replace({"nan": "", "None": ""})
    df["vehicle_family"] = df["vehicle_model"].map(lambda v: v.split()[0].upper() if isinstance(v, str) and v.split() else "")
    audit["clean_lines"] = len(df)
    keep = ["period", "date", "material", "material_desc", "material_group_desc",
            "valuation_class", "order_type", "order_desc", "job_type", "qty", "is_return",
            "revenue", "cost", "warranty", "internal", "customer_code", "customer_name",
            "vehicle_model", "vehicle_family", "vin", "source_file", "source_sheet"]
    return df[keep].reset_index(drop=True), audit


def monthly_demand(lines: pd.DataFrame, periods: pd.PeriodIndex | None = None,
                   impute_missing: bool = True) -> tuple[pd.DataFrame, list]:
    """Part x month net demand (units). Negative months (net returns) clipped to 0.

    Months with no data at all (e.g. a removed duplicate sheet) are filled with
    the mean of the neighbouring months (rounded) when `impute_missing`.
    Returns (matrix, list of imputed periods).
    """
    g = lines.groupby(["material", "period"])["qty"].sum().unstack(fill_value=0)
    if periods is None:
        periods = pd.period_range(lines["period"].min(), lines["period"].max(), freq="M")
    present = set(lines["period"].unique())
    missing = [p for p in periods if p not in present]
    g = g.reindex(columns=periods, fill_value=0).clip(lower=0).astype(float)
    if impute_missing:
        for p in missing:
            i = list(periods).index(p)
            nb = [periods[j] for j in (i - 1, i + 1) if 0 <= j < len(periods) and periods[j] not in missing]
            if nb:
                g[p] = g[nb].mean(axis=1).round()
    return g, missing


def part_master(lines: pd.DataFrame, monthly: pd.DataFrame) -> pd.DataFrame:
    sales = lines[~lines["is_return"] & (lines["qty"] > 0)]
    agg = sales.groupby("material").agg(
        description=("material_desc", lambda s: s.dropna().astype(str).mode().iat[0] if s.notna().any() else ""),
        group=("material_group_desc", lambda s: s.dropna().astype(str).mode().iat[0] if s.notna().any() else ""),
        units=("qty", "sum"),
        revenue=("revenue", "sum"),
        cost_total=("cost", "sum"),
        lines=("qty", "size"),
        customers=("customer_code", "nunique"),
        last_sale=("period", "max"),
        first_sale=("period", "min"),
    )
    agg["unit_cost"] = (agg["cost_total"] / agg["units"]).replace([np.inf, -np.inf], np.nan)
    agg["unit_price"] = (agg["revenue"] / agg["units"]).replace([np.inf, -np.inf], np.nan)
    # zero-priced (warranty/FOC) lines understate price: fall back to cost
    agg["unit_price"] = agg["unit_price"].where(agg["unit_price"] > 0, agg["unit_cost"])
    agg["unit_margin"] = (agg["unit_price"] - agg["unit_cost"]).clip(lower=0)
    end = monthly.columns.max()
    agg["months_since_last_sale"] = agg["last_sale"].apply(lambda p: (end - p).n if pd.notna(p) else np.nan)
    fam = (sales[sales["vehicle_family"] != ""].groupby(["material", "vehicle_family"]).size()
           .reset_index(name="n").sort_values("n", ascending=False)
           .groupby("material").head(3).groupby("material")["vehicle_family"].agg(", ".join))
    agg["top_vehicle_families"] = fam
    agg = agg.reindex(monthly.index)
    return agg


def build(paths: list[str | Path], impute_missing: bool = True) -> dict:
    raw = pd.concat([read_workbook(p) for p in paths], ignore_index=True)
    lines, audit = clean_lines(raw)
    monthly, missing = monthly_demand(lines, impute_missing=impute_missing)
    audit["missing_months"] = [str(p) for p in missing]
    audit["missing_months_imputed"] = bool(impute_missing and missing)
    master = part_master(lines, monthly)
    audit["parts"] = int(monthly.shape[0])
    audit["months"] = [str(p) for p in monthly.columns]
    return {"lines": lines, "monthly": monthly, "master": master, "audit": audit}
