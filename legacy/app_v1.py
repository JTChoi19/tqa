"""TQA Parts Inventory Platform - Streamlit app.

Run:  streamlit run app.py
Modules (tqa/): pipeline -> segmentation -> forecasting/backtest -> optimization (MILP)
"""
from __future__ import annotations

import io
import os
from pathlib import Path

import numpy as np
import pandas as pd
import plotly.express as px
import plotly.graph_objects as go
import streamlit as st

import sys; sys.path.insert(0, str(Path(__file__).resolve().parents[1]))  # noqa: E702
from tqa import fleet, forecasting as fc, optimization as opt, pipeline, segmentation as seg, simulation as sim

st.set_page_config(page_title="TQA Parts Inventory Platform", layout="wide")

HERE = Path(__file__).resolve().parents[1]
DATA_DIR = Path(os.environ.get("TQA_DATA_DIR", HERE.parent / "knowledge"))
DEFAULT_PRS = sorted([p for p in DATA_DIR.glob("*.xlsx") if "PRS" in p.name.upper() or "PARTS-RETAIL" in p.name.upper()])
VEHICLE_FILES = [p for p in DATA_DIR.glob("*.csv") if "Vehicle Releases" in p.name or "DealerWholesale" in p.name]
PHP = "₱{:,.0f}"


# ------------------------------------------------------------------ cached steps
@st.cache_data(show_spinner="Reading and cleaning PRS workbooks…")
def load(paths: tuple[str, ...], uploads: tuple[tuple[str, bytes], ...], impute: bool):
    tmp = []
    for name, data in uploads:
        p = HERE / ".uploads" / name
        p.parent.mkdir(exist_ok=True)
        p.write_bytes(data)
        tmp.append(p)
    return pipeline.build(list(paths) + tmp, impute_missing=impute)


def to_csv(df: pd.DataFrame) -> bytes:
    return df.to_csv().encode()


# ------------------------------------------------------------------ sidebar: data
st.sidebar.title("TQA Parts Platform")
st.sidebar.caption("Pipeline → Segmentation → Forecast & backtest → MILP ordering")
with st.sidebar.expander("1 · Data sources", expanded=False):
    use_default = st.multiselect("PRS workbooks in project folder", [p.name for p in DEFAULT_PRS],
                                 default=[p.name for p in DEFAULT_PRS])
    ups = st.file_uploader("…or upload more PRS workbooks (one sheet per month)", type=["xlsx"],
                           accept_multiple_files=True)
    impute = st.checkbox("Fill fully-missing months from neighbouring months", value=True,
                         help="2025 APRIL is a copy of MARCH and is removed; this fills April 2025 "
                              "with the average of March and May.")

paths = tuple(str(DATA_DIR / n) for n in use_default)
uploads = tuple((u.name, u.getvalue()) for u in (ups or []))
if not paths and not uploads:
    st.warning("Select or upload at least one PRS workbook.")
    st.stop()
data = load(paths, uploads, impute)
lines, monthly, master, audit = data["lines"], data["monthly"], data["master"], data["audit"]

tabs = st.tabs(["① Data pipeline", "② Segmentation", "③ Forecasts", "④ Backtest",
                "⑤ MILP ordering", "ℹ️ Model & assumptions"])

