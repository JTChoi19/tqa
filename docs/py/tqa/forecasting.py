"""Module 3 - Forecasting and backtesting.

Methods from the thesis, vectorised over all parts at once:
  * SES   - simple exponential smoothing (fast-moving / smooth / erratic)
  * CRO   - Croston (1972)
  * SBA   - Syntetos-Boylan approximation, Croston x (1 - alpha/2) (Babai et al., 2019)
  * TSB   - Teunter-Syntetos-Babai (2011), updates demand probability every period
            so forecasts decay for parts that stop selling (obsolescence)
Baselines for comparison:
  * MA12  - 12-month moving average  (TQA's current "historical monthly average")
  * NAIVE - last month's demand

All methods give a flat forecast over the horizon, so `fitted()` returns the
forecast for every month t made with data up to t-1. Rolling-origin backtests
are read straight from that matrix with no refitting leakage.
"""
from __future__ import annotations

import numpy as np
import pandas as pd

METHODS = ["SES", "CRO", "SBA", "TSB", "MA12", "NAIVE"]
DEFAULT_PARAMS = {"alpha": 0.2, "beta": 0.1}


def _ses(X, alpha):
    n, T = X.shape
    F = np.full((n, T + 1), np.nan)
    level = X[:, 0].copy()
    F[:, 1] = level
    for t in range(1, T):
        level = alpha * X[:, t] + (1 - alpha) * level
        F[:, t + 1] = level
    F[:, 0] = 0.0
    return F


def _croston(X, alpha, variant="CRO", beta=None):
    n, T = X.shape
    F = np.zeros((n, T + 1))
    z = np.full(n, np.nan)       # demand size estimate
    p = np.full(n, np.nan)       # interval estimate (Croston) / probability (TSB)
    q = np.ones(n)               # periods since last demand
    seen = np.zeros(n, dtype=bool)
    for t in range(T):
        y = X[:, t]
        d = y > 0
        first = d & ~seen
        # initialise on first demand: size = y, interval = t+1, probability = 1/(t+1)
        z[first] = y[first]
        if variant == "TSB":
            p[first] = 1.0 / (t + 1)
        else:
            p[first] = t + 1
        upd = d & seen
        z[upd] = alpha * y[upd] + (1 - alpha) * z[upd]
        if variant == "TSB":
            b = beta if beta is not None else alpha
            p[seen] = b * d[seen] + (1 - b) * p[seen]
        else:
            p[upd] = alpha * q[upd] + (1 - alpha) * p[upd]
        q = np.where(d, 1, q + 1)
        seen |= d
        if variant == "TSB":
            f = z * p
        else:
            f = z / p
            if variant == "SBA":
                f = f * (1 - alpha / 2)
        F[:, t + 1] = np.where(seen, f, 0.0)
    return F


def _ma(X, w=12):
    n, T = X.shape
    F = np.zeros((n, T + 1))
    c = np.concatenate([np.zeros((n, 1)), np.cumsum(X, axis=1)], axis=1)
    for t in range(1, T + 1):
        lo = max(0, t - w)
        F[:, t] = (c[:, t] - c[:, lo]) / (t - lo)
    return F


def fitted(X: np.ndarray, method: str, alpha=0.2, beta=0.1) -> np.ndarray:
    """(n_parts, T+1) matrix; column t = forecast for month t using data < t;
    the last column is the forecast for the next (unseen) month."""
    X = np.asarray(X, dtype=float)
    if method == "SES":
        return _ses(X, alpha)
    if method in ("CRO", "SBA"):
        return _croston(X, alpha, method)
    if method == "TSB":
        return _croston(X, alpha, "TSB", beta)
    if method == "MA12":
        return _ma(X, 12)
    if method == "NAIVE":
        F = np.zeros((X.shape[0], X.shape[1] + 1))
        F[:, 1:] = X
        return F
    raise ValueError(method)


