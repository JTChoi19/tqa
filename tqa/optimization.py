"""Module 4 - MILP stock-level selection and ordering (Korevaar et al., 2007 style).

For every part i a set of candidate stock levels S_ik (order-up-to levels,
k = 0..K_i) is enumerated. For each candidate the non-linear quantities are
pre-computed from the forecast demand distribution, which keeps the model linear:

  OH_ik  expected on-hand units           E[(S - D_P)^+] + mu_R / 2
  ES_ik  expected units short per cycle   E[(D_P - S)^+] - E[(D_L - S)^+]
  beta_ik fill rate                       1 - ES_ik / mu_R
  pi_ik  prob. of placing an order / cycle P(D_R > 0)   (0 when S = 0)
  n_ik   prob. demand exceeds S in P      P(D_P > S)
  C_ik   annual cost = h_i OH_ik + (12/R) (s_i ES_ik + A_i pi_ik)

with h_i = (r + r_s + omega_i) c_i,   omega_i = min(omega0 + omega1 max(0, l_i - tau), omega_max)
     s_i = eta eps_i + (1 - eta) m_i^+

The MILP then picks exactly one level per part subject to budget, volume,
slow-moving capital, max stocked lines, order workload, weighted service target
(with penalised slack xi) and critical-part fill-rate floors.
Solved with HiGHS (scipy.optimize.milp).
"""
from __future__ import annotations

from dataclasses import dataclass, field, asdict

import numpy as np
import pandas as pd
from scipy import sparse, stats
from scipy.optimize import Bounds, LinearConstraint, milp


@dataclass
class Params:
    # time
    review_period: float = 1.0        # R, months
    lead_time: float = 1.0            # L, months (default; per-part override via inputs)
    # holding cost components (annual rates)
    capital_rate: float = 0.12        # r
    storage_rate: float = 0.05        # r_s
    omega0: float = 0.02              # base obsolescence rate
    omega1: float = 0.01              # added per month of inactivity beyond tau
    omega_max: float = 0.50
    tau: float = 6.0                  # grace period, months
    # shortage
    eta: float = 0.5                  # share of shortages filled via emergency order
    emergency_premium: float = 0.20   # eps_i as a share of unit cost
    # retention penalty (edit M4): (1-eta) * rho * phi_i * CLV added to s_i
    rho: float = 0.0                  # P(stockout loses the customer's next visit)
    clv: float = 0.0                  # after-sales value per visit (PHP)
    # ordering
    order_cost: float = 50.0          # A_i, PHP per order line per cycle
    # TMP cap (edit M7): S <= kappa * avg monthly demand * P   (None = off)
    tmp_kappa: float | None = None
    # disposal of existing excess (edit M8) - only active when inputs carry on_hand
    disposal: bool = True
    salvage_rate: float = 0.05        # sigma_i as a share of unit cost (scrap value)
    excess_horizon_years: float = 3.0 # years excess stock would otherwise be held
    disposal_budget: float | None = None   # max write-down (PHP)
    # constraints (None = not binding)
    budget: float | None = None               # B (PHP)
    budget_basis: str = "OH"                  # edit M3: "OH" expected on-hand value, or "S" peak
    volume: float | None = None               # V (same unit as part volumes)
    slow_budget: float | None = None          # B_slow
    max_lines: int | None = None              # N_max
    max_orders: float | None = None           # O_max per review period
    service_target: float = 0.95              # beta*
    critical_floor: float = 0.98              # beta_min for critical parts
    gamma: float = 0.0                        # fleet weight multiplier
    slack_penalty: float = 1e7                # M
    # candidate generation
    max_candidates: int = 25
    tail_quantile: float = 0.999
    time_limit: float = 60.0
    mip_gap: float = 0.005


def _nb_params(mean, var):
    """Vectorised: returns (is_poisson, n, p) for mean/var arrays (var >= mean)."""
    mean = np.asarray(mean, float); var = np.maximum(np.asarray(var, float), mean)
    poi = var <= mean * 1.0001
    with np.errstate(divide="ignore", invalid="ignore"):
        pp = np.where(poi, 1.0, mean / var)
        nn = np.where(poi, 1.0, mean * pp / (1 - pp))
    return poi, nn, pp