# ================================================================== 1. PIPELINE
with tabs[0]:
    st.header("Data pipeline")
    st.markdown(
        "**Workflow:** SAP PRS export (one sheet per month) → header harmonisation (column names "
        "differ between sheets) → sheet sanity checks (duplicate months, shifted columns) → remove "
        "cancelled billings → net returns → part × month demand matrix and part master "
        "(unit cost = purchased cost ÷ qty, unit price = net sales ÷ qty).")
    c = st.columns(5)
    c[0].metric("Raw lines", f"{audit['raw_lines']:,}")
    c[1].metric("Clean lines", f"{audit['clean_lines']:,}")
    c[2].metric("Distinct parts", f"{audit['parts']:,}")
    c[3].metric("Months", f"{len(audit['months'])}", f"{audit['months'][0]} → {audit['months'][-1]}")
    c[4].metric("Cancelled lines removed", f"{audit['cancelled_lines_removed']:,}")
    if audit.get("duplicate_sheets_removed"):
        st.warning("Duplicate sheets removed: " + "; ".join(audit["duplicate_sheets_removed"]))
    if audit.get("missing_months"):
        st.info(f"Months with no data: {', '.join(audit['missing_months'])} — "
                f"{'imputed from neighbours' if audit['missing_months_imputed'] else 'left as zero'}.")
    agg = lines.groupby("period").agg(lines=("qty", "size"), units=("qty", "sum"),
                                      revenue=("revenue", "sum"), cost=("cost", "sum")).reset_index()
    agg["period"] = agg["period"].astype(str)
    agg["gross_margin"] = 1 - agg["cost"] / agg["revenue"]
    col1, col2 = st.columns(2)
    col1.plotly_chart(px.bar(agg, x="period", y="revenue", title="Parts revenue per month (₱, w/o VAT)"),
                      width="stretch")
    col2.plotly_chart(px.line(agg, x="period", y="lines", markers=True, title="Invoice lines per month"),
                      width="stretch")
    with st.expander("Audit log"):
        st.json(audit)
    with st.expander("Part master (first 500)"):
        st.dataframe(master.sort_values("revenue", ascending=False).head(500))
    d1, d2 = st.columns(2)
    d1.download_button("Download demand matrix (CSV)", to_csv(monthly), "demand_matrix.csv")
    d2.download_button("Download part master (CSV)", to_csv(master), "part_master.csv")

# ================================================================== 2. SEGMENTATION
with tabs[1]:
    st.header("Automatic SKU segmentation")
    st.caption("Syntetos & Boylan (2005) demand-pattern classes from ADI and CV², plus TMP-style "
               "movement classes, a new-part flag (avoids false non-moving flags) and ABC by revenue.")
    s1, s2, s3, s4, s5 = st.columns(5)
    adi_cut = s1.number_input("ADI cut-off", value=1.32, step=0.01)
    cv2_cut = s2.number_input("CV² cut-off", value=0.49, step=0.01)
    nm = s3.number_input("Non-moving after (months w/o sale)", value=12, min_value=1)
    fast = s4.slider("Fast-moving if sold in ≥ share of months", 0.1, 1.0, 0.5, 0.05)
    newm = s5.number_input("New part if first sale within (months)", value=6, min_value=1)
    with st.expander("Forecast method per pattern"):
        mm = {}
        cols = st.columns(5)
        for i, (k, v) in enumerate(seg.DEFAULT_METHOD_MAP.items()):
            mm[k] = cols[i].selectbox(k, fc.METHODS, index=fc.METHODS.index(v), key=f"mm_{k}")
    S = seg.segment(monthly, master, adi_cut=adi_cut, cv2_cut=cv2_cut, fast_min_share=fast,
                    nonmoving_months=int(nm), new_part_months=int(newm), method_map=mm)
    st.session_state["S"] = S
    summ = seg.summary(S)
    a, b = st.columns([1, 1])
    a.dataframe(summ.style.format({"units": "{:,.0f}", "revenue": "₱{:,.0f}", "share_parts": "{:.1%}"}))
    b.dataframe(pd.crosstab(S["pattern"], S["movement"], margins=True))
    plot = S[S["demand_months"] >= 2].copy()
    plot["CV2"] = plot["CV2"].clip(lower=1e-3)
    fig = px.scatter(plot, x="ADI", y="CV2", color="pattern", log_x=True, log_y=True, opacity=0.5,
                     hover_name=plot.index, hover_data=["description", "total_units", "movement"],
                     title="Demand-pattern map (parts with ≥ 2 demand months)")
    fig.add_vline(x=adi_cut, line_dash="dash"); fig.add_hline(y=cv2_cut, line_dash="dash")
    st.plotly_chart(fig, width="stretch")
    c1, c2, c3 = st.columns(3)
    c1.metric("Parts flagged New (first sale recent)", f"{int(S['new_part'].sum()):,}")
    c2.metric("New parts that would look Non-moving",
              f"{int((S['new_part'] & (S['months_since_last_demand'] >= 1)).sum()):,}",
              help="Recent parts with no sale last month — the false non-moving flags the thesis describes.")
    c3.metric("Revenue share of A-class parts",
              f"{S.loc[S['ABC'] == 'A', 'revenue'].sum() / S['revenue'].sum():.0%}",
              f"{(S['ABC'] == 'A').sum():,} parts")
    pick = st.multiselect("Filter pattern", sorted(S["pattern"].unique()))
    view = S[S["pattern"].isin(pick)] if pick else S
    st.dataframe(view.sort_values("revenue", ascending=False).head(2000))
    st.download_button("Download segmentation (CSV)", to_csv(S), "segmentation.csv")