def forecast_by_assignment(monthly: pd.DataFrame, methods: pd.Series, params: dict | None = None):
    """Fit each part with its assigned method. Returns (fitted DataFrame, next-month Series).

    `params` may be {"alpha":..,"beta":..} or {method: {"alpha":..,"beta":..}}.
    """
    params = params or {}
    X = monthly.to_numpy(float)
    F = np.zeros((X.shape[0], X.shape[1] + 1))
    methods = methods.reindex(monthly.index).fillna("SES")
    for m in methods.unique():
        idx = np.where(methods.to_numpy() == m)[0]
        pm = params.get(m, params) if isinstance(params.get(m, None), dict) else params
        a = pm.get("alpha", DEFAULT_PARAMS["alpha"]); b = pm.get("beta", DEFAULT_PARAMS["beta"])
        F[idx] = fitted(X[idx], m, a, b)
    cols = list(monthly.columns) + [monthly.columns[-1] + 1]
    Fd = pd.DataFrame(F, index=monthly.index, columns=cols)
    return Fd, Fd.iloc[:, -1]


# ---------------------------------------------------------------- backtest
def backtest(monthly: pd.DataFrame, segments: pd.Series, *, holdout: int = 6, horizon: int = 1,
             methods=METHODS, alpha: float = 0.2, beta: float = 0.1,
             assigned: pd.Series | None = None) -> dict:
    """Rolling-origin backtest over the last `holdout` origins.

    For each origin t in the holdout window and each method, forecast the total
    demand of months t..t+horizon-1 as horizon x F[:, t], and compare with actuals.

    Returns dict with
      per_part : long DataFrame (material, method, origin, actual, forecast, error)
      by_segment : metrics per segment x method
      overall    : metrics per method
      assigned   : metrics of the segment-assigned method vs MA12 baseline
    """
    X = monthly.to_numpy(float)
    n, T = X.shape
    origins = list(range(T - holdout - horizon + 1, T - horizon + 1))
    if origins[0] < 3:
        raise ValueError("Not enough history for this holdout/horizon")
    seg = segments.reindex(monthly.index).to_numpy()
    rows = []
    for m in methods:
        F = fitted(X, m, alpha, beta)
        for t in origins:
            act = X[:, t:t + horizon].sum(axis=1)
            fc = F[:, t] * horizon
            rows.append(pd.DataFrame({"material": monthly.index, "segment": seg, "method": m,
                                      "origin": str(monthly.columns[t]), "actual": act, "forecast": fc}))
    long = pd.concat(rows, ignore_index=True)
    long["error"] = long["forecast"] - long["actual"]
    # naive scale for MASE: in-sample mean absolute first difference per part (pre-holdout)
    train = X[:, :origins[0]]
    scale = np.abs(np.diff(train, axis=1)).mean(axis=1) * horizon
    scale = pd.Series(np.where(scale > 0, scale, np.nan), index=monthly.index)
    long["scale"] = long["material"].map(scale)

    def metrics(g):
        e, a = g["error"], g["actual"]
        return pd.Series({
            "MAE": e.abs().mean(),
            "RMSE": np.sqrt((e ** 2).mean()),
            "Bias (ME)": e.mean(),
            "WAPE": e.abs().sum() / max(a.sum(), 1e-9),
            "MASE": (e.abs() / g["scale"]).mean(),
            "n": len(g),
        })

    by_seg = long.groupby(["segment", "method"]).apply(metrics, include_groups=False).reset_index()
    overall = long.groupby("method").apply(metrics, include_groups=False).reset_index()
    res = {"per_part": long, "by_segment": by_seg, "overall": overall, "origins": origins}
    if assigned is not None:
        a = assigned.reindex(monthly.index)
        sel = long[long["method"].to_numpy() == long["material"].map(a).to_numpy()].copy()
        sel["method"] = "Assigned (thesis)"
        base = long[long["method"] == "MA12"].copy()
        base["method"] = "MA12 (current practice)"
        cmp_ = pd.concat([sel, base])
        res["assigned_vs_baseline"] = cmp_.groupby(["segment", "method"]).apply(metrics, include_groups=False).reset_index()
        res["assigned_overall"] = cmp_.groupby("method").apply(metrics, include_groups=False).reset_index()
        res["assigned_series"] = (cmp_.groupby(["origin", "method"])[["actual", "forecast"]].sum().reset_index())
    return res