def _sf(x, mean, poi, nn, pp, shift_n=0.0):
    """P(D > x) vectorised; shift_n adds to NB size (used for the size-biased law)."""
    out = np.where(poi, stats.poisson.sf(x, mean), stats.nbinom.sf(x, nn + shift_n, pp))
    return np.where(mean > 0, out, 0.0)


def _loss_vec(S, mean, var):
    """E[(D - S)^+] in closed form, vectorised over rows.
    Poisson:  mu P(D >= S) - S P(D > S)
    NB(n,p):  mu P(D' >= S) - S P(D > S),  D' ~ NB(n+1, p)   (size-biased identity)"""
    mean = np.asarray(mean, float)
    poi, nn, pp = _nb_params(mean, var)
    S = np.asarray(S, float)
    t1 = np.where(poi, stats.poisson.sf(S - 1, mean), stats.nbinom.sf(S - 1, nn + 1, pp))
    t2 = _sf(S, mean, poi, nn, pp)
    out = mean * t1 - S * t2
    return np.where(mean > 0, np.maximum(out, 0.0), 0.0)


def _ppf_vec(q, mean, var):
    poi, nn, pp = _nb_params(mean, var)
    out = np.where(poi, stats.poisson.ppf(q, mean), stats.nbinom.ppf(q, nn, pp))
    return np.where(mean > 0, np.nan_to_num(out), 0.0)


def build_candidates(inputs: pd.DataFrame, p: Params) -> pd.DataFrame:
    """Vectorised candidate generation.
    inputs indexed by material with columns: mu (monthly mean), sigma (monthly std),
    unit_cost, unit_margin, months_since_last; optional lead_time, pack_size, phi.
    """
    R = p.review_period
    mu = inputs["mu"].clip(lower=0).fillna(0).to_numpy(float)
    sig = inputs["sigma"].clip(lower=0).fillna(0).to_numpy(float) if "sigma" in inputs else np.zeros(len(mu))
    L = (inputs["lead_time"].fillna(p.lead_time).to_numpy(float) if "lead_time" in inputs
         else np.full(len(mu), p.lead_time))
    P = L + R
    var1 = np.maximum(sig ** 2, mu)
    # Counts and indices use np.intp: it is int32 in the browser (Pyodide, 32-bit WebAssembly), and
    # np.repeat refuses int64 counts there ("Cannot cast ... int64 to int32 according to the rule 'safe'").
    kmax = np.nan_to_num(_ppf_vec(p.tail_quantile, mu * P, var1 * P), nan=0.0, posinf=1e8)
    kmax = np.clip(kmax, 0, 1e8).astype(np.intp)
    kmax = np.where(mu > 0, np.maximum(kmax, 1), 0).astype(np.intp)
    ncand = np.minimum(kmax + 1, p.max_candidates).astype(np.intp)
    part = np.repeat(np.arange(len(mu)), ncand)
    k = np.arange(len(part)) - np.repeat(np.cumsum(ncand) - ncand, ncand)
    denom = np.maximum(ncand - 1, 1)[part]
    S = np.where(kmax[part] + 1 > p.max_candidates,
                 np.round(k * kmax[part] / denom), k).astype(np.int64)
    if "pack_size" in inputs:
        pack = inputs["pack_size"].fillna(1).clip(lower=1).to_numpy(float)[part]
        S = (np.ceil(S / pack) * pack).astype(np.int64)
    df = pd.DataFrame({"pi_": part, "S": S}).drop_duplicates()
    part = df["pi_"].to_numpy(); S = df["S"].to_numpy(float)
    m, Pp, Lp = mu[part], P[part], L[part]
    v = var1[part]
    lossP = _loss_vec(S, m * Pp, v * Pp)
    lossL = _loss_vec(S, m * Lp, v * Lp)
    muR = m * R
    ES = np.clip(lossP - lossL, 0, None)
    ES = np.where(S == 0, muR, ES)
    with np.errstate(divide="ignore", invalid="ignore"):
        beta = np.where(muR > 0, 1 - ES / muR, 1.0)
    beta = np.clip(beta, 0, 1)
    OH = np.where(S > 0, (S - m * Pp) + lossP + muR / 2, 0.0)
    poiR, nR, pR = _nb_params(muR, v * R)
    p0 = np.where(poiR, stats.poisson.pmf(0, muR), stats.nbinom.pmf(0, nR, pR))
    pi = np.where((S > 0) & (muR > 0), 1 - p0, 0.0)
    poiP, nP, pP = _nb_params(m * Pp, v * Pp)
    n_exc = _sf(S, m * Pp, poiP, nP, pP)
    mats = inputs.index.to_numpy()
    cand = pd.DataFrame({"material": mats[part], "S": S.astype(np.int64), "OH": OH, "ES": ES,
                         "fill_rate": beta, "pi": pi, "p_exceed": n_exc, "muR": muR, "P": Pp})
    cand["k"] = cand.groupby("material").cumcount()
    return recost(cand.reset_index(drop=True), inputs, p)


