"""Glue between the browser page and the tqa modules (Pyodide or CPython).
Public functions take and return JSON strings."""
import io
import json
import numpy as np
import pandas as pd
from tqa import (pipeline as pl, segmentation as seg, forecasting as fc, optimization as opt,
                 simulation as sim, fleet, recommend as rec)

ST = {}


def _rec(df, cols=None, n=None, index_name="material"):
    d = df if cols is None else df[[c for c in cols if c in df]]
    if n:
        d = d.head(n)
    d = d.reset_index().rename(columns={"index": index_name})
    d = d.replace([np.inf, -np.inf], np.nan)
    return json.loads(d.to_json(orient="split", double_precision=3))


def _set_data(monthly, master, phi, caps, audit, lines=None):
    ST.clear()
    ST.update(monthly=monthly, master=master, phi=phi, caps=caps, audit=audit, lines=lines, stock=None)


def load_demo(base="data"):
    """The fake demo dataset. It holds no TQA data."""
    out = json.loads(load_upload(json.dumps([{"file": "demo_sales.csv", "sheet": "", "path": f"{base}/demo_sales.csv"}])))
    out["source"] = "demo"
    return json.dumps(out, default=str)


def load_demo_stock(base="data"):
    return load_stock(open(f"{base}/demo_stock.csv").read())


def load_upload(manifest_json):
    """manifest = [{"file":..., "sheet":..., "path":...}] of CSV text written by the page."""
    man = json.loads(manifest_json)
    tables = []
    for t in man:
        try:
            rows = pd.read_csv(t["path"], header=None, dtype=str, keep_default_na=False, na_values=[""],
                               on_bad_lines="skip", engine="python")
        except Exception as e:  # empty or unreadable sheet
            rows = pd.DataFrame()
        tables.append((t["file"], t.get("sheet", ""), rows))
    try:
        d = pl.build_from_tables(tables)
    except ValueError as e:
        return json.dumps({"error": str(e)})
    caps = d["capabilities"]
    phi = fleet.part_phi(d["lines"]) if caps["has_customer"] else pd.DataFrame(
        {"phi_accounts": 0.0, "phi_families": np.nan}, index=d["monthly"].index)
    audit = {k: v for k, v in d["audit"].items()}
    _set_data(d["monthly"], d["master"], phi, caps, audit, d["lines"])
    return json.dumps({"caps": caps, "audit": audit, "source": "upload"}, default=str)


def load_stock(csv_text):
    if not csv_text.strip():
        ST["stock"] = None
        return json.dumps({"rows": 0})
    att = pd.read_csv(io.StringIO(csv_text), dtype={"material": str})
    att.columns = [str(c).replace('\ufeff', '').strip().lower() for c in att.columns]
    alias = {"part number": "material", "part no": "material", "part_no": "material", "stock": "on_hand",
             "on hand": "on_hand", "qty on hand": "on_hand", "on order": "on_order"}
    att = att.rename(columns={k: v for k, v in alias.items() if k in att.columns})
    if "material" not in att:
        return json.dumps({"error": "The stock file needs a 'material' (part number) column."})
    att["material"] = att["material"].astype(str).str.strip()
    att = att.drop_duplicates("material").set_index("material")
    ST["stock"] = att
    known = att.index.isin(ST["monthly"].index)
    return json.dumps({"rows": int(len(att)), "matched": int(known.sum()), "unmatched": int((~known).sum()),
                       "columns": [c for c in att.columns]})


def _params(p):
    keys = opt.Params().__dict__.keys()
    q = {k: v for k, v in p.items() if k in keys}
    for k in ("budget", "volume", "slow_budget", "max_lines", "max_orders", "tmp_kappa", "disposal_budget"):
        if not q.get(k):
            q[k] = None
    if q.get("max_lines"):
        q["max_lines"] = int(q["max_lines"])
    return opt.Params(**q)


def _now_from_stock(cur, inp, level):
    """The real stock on the day of the file, in place of the nearest level that the model can choose."""
    c, day = cur.reindex(inp.index).copy(), 12 / 365.25
    oh, mu, sg = inp["on_hand"].fillna(0).clip(lower=0), inp["mu"].fillna(0).clip(lower=0), inp["sigma"].fillna(0).clip(lower=0)
    m = mu * day
    var = np.maximum(sg ** 2, mu) * day
    short = np.asarray(opt._loss_vec(oh.to_numpy(float), m.to_numpy(float), var.to_numpy(float)), float)
    fill = np.where(mu > 0, np.where(oh > 0, np.clip(1 - short / np.where(m > 0, m, 1), 0, 1), 0.0), 1.0)
    c["cost"] = c["h"] * oh + 12 * mu * (1 - fill) * c["s"] + c["order_cost"]
    c["S"], c["OH"], c["fill_rate"] = level.clip(lower=0), oh, fill
    return c


