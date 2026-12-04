"""One planning session: load data, run the plan, answer the pages.

The Streamlit app keeps one Planner per browser session. The steps are the
same as the browser artifact (docs/py/webapp.py), so both give the same results.
"""
from __future__ import annotations

import io
import json
from pathlib import Path

import numpy as np
import pandas as pd

from . import fleet, forecasting as fc, optimization as opt, pipeline as pl, recommend as rec, \
    segmentation as seg, simulation as sim

STOCK_ALIASES = {"part number": "material", "part no": "material", "part_no": "material", "stock": "on_hand",
                 "on hand": "on_hand", "qty on hand": "on_hand", "on order": "on_order"}
PLAN_EXPORT = {"S": "recommended_max", "mu": "forecast_per_month", "fill_rate": "ready_when_asked"}


def read_upload(name: str, data: bytes) -> list[tuple[str, str, pd.DataFrame]]:
    """Raw tables (no header applied, all text) from one uploaded Excel or CSV file."""
    if name.lower().endswith(".csv"):
        try:
            rows = pd.read_csv(io.BytesIO(data), header=None, dtype=str, keep_default_na=False, na_values=[""],
                               on_bad_lines="skip", engine="python")
        except Exception:
            rows = pd.DataFrame()
        return [(name, "", rows)]
    try:
        books = pd.read_excel(io.BytesIO(data), sheet_name=None, header=None, dtype=str, engine="calamine")
    except Exception:
        books = pd.read_excel(io.BytesIO(data), sheet_name=None, header=None, dtype=str)
    return [(name, sheet, rows) for sheet, rows in books.items()]