def apply_cap(cand: pd.DataFrame, avg_monthly: pd.Series, p: Params) -> pd.DataFrame:
    """Edit M7: drop candidate levels above kappa x average monthly demand x P (S = 0 always kept)."""
    if not p.tmp_kappa:
        return cand
    cap = np.ceil(p.tmp_kappa * cand["material"].map(avg_monthly).fillna(0).to_numpy() * cand["P"].to_numpy())
    keep = (cand["S"].to_numpy() <= cap) | (cand["S"].to_numpy() == 0)
    return cand[keep].reset_index(drop=True)


def recost(cand: pd.DataFrame, inputs: pd.DataFrame, p: Params) -> pd.DataFrame:
    """Re-price candidates for new cost parameters without recomputing the demand
    distribution (only R / L / candidate settings require build_candidates)."""
    c = cand.copy()
    uc = c["material"].map(inputs["unit_cost"]).to_numpy(float)
    um = c["material"].map(inputs["unit_margin"]).fillna(0).clip(lower=0).to_numpy(float)
    l_i = c["material"].map(inputs["months_since_last"]).fillna(0).to_numpy(float)
    omega = np.minimum(p.omega0 + p.omega1 * np.maximum(0, l_i - p.tau), p.omega_max)
    h = (p.capital_rate + p.storage_rate + omega) * uc
    phi = c["material"].map(inputs["phi"]).fillna(0).to_numpy(float) if "phi" in inputs else 0.0
    sc = p.eta * p.emergency_premium * uc + (1 - p.eta) * (um + p.rho * phi * p.clv)
    cyc = 12.0 / p.review_period
    c["omega"], c["h"], c["s"] = omega, h, sc
    c["hold_cost"] = h * c["OH"]
    c["short_cost"] = cyc * sc * c["ES"]
    c["order_cost"] = cyc * p.order_cost * c["pi"]
    c["cost"] = c["hold_cost"] + c["short_cost"] + c["order_cost"]
    return c