def run(settings_json="{}"):
    s = json.loads(settings_json)
    M, caps, master = ST["monthly"], ST["caps"], ST["master"].copy()
    n = M.shape[1]
    # --- segmentation
    S = seg.segment(M, master, nonmoving_months=min(12, max(2, n - 1)), new_part_months=min(6, max(1, n // 3)))
    # --- forecasting (backtest-selected when there is enough history)
    beta = 0.1
    if caps["forecast_selection"]:
        sel = fc.select_methods(M, S["pattern"], seg.DEFAULT_METHOD_MAP, holdout=caps["holdout"], beta=beta)
        Fd, nxt, used = fc.forecast_selected(M, S["pattern"], sel, beta)
    else:
        sel = None
        Fd, nxt = fc.forecast_by_assignment(M, S["method"], {"alpha": 0.3, "beta": beta})
        used = S["method"]
    sigma = fc.residual_sigma(M, Fd, burn_in=3 if n >= 8 else 1)
    sigma = sigma.fillna(np.sqrt(nxt.clip(lower=0)))
    # --- MILP inputs (relative unit costs of 1 when the data has no cost column)
    if not caps["has_cost"]:
        S["unit_cost"] = 1.0
        S["unit_margin"] = 0.25
    S["unit_cost"] = S["unit_cost"].fillna(S["unit_cost"].median() if S["unit_cost"].notna().any() else 1.0)
    S["unit_margin"] = S["unit_margin"].fillna(0)
    p = _params(s)
    phi = ST["phi"]["phi_accounts"].reindex(M.index).fillna(0)
    stock = ST.get("stock")
    inp = opt.prepare_inputs(S, nxt, sigma, phi, stock, p, scope_months=int(s.get("scope", 12)))
    inp["unit_cost"] = inp["unit_cost"].fillna(1.0)
    cand_all = opt.build_candidates(inp, p)
    cand = opt.apply_cap(cand_all, inp["avg_monthly"], p)
    res = opt.solve(inp, p, cand)
    if "plan" not in res:
        return json.dumps({"error": f"The optimiser found no plan: {res['message']}"})
    # --- current level: stock on hand if given, else the 12-month-average rule
    has_stock = stock is not None and "on_hand" in inp and inp["on_hand"].notna().any()
    Pi = (inp["lead_time"].fillna(p.lead_time) if "lead_time" in inp else p.lead_time) + p.review_period
    if has_stock:
        on_order = inp["on_order"].fillna(0) if "on_order" in inp else 0.0
        cur_lv = inp["on_hand"].fillna(0) + on_order
        basis = "Stock on hand and on order from your file"
    else:
        cur_lv = np.ceil(M.iloc[:, -12:].mean(axis=1).reindex(inp.index).fillna(0) * Pi)
        basis = f"Estimated current rule: average monthly sales of the last {min(12, n)} months × {float(Pi.mean() if hasattr(Pi, 'mean') else Pi):g} months"
    cur = opt.evaluate_levels(cand_all, cur_lv)
    if has_stock:
        cur = _now_from_stock(cur, inp, cur_lv)
    plan = res["plan"].join(inp[["mu", "unit_cost"] + [c for c in ["on_hand", "critical"] if c in inp]])
    plan = plan.join(S[["description"]], how="left")
    if has_stock:
        plan["order_qty"] = opt.order_quantities(res["plan"], inp["on_hand"].fillna(0),
                                                 inp["on_order"] if "on_order" in inp else None)
    S.attrs["n_months"] = n
    S["recent3"] = M.iloc[:, -3:].mean(axis=1)
    S["prior"] = M.iloc[:, :-3].mean(axis=1) if n > 3 else 0.0
    out = rec.build(plan, S.assign(n_months=n), cur, p.review_period, has_stock)
    t = out.pop("table")
    if has_stock:  # lines on the shelf now: stock on hand only, without the stock on order
        shelf = (inp["on_hand"].fillna(0) > 0).reindex(t.index)
        out["headline"]["lines_now"] = int(shelf.sum())
        for g in out["rules"]:
            g["lines_now"] = int(shelf[t["group"] == g["group"]].sum())
    t["n_months"] = n
    ST.update(S=S, Fd=Fd, nxt=nxt, sigma=sigma, used=used, sel=sel, plan=t, inp=inp, p=p, cand=cand,
              cur=cur, beta=beta)
    out.update(basis=basis, has_stock=bool(has_stock), months=n, gap=res["gap_vs_lp_bound"],
               slack=res.get("slack", 0), message=str(res["message"]),
               methods=None if sel is None else _rec(sel[["method", "alpha", "parts", "source"]], index_name="group"),
               next_period=str(Fd.columns[-1]))
    return json.dumps(out, default=float)


def parts(filter_json="{}"):
    f = json.loads(filter_json)
    t = ST["plan"]
    if f.get("action") and f["action"] != "All":
        t = t[t["action"] == f["action"]]
    if f.get("group") and f["group"] != "All":
        t = t[t["group"] == f["group"]]
    if f.get("list") == "order" and "order_qty" in t:
        t = t[t["order_qty"] > 0]
    if f.get("list") == "clear" and "dispose_qty" in t:
        t = t[t["dispose_qty"] > 1e-6]
    q = (f.get("q") or "").strip().upper()
    if q:
        t = t[t.index.str.upper().str.contains(q, regex=False) |
              t["description"].fillna("").str.upper().str.contains(q, regex=False)]
    t = t.assign(change=(t["S"] - t["current_level"]))
    t = t.reindex(t["change"].abs().sort_values(ascending=False).index)
    cols = ["description", "group_name", "action", "current_level", "S", "change", "mu", "fill_rate"] + \
           [c for c in ["on_hand", "order_qty", "dispose_qty"] if c in t]
    return json.dumps({"total": int(len(t)), "rows": _rec(t, cols, 300)})


def part(material):
    M, Fd, t = ST["monthly"], ST["Fd"], ST["plan"]
    h = M.loc[material]
    r = t.loc[material] if material in t.index else None
    return json.dumps({
        "material": material, "x": [str(c) for c in M.columns], "y": h.tolist(),
        "fx": [str(c) for c in Fd.columns], "fy": Fd.loc[material].round(2).tolist(),
        "desc": str(ST["S"].at[material, "description"]),
        "group": rec.GROUP_NAMES.get(str(ST["S"].at[material, "pattern"]), ""),
        "method": str(ST["used"][material]),
        "rec": None if r is None else {k: (None if pd.isna(r[k]) else (float(r[k]) if isinstance(r[k], (int, float, np.number)) else str(r[k])))
                                       for k in ["action", "current_level", "S", "mu", "fill_rate", "reason"]
                                       + [c for c in ["on_hand", "order_qty", "dispose_qty"] if c in t]},
    })


def plan_csv():
    t = ST["plan"]
    cols = ["description", "group_name", "action", "current_level", "S", "mu", "fill_rate", "reason"] + \
           [c for c in ["on_hand", "order_qty", "dispose_qty"] if c in t]
    return t[cols].rename(columns={"S": "recommended_max", "mu": "forecast_per_month",
                                   "fill_rate": "ready_when_asked"}).to_csv()


def analyst(bt_json="{}"):
    """How it works: segmentation map, method selection, and the backtest (on request)."""
    S = ST["S"]
    pts = S[S["demand_months"] >= 2][["ADI", "CV2", "pattern", "description"]].copy()
    pts["CV2"] = pts["CV2"].clip(lower=1e-3)
    pts = pts.sample(min(3000, len(pts)), random_state=0)
    out = {"summary": _rec(seg.summary(S), index_name="group"), "points": _rec(pts),
           "methods": None if ST["sel"] is None else _rec(ST["sel"], index_name="group")}
    b = json.loads(bt_json)
    if b.get("run") and ST["caps"]["backtest"]:
        M = ST["monthly"]; hold = ST["caps"]["holdout"]
        train = M.iloc[:, :-hold]
        Str = seg.segment(train, ST["master"])
        act = M[train.sum(axis=1) > 0]; Str = Str.loc[act.index]
        uc = Str["unit_cost"].fillna(1.0) if ST["caps"]["has_cost"] else pd.Series(1.0, index=Str.index)
        sel_tr = fc.select_methods(train[train.sum(axis=1) > 0], Str["pattern"], seg.DEFAULT_METHOD_MAP,
                                   holdout=min(hold, max(3, train.shape[1] - 6)), beta=ST["beta"])
        simres = sim.compare(act, uc, Str["pattern"],
                             {"Recommended methods": Str["pattern"].map(sel_tr["method"]),
                              "Thesis fixed map": Str["method"], "Current rule (12-month average)": "MA12"},
                             holdout=hold, alpha=0.3, beta=ST["beta"])
        r = fc.backtest(act, Str["pattern"], holdout=hold, alpha=0.2, beta=ST["beta"], assigned=Str["method"])
        out["backtest"] = {
            "holdout": hold,
            "fill": _rec(simres.pivot(index="segment", columns="policy", values="fill_rate"), index_name="group"),
            "stock": _rec(simres.pivot(index="segment", columns="policy", values="avg_inventory_value"), index_name="group"),
            "mae": _rec(r["by_segment"].pivot(index="segment", columns="method", values="MAE"), index_name="group"),
        }
    return json.dumps(out, default=float)
