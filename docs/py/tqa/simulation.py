"""Inventory backtest: replay the holdout months with an order-up-to policy
driven by each forecasting method, and measure the service and stock that
policy would actually have produced. This is the fairer test for intermittent
parts, where point-error metrics like MAE reward forecasting zero."""
from __future__ import annotations

import numpy as np
import pandas as pd
from scipy import stats

from .forecasting import fitted


def _quantile(mean, var, q):
    mean = np.maximum(mean, 0)
    var = np.maximum(var, mean)
    out = np.zeros_like(mean)
    pos = mean > 0
    poi = pos & (var <= mean * 1.0001)
    out[poi] = stats.poisson.ppf(q, mean[poi])
    nb = pos & ~poi
    pp = mean[nb] / var[nb]
    nn = mean[nb] * pp / (1 - pp)
    out[nb] = stats.nbinom.ppf(q, nn, pp)
    return np.nan_to_num(out)


def simulate(monthly: pd.DataFrame, unit_cost: pd.Series, method_of: pd.Series | str, *,
             holdout: int = 6, lead_time: int = 1, review: int = 1, service: float = 0.95,
             alpha: float = 0.2, beta: float = 0.1) -> pd.DataFrame:
    """Periodic-review order-up-to simulation with lost sales.

    Each month t in the holdout: receive the order placed `lead_time` months ago,
    serve demand from stock, then order up to S_t = quantile_service(D over L+R)
    using the forecast available at t. Starts at S on the first holdout month.
    Returns per-part results: demand, filled, fill_rate, avg_on_hand_value.
    """
    X = monthly.to_numpy(float)
    n, T = X.shape
    t0 = T - holdout
    if isinstance(method_of, str):
        method_of = pd.Series(method_of, index=monthly.index)
    meths = method_of.reindex(monthly.index).fillna("SES").to_numpy()
    F = np.zeros((n, T + 1)); SIG = np.zeros(n)
    for m in np.unique(meths):
        idx = np.where(meths == m)[0]
        Fm = fitted(X[idx], m, alpha, beta)
        F[idx] = Fm
        e = (X[idx, :t0] - Fm[:, :t0])[:, 3:] if t0 > 3 else np.zeros((len(idx), 1))
        SIG[idx] = np.sqrt((e ** 2).mean(axis=1))
    P = lead_time + review
    pipeline = np.zeros((n, lead_time + 1))
    S0 = _quantile(F[:, t0] * P, SIG ** 2 * P, service)
    on_hand = S0.copy()
    demand = np.zeros(n); filled = np.zeros(n); oh_sum = np.zeros(n)
    for t in range(t0, T):
        on_hand += pipeline[:, 0]
        pipeline = np.roll(pipeline, -1, axis=1); pipeline[:, -1] = 0
        d = X[:, t]
        f = np.minimum(on_hand, d)
        on_hand -= f
        demand += d; filled += f
        oh_sum += on_hand
        if (t - t0) % review == 0:
            S = _quantile(F[:, t + 1] * P, SIG ** 2 * P, service)
            ip = on_hand + pipeline.sum(axis=1)
            q = np.maximum(S - ip, 0)
            pipeline[:, lead_time - 1 if lead_time > 0 else 0] += q
            if lead_time == 0:
                on_hand += pipeline[:, 0]; pipeline[:, 0] = 0
    uc = unit_cost.reindex(monthly.index).fillna(0).to_numpy()
    return pd.DataFrame({"method": meths, "demand": demand, "filled": filled,
                         "avg_on_hand_units": oh_sum / holdout,
                         "avg_on_hand_value": oh_sum / holdout * uc}, index=monthly.index)


def compare(monthly, unit_cost, segments, method_sets: dict, **kw) -> pd.DataFrame:
    """method_sets: {label: Series-or-str of methods}. Returns one row per label x segment."""
    rows = []
    for label, ms in method_sets.items():
        r = simulate(monthly, unit_cost, ms, **kw)
        r["segment"] = segments.reindex(r.index).to_numpy()
        for seg, g in list(r.groupby("segment")) + [("All", r)]:
            rows.append({"policy": label, "segment": seg,
                         "fill_rate": g["filled"].sum() / max(g["demand"].sum(), 1e-9),
                         "avg_inventory_value": g["avg_on_hand_value"].sum(),
                         "units_demanded": g["demand"].sum()})
    return pd.DataFrame(rows)