def solve(inputs: pd.DataFrame, p: Params, cand: pd.DataFrame | None = None) -> dict:
    if cand is None:
        cand = build_candidates(inputs, p)
    mats = inputs.index.to_numpy()
    pos = {m: i for i, m in enumerate(mats)}
    part_idx = cand["material"].map(pos).to_numpy()
    nx = len(cand)
    # disposal variables (edit M8): per part with stock on hand, e_i (excess kept) and y_i (disposed)
    has_oh = p.disposal and "on_hand" in inputs and inputs["on_hand"].fillna(0).gt(0).any()
    oh_parts = np.where(inputs["on_hand"].fillna(0).to_numpy() > 0)[0] if has_oh else np.array([], int)
    nd = len(oh_parts)
    nv = nx + 2 * nd + 1                          # x, e, y, slack xi
    uc_part = inputs["unit_cost"].to_numpy(float)
    h_part = cand.groupby("material")["h"].first().reindex(mats).fillna(0).to_numpy()
    e_cost = h_part[oh_parts] * p.excess_horizon_years
    salvage = (inputs["salvage_value"].to_numpy(float)[oh_parts] if "salvage_value" in inputs
               else np.full(nd, np.nan))
    salvage = np.where(np.isnan(salvage), p.salvage_rate * uc_part[oh_parts], salvage)
    y_cost = np.maximum(uc_part[oh_parts] - salvage, 0)
    c_vec = np.concatenate([cand["cost"].to_numpy(), e_cost, y_cost, [p.slack_penalty]])

    cons = []
    # exactly one level per part
    A1 = sparse.csr_matrix((np.ones(nx), (part_idx, np.arange(nx))), shape=(len(mats), nv))
    cons.append(LinearConstraint(A1, 1, 1))
    unit_cost = cand["material"].map(inputs["unit_cost"]).to_numpy()
    S = cand["S"].to_numpy(float)

    def row(vals, lb, ub, slack_coef=0.0):
        full = np.zeros(nv); full[:nx] = vals; full[-1] = slack_coef
        cons.append(LinearConstraint(sparse.csr_matrix(full[None, :]), lb, ub))

    basis = cand["OH"].to_numpy(float) if p.budget_basis == "OH" else S
    if p.budget is not None:
        row(unit_cost * basis, -np.inf, p.budget)
    if nd:
        # sum_k S_k x_ik + e_i + y_i >= on_hand_i
        sel = np.isin(part_idx, oh_parts)
        rmap = {pi: j for j, pi in enumerate(oh_parts)}
        r_x = np.array([rmap[pi] for pi in part_idx[sel]])
        rows_ = np.concatenate([r_x, np.arange(nd), np.arange(nd)])
        cols_ = np.concatenate([np.where(sel)[0], nx + np.arange(nd), nx + nd + np.arange(nd)])
        vals_ = np.concatenate([S[sel], np.ones(nd), np.ones(nd)])
        Ad = sparse.csr_matrix((vals_, (rows_, cols_)), shape=(nd, nv))
        cons.append(LinearConstraint(Ad, inputs["on_hand"].to_numpy(float)[oh_parts], np.inf))
        if p.disposal_budget is not None:
            v = np.zeros(nv); v[nx + nd:nx + 2 * nd] = y_cost
            cons.append(LinearConstraint(sparse.csr_matrix(v[None, :]), -np.inf, p.disposal_budget))
    if p.volume is not None and "volume" in inputs:
        vol = cand["material"].map(inputs["volume"].fillna(0)).to_numpy()
        row(vol * S, -np.inf, p.volume)
    if p.slow_budget is not None and "slow" in inputs:
        slow = cand["material"].map(inputs["slow"].fillna(False)).to_numpy().astype(float)
        row(slow * unit_cost * basis, -np.inf, p.slow_budget)
    if p.max_lines is not None:
        row((cand["S"] > 0).to_numpy(float), -np.inf, p.max_lines)
    if p.max_orders is not None:
        row(cand["pi"].to_numpy(), -np.inf, p.max_orders)
    # weighted service target
    phi = inputs["phi"].fillna(0) if "phi" in inputs else pd.Series(0.0, index=inputs.index)
    w_part = (inputs["mu"].clip(lower=0) * p.review_period) * (1 + p.gamma * phi)
    w = cand["material"].map(w_part).to_numpy()
    if p.service_target and w.sum() > 0:
        row(w * cand["fill_rate"].to_numpy(), p.service_target * w_part.sum(), np.inf, 1.0)
    # critical floors
    if "critical" in inputs and inputs["critical"].fillna(False).any():
        crit = set(inputs.index[inputs["critical"].fillna(False).astype(bool)])
        sel = cand["material"].isin(crit).to_numpy()
        ci = part_idx[sel]
        rows_map = {m: j for j, m in enumerate(sorted(set(ci)))}
        rr = np.array([rows_map[x] for x in ci])
        if len(rows_map):
            # slack xi also relaxes the floors (penalised by M), so a capped or
            # budget-limited critical part reports a shortfall instead of infeasibility
            nr = len(rows_map)
            Ac = sparse.csr_matrix((np.concatenate([cand["fill_rate"].to_numpy()[sel], np.ones(nr)]),
                                    (np.concatenate([rr, np.arange(nr)]),
                                     np.concatenate([np.where(sel)[0], np.full(nr, nv - 1)]))),
                                   shape=(nr, nv))
            cons.append(LinearConstraint(Ac, p.critical_floor, np.inf))

    ub_all = np.concatenate([np.ones(nx), np.full(2 * nd, np.inf), [np.inf]])
    if nd:
        ub_all[nx + nd:nx + 2 * nd] = inputs["on_hand"].to_numpy(float)[oh_parts]
    bounds = Bounds(np.zeros(nv), ub_all)
    integ = np.concatenate([np.ones(nx), np.zeros(2 * nd + 1)])
    opts = {"time_limit": p.time_limit, "mip_rel_gap": p.mip_gap, "disp": False}
    # Step 1 - LP relaxation (gives a lower bound). A multiple-choice knapsack LP
    # with m coupling constraints has at most m fractional parts at a vertex.
    lp = milp(c_vec, constraints=cons, integrality=np.zeros(nv), bounds=bounds, options=opts)
    out = {"status": lp.status, "message": lp.message, "candidates": cand}
    if lp.x is None:
        return out
    xl = lp.x[:nx]
    frac_parts = np.unique(part_idx[(xl > 1e-6) & (xl < 1 - 1e-6)])
    # Step 2 - fix every part the LP already assigns integrally, re-solve the
    # remaining (few) parts as a true MILP. Falls back to full MILP if few vars.
    lb = np.zeros(nv); ub = ub_all.copy()
    if nx > 5000 and len(frac_parts) < len(mats):
        fixed = ~np.isin(part_idx, frac_parts)
        lb[:nx][fixed] = np.round(xl[fixed]); ub[:nx][fixed] = np.round(xl[fixed])
    res = milp(c_vec, constraints=cons, integrality=integ, bounds=Bounds(lb, ub), options=opts)
    out.update({"status": res.status, "message": res.message,
                "lp_bound": float(lp.fun), "fractional_parts_in_lp": int(len(frac_parts))})
    if res.x is None:
        return out
    x = res.x[:nx] > 0.5
    chosen = cand[x].set_index("material")
    out["gap_vs_lp_bound"] = float((res.fun - lp.fun) / max(abs(lp.fun), 1e-9))
    out["slack"] = float(res.x[-1])
    out["objective"] = float(res.fun)
    chosen["excess_kept"] = 0.0
    chosen["dispose_qty"] = 0.0
    chosen["writedown"] = 0.0
    chosen["excess_hold_cost"] = 0.0
    if nd:
        m_oh = mats[oh_parts]
        chosen.loc[m_oh, "excess_kept"] = res.x[nx:nx + nd]
        chosen.loc[m_oh, "dispose_qty"] = res.x[nx + nd:nx + 2 * nd]
        chosen.loc[m_oh, "writedown"] = res.x[nx + nd:nx + 2 * nd] * y_cost
        chosen.loc[m_oh, "excess_hold_cost"] = res.x[nx:nx + nd] * e_cost
    out["plan"] = chosen
    out["summary"] = plan_summary(chosen, inputs, p)
    return out