class Planner:
    def __init__(self):
        self.st: dict = {}
        self.source = ""

    # ------------------------------------------------------------- data
    def _set(self, monthly, master, phi, caps, audit, lines=None, source=""):
        self.st = dict(monthly=monthly, master=master, phi=phi, caps=caps, audit=audit, lines=lines, stock=None)
        self.source = source

    @property
    def loaded(self) -> bool:
        return "monthly" in self.st

    @property
    def caps(self) -> dict:
        return self.st.get("caps", {})

    @property
    def audit(self) -> dict:
        return self.st.get("audit", {})

    def load_demo(self, base: str | Path, with_stock: bool = True):
        """The fake demo dataset (demo/demo_sales.csv and demo/demo_stock.csv). It holds no TQA data."""
        base = Path(base)
        caps, audit = self.load_tables(read_upload("demo_sales.csv", (base / "demo_sales.csv").read_bytes()))
        self.source = "demo"
        if with_stock and (base / "demo_stock.csv").exists():
            self.load_stock((base / "demo_stock.csv").read_bytes())
        return caps, audit

    def load_tables(self, tables: list[tuple[str, str, pd.DataFrame]]):
        """Raises ValueError with a plain message when the files cannot be used."""
        d = pl.build_from_tables(tables)
        caps = d["capabilities"]
        phi = fleet.part_phi(d["lines"]) if caps["has_customer"] else pd.DataFrame(
            {"phi_accounts": 0.0, "phi_families": np.nan}, index=d["monthly"].index)
        self._set(d["monthly"], d["master"], phi, caps, dict(d["audit"]), d["lines"], source="upload")
        return caps, self.audit

    def load_stock(self, data: bytes | None) -> dict:
        if not data or not data.strip():
            self.st["stock"] = None
            return {"rows": 0}
        att = pd.read_csv(io.BytesIO(data), dtype={"material": str})
        att.columns = [str(c).strip().lower() for c in att.columns]
        att = att.rename(columns={k: v for k, v in STOCK_ALIASES.items() if k in att.columns})
        if "material" not in att:
            return {"error": "The stock file needs a 'material' (part number) column."}
        att["material"] = att["material"].astype(str).str.strip()
        att = att.drop_duplicates("material").set_index("material")
        self.st["stock"] = att
        known = att.index.isin(self.st["monthly"].index)
        return {"rows": int(len(att)), "matched": int(known.sum()), "unmatched": int((~known).sum())}

    # ------------------------------------------------------------- plan
    @staticmethod
    def params(s: dict) -> opt.Params:
        keys = opt.Params().__dict__.keys()
        q = {k: v for k, v in s.items() if k in keys}
        for k in ("budget", "volume", "slow_budget", "max_lines", "max_orders", "tmp_kappa", "disposal_budget"):
            if not q.get(k):
                q[k] = None
        if q.get("max_lines"):
            q["max_lines"] = int(q["max_lines"])
        return opt.Params(**q)

    def run(self, s: dict | None = None) -> dict:
        s = s or {}
        ST = self.st
        M, caps, master = ST["monthly"], ST["caps"], ST["master"].copy()
        n = M.shape[1]
        S = seg.segment(M, master, nonmoving_months=min(12, max(2, n - 1)), new_part_months=min(6, max(1, n // 3)))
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
        if not caps["has_cost"]:
            S["unit_cost"] = 1.0
            S["unit_margin"] = 0.25
        S["unit_cost"] = S["unit_cost"].fillna(S["unit_cost"].median() if S["unit_cost"].notna().any() else 1.0)
        S["unit_margin"] = S["unit_margin"].fillna(0)
        p = self.params(s)
        phi = ST["phi"]["phi_accounts"].reindex(M.index).fillna(0)
        stock = ST.get("stock")
        inp = opt.prepare_inputs(S, nxt, sigma, phi, stock, p, scope_months=int(s.get("scope", 12)))
        inp["unit_cost"] = inp["unit_cost"].fillna(1.0)
        cand_all = opt.build_candidates(inp, p)
        cand = opt.apply_cap(cand_all, inp["avg_monthly"], p)
        res = opt.solve(inp, p, cand)
        if "plan" not in res:
            return {"error": f"The optimiser found no plan: {res['message']}"}
        has_stock = stock is not None and "on_hand" in inp and inp["on_hand"].notna().any()
        Pi = (inp["lead_time"].fillna(p.lead_time) if "lead_time" in inp else p.lead_time) + p.review_period
        if has_stock:
            cur_lv = inp["on_hand"].fillna(0)
            basis = "Stock on hand from your file"
        else:
            cur_lv = np.ceil(M.iloc[:, -12:].mean(axis=1).reindex(inp.index).fillna(0) * Pi)
            basis = (f"Estimated current rule: average monthly sales of the last {min(12, n)} months × "
                     f"{float(Pi.mean() if hasattr(Pi, 'mean') else Pi):g} months")
        cur = opt.evaluate_levels(cand_all, cur_lv)
        plan = res["plan"].join(inp[["mu", "unit_cost"] + [c for c in ["on_hand", "critical"] if c in inp]])
        plan = plan.join(S[["description"]], how="left")
        if has_stock:
            plan["order_qty"] = opt.order_quantities(res["plan"], inp["on_hand"].fillna(0),
                                                     inp["on_order"] if "on_order" in inp else None)
        S["recent3"] = M.iloc[:, -3:].mean(axis=1)
        S["prior"] = M.iloc[:, :-3].mean(axis=1) if n > 3 else 0.0
        out = rec.build(plan, S.assign(n_months=n), cur, p.review_period, has_stock)
        t = out.pop("table")
        t["n_months"] = n
        ST.update(S=S, Fd=Fd, nxt=nxt, sigma=sigma, used=used, sel=sel, plan=t, inp=inp, p=p, cand=cand,
                  cur=cur, beta=beta)
        out.update(basis=basis, has_stock=bool(has_stock), months=n, gap=res["gap_vs_lp_bound"],
                   slack=res.get("slack", 0), message=str(res["message"]),
                   methods=None if sel is None else sel[["method", "alpha", "parts", "source"]],
                   next_period=str(Fd.columns[-1]), review_period=p.review_period)
        ST["run"] = out
        return out

    @property
    def last_run(self) -> dict | None:
        return self.st.get("run")

    # ------------------------------------------------------------- pages
    def parts(self, action="All", group="All", lst="", q="") -> pd.DataFrame:
        t = self.st["plan"]
        if action and action != "All":
            t = t[t["action"] == action]
        if group and group != "All":
            t = t[t["group"] == group]
        if lst == "order" and "order_qty" in t:
            t = t[t["order_qty"] > 0]
        if lst == "clear" and "dispose_qty" in t:
            t = t[t["dispose_qty"] > 1e-6]
        q = (q or "").strip().upper()
        if q:
            t = t[t.index.str.upper().str.contains(q, regex=False) |
                  t["description"].fillna("").str.upper().str.contains(q, regex=False)]
        t = t.assign(change=(t["S"] - t["current_level"]))
        return t.reindex(t["change"].abs().sort_values(ascending=False).index)

    def part(self, material: str) -> dict:
        M, Fd, t, S = self.st["monthly"], self.st["Fd"], self.st["plan"], self.st["S"]
        r = t.loc[material] if material in t.index else None
        return {"material": material, "x": [str(c) for c in M.columns], "y": M.loc[material].tolist(),
                "fx": [str(c) for c in Fd.columns], "fy": Fd.loc[material].round(2).tolist(),
                "desc": str(S.at[material, "description"]),
                "group": rec.GROUP_NAMES.get(str(S.at[material, "pattern"]), ""),
                "method": str(self.st["used"][material]), "rec": r}

    def plan_csv(self) -> str:
        t = self.st["plan"]
        cols = ["description", "group_name", "action", "current_level", "S", "mu", "fill_rate", "reason"] + \
               [c for c in ["on_hand", "order_qty", "dispose_qty"] if c in t]
        return t[cols].rename(columns=PLAN_EXPORT).to_csv()

    def analyst(self, run_backtest=False) -> dict:
        ST = self.st
        S = ST["S"]
        pts = S[S["demand_months"] >= 2][["ADI", "CV2", "pattern", "description"]].copy()
        pts["CV2"] = pts["CV2"].clip(lower=1e-3)
        pts = pts.sample(min(3000, len(pts)), random_state=0)
        out = {"summary": seg.summary(S), "points": pts, "methods": ST["sel"]}
        if run_backtest and ST["caps"]["backtest"]:
            M = ST["monthly"]
            hold = ST["caps"]["holdout"]
            train = M.iloc[:, :-hold]
            Str = seg.segment(train, ST["master"])
            act = M[train.sum(axis=1) > 0]
            Str = Str.loc[act.index]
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
                "fill": simres.pivot(index="segment", columns="policy", values="fill_rate"),
                "stock": simres.pivot(index="segment", columns="policy", values="avg_inventory_value"),
                "mae": r["by_segment"].pivot(index="segment", columns="method", values="MAE"),
            }
            ST["backtest"] = out["backtest"]
        elif "backtest" in ST:
            out["backtest"] = ST["backtest"]
        return out