S = st.session_state["S"]

# ================================================================== 3. FORECASTS
@st.cache_data(show_spinner="Selecting the best method per segment by backtest…")
def selection(monthly: pd.DataFrame, pattern: pd.Series, mm: dict, hold: int, metric: str, beta: float):
    return fc.select_methods(monthly, pattern, mm, holdout=hold, metric=metric, beta=beta)


with tabs[2]:
    st.header("Forecasts")
    f1, f2, f3, f4 = st.columns(4)
    mode = f1.radio("Method choice", ["Backtest-selected per segment", "Fixed map (Segmentation tab)"],
                    help="Edit F2: SES / Croston / SBA / TSB and α are chosen per segment by a rolling "
                         "backtest on the last months. Segments with < 20 parts keep the thesis default.")
    sel_metric = f2.selectbox("Selection metric", ["MAE", "RMSE", "MASE", "WAPE"], index=0)
    sel_hold = f3.slider("Selection holdout (months)", 3, 9, 6)
    beta = f4.slider("TSB probability smoothing β", 0.01, 0.9, 0.1, 0.01)
    if mode.startswith("Backtest"):
        sel = selection(monthly, S["pattern"], mm, sel_hold, sel_metric, beta)
        st.dataframe(sel.style.format({"alpha": "{:.2f}", "score": "{:.3f}", "default_score": "{:.3f}"}),
                     width="stretch")
        Fd, nxt, used = fc.forecast_selected(monthly, S["pattern"], sel, beta)
        alpha = 0.2
    else:
        alpha = st.slider("Smoothing α", 0.01, 0.9, 0.2, 0.01)
        Fd, nxt = fc.forecast_by_assignment(monthly, S["method"], {"alpha": alpha, "beta": beta})
        used = S["method"]
        sel = None
    sigma = fc.residual_sigma(monthly, Fd)
    st.session_state.update(Fd=Fd, nxt=nxt, sigma=sigma, alpha=alpha, beta=beta, used=used, sel=sel)
    out = S[["description", "pattern", "movement"]].copy()
    out["method"] = used
    out["forecast_next_month"] = nxt
    out["sigma_monthly"] = sigma
    out["last_3m_avg"] = monthly.iloc[:, -3:].mean(axis=1)
    out["MA12 (current practice)"] = monthly.iloc[:, -12:].mean(axis=1)
    st.metric(f"Total forecast units for {Fd.columns[-1]}", f"{nxt.sum():,.0f}")
    part = st.selectbox("Inspect a part", S.sort_values("revenue", ascending=False).index[:3000],
                        format_func=lambda m: f"{m} — {S.at[m, 'description']} ({S.at[m, 'pattern']})")
    hist = monthly.loc[part]
    fig = go.Figure()
    fig.add_bar(x=[str(p) for p in hist.index], y=hist.values, name="Actual")
    fig.add_scatter(x=[str(p) for p in Fd.columns], y=Fd.loc[part].values, name=f"{used[part]} fitted",
                    mode="lines+markers")
    fig.add_scatter(x=[str(p) for p in Fd.columns], y=fc.fitted(hist.values[None, :], "MA12")[0],
                    name="MA12 (current)", line=dict(dash="dot"))
    st.plotly_chart(fig, width="stretch")
    st.dataframe(out.sort_values("forecast_next_month", ascending=False).head(2000))
    st.download_button("Download forecasts (CSV)", to_csv(out), "forecasts.csv")

