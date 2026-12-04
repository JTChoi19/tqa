"""Module 2 - Automatic SKU segmentation.

Implements the demand-pattern classification used in the thesis:
  * ADI  - average inter-demand interval  (periods / periods with demand)
  * CV^2 - squared coefficient of variation of the non-zero demand sizes
  Syntetos & Boylan (2005) cut-offs: ADI = 1.32, CV^2 = 0.49 ->
  Smooth, Erratic, Intermittent, Lumpy (a.k.a. irregular).

Also adds the operational classes TQA/TMP work with:
  * Movement class - Fast / Slow / Non-moving (from recency and frequency)
  * New-part flag  - first sale is recent, so a "non-moving" flag would be false
                     (thesis root cause #2, e.g. bZ4X parts)
  * ABC class      - by revenue share (Pareto)
and the forecasting method assigned to each segment.
"""
from __future__ import annotations

import warnings

import numpy as np
import pandas as pd

ADI_CUT = 1.32
CV2_CUT = 0.49

DEFAULT_METHOD_MAP = {
    "Smooth": "SES",
    "Erratic": "SES",
    "Intermittent": "SBA",
    "Lumpy": "TSB",
    "Sparse": "TSB",   # fewer than 2 demand occurrences: CV^2 undefined
}


def demand_stats(monthly: pd.DataFrame) -> pd.DataFrame:
    """ADI / CV^2 and frequency stats per part from a part x month matrix."""
    x = monthly.to_numpy(dtype=float)
    n = x.shape[1]
    nz = x > 0
    n_nz = nz.sum(axis=1)
    with np.errstate(divide="ignore", invalid="ignore"), warnings.catch_warnings():
        warnings.simplefilter("ignore", RuntimeWarning)
        adi = np.where(n_nz > 0, n / n_nz, np.inf)
        sizes = np.where(nz, x, np.nan)
        mean_nz = np.nanmean(sizes, axis=1)
        std_nz = np.nanstd(sizes, axis=1, ddof=0)
        cv2 = np.where(n_nz >= 2, (std_nz / mean_nz) ** 2, np.nan)
    # position (index) of last and first non-zero month
    last = np.where(n_nz > 0, n - 1 - np.argmax(nz[:, ::-1], axis=1), -1)
    first = np.where(n_nz > 0, np.argmax(nz, axis=1), -1)
    return pd.DataFrame({
        "demand_months": n_nz,
        "total_units": x.sum(axis=1),
        "mean_monthly": x.mean(axis=1),
        "std_monthly": x.std(axis=1, ddof=0),
        "mean_nonzero": mean_nz,
        "ADI": adi,
        "CV2": cv2,
        "months_since_last_demand": np.where(last >= 0, n - 1 - last, n),
        "months_since_first_demand": np.where(first >= 0, n - 1 - first, n),
    }, index=monthly.index)


def classify_pattern(adi, cv2, n_nz, adi_cut=ADI_CUT, cv2_cut=CV2_CUT):
    adi, cv2, n_nz = map(np.asarray, (adi, cv2, n_nz))
    out = np.where(adi < adi_cut,
                   np.where(cv2 < cv2_cut, "Smooth", "Erratic"),
                   np.where(cv2 < cv2_cut, "Intermittent", "Lumpy"))
    out = np.where(n_nz < 2, "Sparse", out)
    return out


def abc_class(revenue: pd.Series, a=0.8, b=0.95) -> pd.Series:
    r = revenue.fillna(0).clip(lower=0).sort_values(ascending=False)
    share = r.cumsum() / max(r.sum(), 1e-9)
    cls = pd.Series(np.where(share <= a, "A", np.where(share <= b, "B", "C")), index=r.index)
    # first item crossing the threshold belongs to the higher class
    return cls.reindex(revenue.index)


def segment(monthly: pd.DataFrame, master: pd.DataFrame | None = None, *,
            adi_cut: float = ADI_CUT, cv2_cut: float = CV2_CUT,
            fast_min_share: float = 0.5, nonmoving_months: int = 12,
            new_part_months: int = 6, window: int | None = None,
            method_map: dict | None = None) -> pd.DataFrame:
    """Segment every part.

    window           - use only the last `window` months for ADI/CV^2 (None = all)
    fast_min_share   - Fast-moving if it sold in >= this share of months in the window
    nonmoving_months - Non-moving if no sale in this many months
    new_part_months  - parts first sold within this many months are flagged New
    """
    method_map = {**DEFAULT_METHOD_MAP, **(method_map or {})}
    full = demand_stats(monthly)
    m = monthly.iloc[:, -window:] if window else monthly
    st = demand_stats(m)
    st["months_since_last_demand"] = full["months_since_last_demand"]
    st["months_since_first_demand"] = full["months_since_first_demand"]
    st["pattern"] = classify_pattern(st["ADI"], st["CV2"], st["demand_months"], adi_cut, cv2_cut)

    share = st["demand_months"] / m.shape[1]
    st["new_part"] = st["months_since_first_demand"] < new_part_months
    # New parts are never flagged Non-moving (fixes TMP's false non-moving flags)
    nonmoving = (st["months_since_last_demand"] >= nonmoving_months) & ~st["new_part"]
    st["movement"] = np.where(nonmoving, "Non-moving",
                              np.where(share >= fast_min_share, "Fast-moving", "Slow-moving"))
    st["method"] = st["pattern"].map(method_map)

    if master is not None:
        st = st.join(master[["description", "group", "unit_cost", "unit_price", "unit_margin",
                             "revenue", "top_vehicle_families"]], how="left")
        st["ABC"] = abc_class(st["revenue"])
    return st


def summary(seg: pd.DataFrame) -> pd.DataFrame:
    g = seg.groupby(["pattern"]).agg(parts=("ADI", "size"), units=("total_units", "sum"))
    if "revenue" in seg:
        g["revenue"] = seg.groupby("pattern")["revenue"].sum()
    g["share_parts"] = g["parts"] / g["parts"].sum()
    return g.sort_values("parts", ascending=False)