def evaluate_levels(cand: pd.DataFrame, levels: pd.Series) -> pd.DataFrame:
    """Evaluate an arbitrary policy (e.g. TQA's average-demand rule) with the same cost model:
    for each part take the candidate with S closest to the requested level."""
    c = cand.copy()
    c["target"] = c["material"].map(levels).fillna(0)
    c["d"] = (c["S"] - c["target"]).abs()
    return c.sort_values(["material", "d", "S"]).groupby("material").head(1).set_index("material")


def plan_summary(plan: pd.DataFrame, inputs: pd.DataFrame, p: Params) -> dict:
    uc = inputs["unit_cost"].reindex(plan.index)
    w = (inputs["mu"].clip(lower=0) * p.review_period).reindex(plan.index)
    return {
        "parts": int(len(plan)),
        "stocked_lines": int((plan["S"] > 0).sum()),
        "investment_at_S": float((uc * plan["S"]).sum()),
        "avg_on_hand_value": float((uc * plan["OH"]).sum()),
        "annual_cost": float(plan["cost"].sum()),
        "holding": float(plan["hold_cost"].sum()),
        "shortage": float(plan["short_cost"].sum()),
        "ordering": float(plan["order_cost"].sum()),
        "fill_rate_weighted": float((w * plan["fill_rate"]).sum() / max(w.sum(), 1e-9)),
        "orders_per_cycle": float(plan["pi"].sum()),
        "dispose_units": float(plan["dispose_qty"].sum()) if "dispose_qty" in plan else 0.0,
        "writedown": float(plan["writedown"].sum()) if "writedown" in plan else 0.0,
    }