# ================================================================== 4. BACKTEST
with tabs[3]:
    st.header("Backtest")
    st.caption("Rolling-origin backtest. Segments are re-computed on the training window only, so "
               "there is no look-ahead. Point-error metrics alone favour forecasting zero for "
               "intermittent parts, so an inventory-replay backtest is included as well.")
    b1, b2, b3 = st.columns(3)
    hold = b1.slider("Holdout months", 3, 9, 6)
    horizon = b2.selectbox("Horizon (months summed)", [1, 2, 3], index=0)
    metric = b3.selectbox("Rank by", ["MAE", "RMSE", "WAPE", "MASE", "Bias (ME)"])
    train = monthly.iloc[:, :-hold]
    Str = seg.segment(train, master, adi_cut=adi_cut, cv2_cut=cv2_cut, fast_min_share=fast,
                      nonmoving_months=int(nm), new_part_months=int(newm), method_map=mm)
    act = monthly[train.sum(axis=1) > 0]
    Str = Str.loc[act.index]
    if st.button("Run backtest", type="primary"):
        with st.spinner("Backtesting all methods…"):
            r = fc.backtest(act, Str["pattern"], holdout=hold, horizon=horizon,
                            alpha=0.2, beta=st.session_state["beta"], assigned=Str["method"])
            # nested selection: choose methods on the training data only, then test on the holdout
            sel_tr = fc.select_methods(train[train.sum(axis=1) > 0], Str["pattern"], mm,
                                       holdout=min(6, train.shape[1] - 6), beta=st.session_state["beta"])
            sel_m = Str["pattern"].map(sel_tr["method"])
            simres = sim.compare(act, Str["unit_cost"], Str["pattern"],
                                 {"Backtest-selected (F2)": sel_m, "Thesis fixed map": Str["method"],
                                  "MA12 (current practice)": "MA12", "SES": "SES", "SBA": "SBA", "TSB": "TSB"},
                                 holdout=hold, alpha=0.3, beta=st.session_state["beta"])
            st.session_state["bt_sel"] = sel_tr
        st.session_state["bt"] = (r, simres, metric)
    if "bt" in st.session_state:
        r, simres, _ = st.session_state["bt"]
        if "bt_sel" in st.session_state:
            st.markdown("**Methods selected on the training window only (used in the replay below):**")
            st.dataframe(st.session_state["bt_sel"])
        st.subheader("Thesis fixed method map vs current practice (12-month average)")
        st.dataframe(r["assigned_overall"].set_index("method").style.format("{:.3f}"))
        ser = r["assigned_series"]
        st.plotly_chart(px.line(ser.melt(id_vars=["origin", "method"], value_vars=["forecast"]).assign(
            series=lambda d: d["method"]).pipe(lambda d: pd.concat([d, ser[ser["method"] == ser["method"].iloc[0]][
                ["origin", "actual"]].rename(columns={"actual": "value"}).assign(series="Actual")])),
            x="origin", y="value", color="series", markers=True,
            title="Total units: actual vs forecast at each origin"), width="stretch")
        st.subheader(f"Every method by segment ({metric}, lower is better)")
        piv = r["by_segment"].pivot(index="segment", columns="method", values=metric)
        st.dataframe(piv.style.format("{:.3f}").highlight_min(axis=1, color="#c6efce"))
        best = piv.abs().idxmin(axis=1) if metric == "Bias (ME)" else piv.idxmin(axis=1)
        st.write("**Best method per segment on this metric:**", best.to_dict())
        st.subheader("Inventory-replay backtest (order-up-to at 95% service, 1-month lead time)")
        st.caption("Each policy is replayed through the holdout months with lost sales. "
                   "A good method gives a higher fill rate for less inventory.")
        fr = simres.pivot(index="segment", columns="policy", values="fill_rate")
        iv = simres.pivot(index="segment", columns="policy", values="avg_inventory_value")
        x1, x2 = st.columns(2)
        x1.markdown("Fill rate"); x1.dataframe(fr.style.format("{:.1%}"))
        x2.markdown("Average inventory value (₱)"); x2.dataframe(iv.style.format("₱{:,.0f}"))
        allrow = simres[simres["segment"] == "All"]
        st.plotly_chart(px.scatter(allrow, x="avg_inventory_value", y="fill_rate", text="policy",
                                   title="Service vs inventory: all parts"), width="stretch")
        st.download_button("Download per-part backtest (CSV)", r["per_part"].to_csv(index=False).encode(),
                           "backtest_per_part.csv")

# ================================================================== 5. MILP
@st.cache_data(show_spinner="Building candidate stock levels (about 20 seconds; cached afterwards)…")
def candidates(inputs: pd.DataFrame, R: float, L: float):
    return opt.build_candidates(inputs, opt.Params(review_period=R, lead_time=L))


@st.cache_data
def phi_table(lines: pd.DataFrame, use_families: bool):
    fl = fleet.recent_fleet(VEHICLE_FILES) if use_families else None
    return fleet.part_phi(lines, fl, mode="average" if use_families else "accounts")