def tune_alpha(monthly, segments, method_map, grid=(0.05, 0.1, 0.2, 0.3, 0.4), holdout=6,
               metric="MAE", beta=0.1):
    """Pick alpha per segment for its assigned method on the holdout window."""
    out = {}
    for segname, m in method_map.items():
        mask = segments == segname
        if not mask.any() or m in ("MA12", "NAIVE"):
            continue
        sub = monthly[mask.reindex(monthly.index).fillna(False).to_numpy()]
        scores = {}
        for a in grid:
            r = backtest(sub, segments[mask], holdout=holdout, methods=[m], alpha=a, beta=beta)
            scores[a] = r["overall"].iloc[0][metric]
        out[segname] = {"method": m, "alpha": min(scores, key=scores.get), "scores": scores}
    return out


def residual_sigma(monthly: pd.DataFrame, fitted_df: pd.DataFrame, burn_in: int = 3,
                   clip_quantile: float | None = 0.9) -> pd.Series:
    """Per-part RMSE of one-step-ahead in-sample errors (used as demand std for the MILP).

    clip_quantile: errors are clipped at this quantile of |error| per part first, so
    one or two bulk purchases (e.g. a drum of oil) do not make the demand look so
    variable that the optimiser gives up on stocking a top seller. None = plain RMSE."""
    X = monthly.to_numpy(float)
    F = fitted_df.iloc[:, :X.shape[1]].to_numpy(float)
    e = (X - F)[:, burn_in:]
    if clip_quantile is not None and e.shape[1] >= 5:
        cap = np.nanquantile(np.abs(e), clip_quantile, axis=1, keepdims=True)
        e = np.clip(e, -cap, cap)
    return pd.Series(np.sqrt(np.nanmean(e ** 2, axis=1)), index=monthly.index)


def select_methods(train_monthly: pd.DataFrame, segments: pd.Series, default_map: dict, *,
                   holdout: int = 6, metric: str = "MAE",
                   methods=("SES", "CRO", "SBA", "TSB"),
                   alphas=(0.05, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6), beta: float = 0.1,
                   min_parts: int = 20) -> pd.DataFrame:
    """Edit F2: pick method and alpha per segment by rolling backtest.

    Segments with fewer than `min_parts` parts, or with too little history, keep
    the thesis default (`default_map`) with alpha 0.2. Returns one row per segment
    with the chosen method, alpha, score and the default's score.
    """
    rows = []
    segs = segments.reindex(train_monthly.index)
    for sname, dm in default_map.items():
        mask = (segs == sname).to_numpy()
        sub = train_monthly[mask]
        if mask.sum() < min_parts or train_monthly.shape[1] - holdout < 4:
            rows.append({"segment": sname, "method": dm, "alpha": 0.2, "score": np.nan,
                         "default_method": dm, "default_score": np.nan, "parts": int(mask.sum()),
                         "source": "thesis default (too few parts)"})
            continue
        best, scores = None, {}
        for m in methods:
            for a in alphas:
                r = backtest(sub, segs[mask], holdout=holdout, methods=[m], alpha=a, beta=beta)
                v = r["overall"].iloc[0][metric]
                v = abs(v) if metric == "Bias (ME)" else v
                scores[(m, a)] = v
                if best is None or v < scores[best]:
                    best = (m, a)
        dflt = scores.get((dm, 0.2), np.nan)
        rows.append({"segment": sname, "method": best[0], "alpha": best[1], "score": scores[best],
                     "default_method": dm, "default_score": dflt, "parts": int(mask.sum()),
                     "source": "backtest"})
    return pd.DataFrame(rows).set_index("segment")


def forecast_selected(monthly: pd.DataFrame, segments: pd.Series, selection: pd.DataFrame, beta=0.1):
    """Fit every part with its segment's selected method and alpha."""
    X = monthly.to_numpy(float)
    F = np.zeros((X.shape[0], X.shape[1] + 1))
    segs = segments.reindex(monthly.index).to_numpy()
    meth = np.empty(len(segs), dtype=object)
    for sname, row in selection.iterrows():
        idx = np.where(segs == sname)[0]
        if len(idx):
            F[idx] = fitted(X[idx], row["method"], row["alpha"], beta)
            meth[idx] = row["method"]
    cols = list(monthly.columns) + [monthly.columns[-1] + 1]
    Fd = pd.DataFrame(F, index=monthly.index, columns=cols)
    return Fd, Fd.iloc[:, -1], pd.Series(meth, index=monthly.index)