def prepare_inputs(seg: pd.DataFrame, mu: pd.Series, sigma: pd.Series, phi: pd.Series | None,
                   attributes: pd.DataFrame | None, p: Params, scope_months: int = 12,
                   min_unit_cost: float = 0.0) -> pd.DataFrame:
    """Assemble MILP inputs per part.

    Edit M6: for New parts the obsolescence clock is months since first sale,
    capped at the grace period tau (so no inactivity penalty).
    Attributes file (optional) columns: on_hand, on_order, lead_time, volume,
    critical, pack_size, salvage_value, unit_cost. Parts with stock on hand are
    always included (so excess can be disposed) even if they did not sell recently.
    """
    msl = seg["months_since_last_demand"].astype(float)
    msl = msl.where(~seg["new_part"], np.minimum(seg["months_since_first_demand"], p.tau))
    inp = pd.DataFrame({
        "mu": mu, "sigma": sigma, "unit_cost": seg["unit_cost"], "unit_margin": seg["unit_margin"],
        "months_since_last": msl, "slow": seg["movement"] != "Fast-moving",
        "avg_monthly": seg["mean_monthly"],
    })
    if phi is not None:
        inp["phi"] = phi.reindex(inp.index).fillna(0)
    in_scope = (seg["months_since_last_demand"] < scope_months)
    if attributes is not None:
        att = attributes.copy()
        att.index = att.index.astype(str).str.strip()
        new = att.index.difference(inp.index)
        if len(new):  # parts with stock but no sales in the data (never sold in window)
            add = pd.DataFrame(index=new, data={"mu": 0.0, "sigma": 0.0, "unit_margin": 0.0,
                                                "months_since_last": float(seg["months_since_last_demand"].max()),
                                                "slow": True, "avg_monthly": 0.0, "phi": 0.0})
            add["unit_cost"] = att.loc[new, "unit_cost"] if "unit_cost" in att else np.nan
            inp = pd.concat([inp, add])
            in_scope = in_scope.reindex(inp.index).fillna(False)
        for col in ["on_hand", "on_order", "lead_time", "volume", "critical", "pack_size", "salvage_value"]:
            if col in att:
                inp[col] = att[col].reindex(inp.index)
        if "unit_cost" in att:
            inp["unit_cost"] = att["unit_cost"].reindex(inp.index).fillna(inp["unit_cost"])
        if "on_hand" in inp:
            in_scope = in_scope | inp["on_hand"].fillna(0).gt(0)
    inp = inp[in_scope.reindex(inp.index).fillna(False).to_numpy()]
    inp = inp[inp["unit_cost"].fillna(0) > max(min_unit_cost, 0)]
    if "critical" in inp:
        inp["critical"] = inp["critical"].fillna(False).astype(bool)
    return inp


def order_quantities(plan: pd.DataFrame, on_hand: pd.Series | None, on_order: pd.Series | None = None):
    """Order-up-to quantities: max(0, S - (on_hand + on_order))."""
    if on_hand is None:
        return None
    ip = on_hand.reindex(plan.index).fillna(0)
    if on_order is not None:
        ip = ip + on_order.reindex(plan.index).fillna(0)
    return (plan["S"] - ip).clip(lower=0)