TEMPLATE = pd.DataFrame({"material": ["04152-YZZA1", "90915-YZZD2"], "on_hand": [120, 35], "on_order": [0, 10],
                         "lead_time": [1.0, 0.5], "volume": [0.002, 0.001], "critical": [True, False],
                         "pack_size": [1, 1], "salvage_value": [None, None], "unit_cost": [None, None]})

with tabs[4]:
    st.header("MILP stock-level, ordering & disposal optimisation")
    st.info("**Placeholder parameters.** TQA has not yet provided stock on hand, lead times or cost "
            "figures. Every input below is editable. Upload the part-attributes file when the data "
            "arrives: with stock on hand the output becomes order quantities plus a disposal list (M8).")
    st.download_button("Download part-attributes template (CSV)", TEMPLATE.to_csv(index=False).encode(),
                       "part_attributes_template.csv")
    with st.form("milp_form"):
        attr = st.file_uploader("Part attributes CSV (optional; or save it as knowledge/part_attributes.csv): material, on_hand, on_order, lead_time, "
                                "volume, critical, pack_size, salvage_value, unit_cost", type=["csv"])
        g = st.columns(4)
        R = g[0].number_input("Review period R (months)", 0.25, 6.0, 1.0, 0.25)
        L = g[1].number_input("Default lead time L (months)", 0.0, 6.0, 1.0, 0.25)
        scope_months = g[2].number_input("Optimise parts sold within last N months", 1, 24, 12)
        min_cost = g[3].number_input("Exclude parts with unit cost below ₱", 0.0, 1e5, 0.0)
        st.markdown("**Holding & obsolescence (annual rates)**")
        g = st.columns(6)
        r_cap = g[0].number_input("Capital cost r", 0.0, 1.0, 0.12, 0.01)
        r_s = g[1].number_input("Storage r_s", 0.0, 1.0, 0.05, 0.01)
        w0 = g[2].number_input("Obsolescence ω₀", 0.0, 1.0, 0.02, 0.01)
        w1 = g[3].number_input("ω₁ per idle month", 0.0, 0.2, 0.01, 0.005)
        wmax = g[4].number_input("ω_max", 0.0, 1.0, 0.5, 0.05)
        tau = g[5].number_input("Grace period τ (months)", 0.0, 24.0, 6.0)
        st.markdown("**Shortage, retention (M4) & ordering**")
        g = st.columns(6)
        eta = g[0].slider("η: share emergency-ordered", 0.0, 1.0, 0.5)
        eps = g[1].number_input("Emergency premium ε (× unit cost)", 0.0, 2.0, 0.2, 0.05)
        rho = g[2].number_input("ρ: P(stockout loses next visit)", 0.0, 1.0, 0.0, 0.05,
                                help="0 reproduces the thesis shortage cost. Raise it to test how much "
                                     "retention value justifies TQA's stock.")
        clv = g[3].number_input("CLV: after-sales value per visit (₱)", 0.0, 1e6, 3000.0, 500.0)
        A = g[4].number_input("Ordering cost A per line per cycle (₱)", 0.0, 1e4, 50.0)
        gamma = g[5].number_input("Fleet weight γ in service target", 0.0, 5.0, 0.0, 0.1)
        use_fam = st.checkbox("φ also uses vehicle families in recent TQA sales (M5)", value=False,
                              help="Off: φ = share of the part's service lines for institutional/fleet "
                                   "accounts. On: average with share on recently-sold vehicle families.")
        st.markdown("**Constraints (0 = none)**")
        g = st.columns(6)
        beta_star = g[0].slider("Service target β*", 0.0, 0.999, 0.95, 0.005)
        beta_crit = g[1].slider("Critical floor β_min", 0.0, 0.999, 0.98, 0.005)
        basis = g[2].selectbox("Budget basis (M3)", ["OH", "S"],
                               format_func=lambda x: {"OH": "Expected on-hand value", "S": "Peak (order-up-to)"}[x])
        B = g[3].number_input("Budget B (₱)", 0.0, 1e10, 0.0, 1e6)
        Bslow = g[4].number_input("Slow-moving cap B_slow (₱)", 0.0, 1e10, 0.0, 1e6)
        kappa = g[5].number_input("TMP cap κ (M7, × avg demand × P)", 0.0, 20.0, 0.0, 0.5,
                                  help="Levels above κ × average monthly demand × protection period are "
                                       "not allowed, mimicking TMP's 'irregular order' rejections.")
        g = st.columns(4)
        Nmax = g[0].number_input("Max stocked lines N_max", 0, 100000, 0)
        Omax = g[1].number_input("Max orders per cycle O_max", 0.0, 1e5, 0.0)
        Vcap = g[2].number_input("Warehouse volume V (needs 'volume')", 0.0, 1e9, 0.0)
        st.markdown("**Disposal of existing excess (M8, needs on_hand)**")
        g = st.columns(3)
        salv = g[0].number_input("Salvage value (× unit cost)", 0.0, 1.0, 0.05, 0.01)
        horizon_y = g[1].number_input("Years excess would otherwise be held", 0.5, 10.0, 3.0, 0.5)
        Dbud = g[2].number_input("Write-down budget (₱, 0 = none)", 0.0, 1e10, 0.0, 1e5)
        go_btn = st.form_submit_button("Optimise", type="primary")

    if go_btn:
        p = opt.Params(review_period=R, lead_time=L, capital_rate=r_cap, storage_rate=r_s, omega0=w0,
                       omega1=w1, omega_max=wmax, tau=tau, eta=eta, emergency_premium=eps, rho=rho, clv=clv,
                       order_cost=A, budget=B or None, budget_basis=basis, volume=Vcap or None,
                       slow_budget=Bslow or None, max_lines=int(Nmax) or None, max_orders=Omax or None,
                       service_target=beta_star, critical_floor=beta_crit, gamma=gamma,
                       tmp_kappa=kappa or None, salvage_rate=salv, excess_horizon_years=horizon_y,
                       disposal_budget=Dbud or None)
        att = None
        default_attr = Path(os.environ.get("TQA_ATTRIBUTES", DATA_DIR / "part_attributes.csv"))
        if attr is not None:
            att = pd.read_csv(attr, dtype={"material": str}).set_index("material")
        elif default_attr.exists():
            att = pd.read_csv(default_attr, dtype={"material": str}).set_index("material")
            st.toast(f"Using {default_attr.name}")
        phi = phi_table(lines, use_fam)["phi"]
        inp = opt.prepare_inputs(S, st.session_state["nxt"], st.session_state["sigma"], phi, att, p,
                                 scope_months=int(scope_months), min_unit_cost=min_cost)
        dist_cols = ["mu", "sigma", "unit_cost", "unit_margin", "months_since_last"] + \
                    [c for c in ["lead_time", "pack_size", "phi"] if c in inp]
        cand_all = opt.recost(candidates(inp[dist_cols], R, L), inp, p)
        cand = opt.apply_cap(cand_all, inp["avg_monthly"], p)
        with st.spinner("Solving MILP (LP bound, then exact MILP on the fractional parts)…"):
            res = opt.solve(inp, p, cand)
        P_i = (inp["lead_time"].fillna(L) if "lead_time" in inp else pd.Series(L, index=inp.index)) + R
        cur_lv = np.ceil(monthly.iloc[:, -12:].mean(axis=1).reindex(inp.index).fillna(0) * P_i)
        cur = opt.evaluate_levels(cand_all, cur_lv)
        st.session_state["milp"] = (res, inp, p, cur, att)

    if "milp" in st.session_state:
        res, inp, p, cur, att = st.session_state["milp"]
        if "plan" not in res:
            st.error(f"No solution: {res['message']}")
        else:
            sm = res["summary"]; cs = opt.plan_summary(cur, inp, p)
            st.success(f"{res['message']} Gap to the LP lower bound is {res['gap_vs_lp_bound']:.3%}. "
                       f"{sm['parts']:,} parts optimised.")
            if res.get("slack", 0) > 1e-6:
                st.warning(f"Service target or critical floors not fully met within the constraints "
                           f"(shortfall ξ = {res['slack']:,.2f} weighted units). Loosen the budget or TMP cap.")
            k = st.columns(5)
            k[0].metric("Annual cost (hold + short + order)", PHP.format(sm["annual_cost"]),
                        f"{sm['annual_cost'] - cs['annual_cost']:+,.0f} vs current", delta_color="inverse")
            k[1].metric("Weighted fill rate", f"{sm['fill_rate_weighted']:.1%}",
                        f"{(sm['fill_rate_weighted'] - cs['fill_rate_weighted']) * 100:+.1f} pts vs current")
            k[2].metric("Avg on-hand value", PHP.format(sm["avg_on_hand_value"]),
                        f"{sm['avg_on_hand_value'] - cs['avg_on_hand_value']:+,.0f}", delta_color="inverse")
            k[3].metric("Investment at order-up-to", PHP.format(sm["investment_at_S"]))
            k[4].metric("Stocked lines", f"{sm['stocked_lines']:,}", f"{sm['stocked_lines'] - cs['stocked_lines']:+,}")
            st.caption("'Current' = TQA's rule as described in the thesis: order up to the 12-month average "
                       "× protection period, priced with the same cost model.")
            comp = pd.DataFrame({"MILP": sm, "Current practice (12-mo avg × P)": cs}).T
            st.dataframe(comp.style.format("{:,.2f}"))
            plan = res["plan"].join(S[["description", "pattern", "movement"]], how="left")
            plan = plan.join(inp[["mu", "unit_cost"] + [c for c in ["phi", "on_hand", "on_order", "critical"] if c in inp]])
            plan["current_level"] = cur["S"]
            if "on_hand" in plan:
                plan["order_qty"] = opt.order_quantities(res["plan"], inp["on_hand"].fillna(0),
                                                         inp["on_order"] if "on_order" in inp else None)
                plan["order_value"] = plan["order_qty"] * plan["unit_cost"]
                d1, d2, d3 = st.columns(3)
                d1.metric("Order value this cycle", PHP.format(plan["order_value"].sum()))
                d2.metric("Units to dispose", f"{sm['dispose_units']:,.0f}")
                d3.metric("Write-down from disposal", PHP.format(sm["writedown"]))
            show = ["description", "pattern", "movement", "mu", "S", "current_level", "fill_rate", "OH", "ES",
                    "cost", "hold_cost", "short_cost", "order_cost", "unit_cost"] + \
                   [c for c in ["phi", "critical", "on_hand", "order_qty", "order_value", "dispose_qty",
                                "excess_kept", "writedown"] if c in plan]
            t1, t2, t3 = st.tabs(["Stocking plan", "Disposal list", "By segment"])
            t1.dataframe(plan[show].sort_values("cost", ascending=False).head(3000))
            t1.download_button("Download plan (CSV)", to_csv(plan[show]), "milp_plan.csv")
            if "on_hand" in plan:
                disp = plan[plan["dispose_qty"] > 1e-6].sort_values("writedown", ascending=False)
                t2.dataframe(disp[["description", "movement", "on_hand", "S", "dispose_qty", "writedown",
                                   "excess_kept", "unit_cost"]])
                t2.download_button("Download disposal list (CSV)", to_csv(disp), "disposal_list.csv")
            else:
                t2.info("Upload stock on hand to get the disposal list.")
            bypat = plan.groupby("pattern").apply(lambda g: pd.Series({
                "parts": len(g), "stocked": (g["S"] > 0).sum(),
                "avg_on_hand_value": (g["OH"] * g["unit_cost"]).sum(),
                "fill_rate": (g["fill_rate"] * g["mu"]).sum() / max(g["mu"].sum(), 1e-9)}), include_groups=False)
            t3.dataframe(bypat.style.format({"avg_on_hand_value": "₱{:,.0f}", "fill_rate": "{:.1%}"}))

            with st.expander("Trade-off curve and retention sensitivity"):
                which = st.radio("Sweep", ["Service target β*", "Retention ρ"], horizontal=True)
                if st.button("Run sweep (about 10 seconds)"):
                    pts = []
                    grid = [0.80, 0.85, 0.90, 0.93, 0.95, 0.97, 0.98, 0.99] if which.startswith("Service") \
                        else [0.0, 0.05, 0.1, 0.2, 0.3, 0.5]
                    for v in grid:
                        pp = opt.Params(**{**p.__dict__, ("service_target" if which.startswith("Service") else "rho"): v})
                        rr = opt.solve(inp, pp, opt.recost(res["candidates"], inp, pp))
                        if "summary" in rr:
                            pts.append({"value": v, **rr["summary"]})
                    pts = pd.DataFrame(pts)
                    st.plotly_chart(px.line(pts, x="avg_on_hand_value", y="fill_rate_weighted", markers=True,
                                            text="value", title=f"Stock value vs fill rate across {which}"),
                                    width="stretch")
                    st.dataframe(pts)

# ================================================================== 6. ABOUT
with tabs[5]:
    st.header("Model, assumptions and data gaps")
    st.markdown((HERE / "MODEL_NOTES.md").read_text() if (HERE / "MODEL_NOTES.md").exists() else "")
