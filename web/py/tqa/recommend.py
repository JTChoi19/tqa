"""Turns the MILP plan into decisions a parts manager can act on.

Wording follows ASD-STE100 (Simplified Technical English): short sentences,
active voice, one instruction per sentence.
"""
from __future__ import annotations

import numpy as np
import pandas as pd

GROUP_NAMES = {
    "Smooth": "Steady sellers",
    "Erratic": "Steady sellers, uneven amounts",
    "Intermittent": "Occasional sellers",
    "Lumpy": "Occasional sellers, uneven amounts",
    "Sparse": "Rare parts (sold in 1 month only)",
}
GROUP_HELP = {
    "Smooth": "These parts sell almost every month in similar amounts.",
    "Erratic": "These parts sell almost every month, but the amount changes a lot.",
    "Intermittent": "These parts do not sell every month. The amount is usually similar.",
    "Lumpy": "These parts do not sell every month. The amount changes a lot.",
    "Sparse": "These parts sold in only 1 month of the data.",
}
ACTIONS = ["Stop stocking", "Keep less", "Keep more", "Start stocking", "No change"]
ACTION_HELP = {
    "Stop stocking": "Do not keep these parts on the shelf. Order a part when a customer asks for it.",
    "Keep less": "Keep fewer units of these parts. Use the new maximum when you order.",
    "Keep more": "Keep more units of these parts. Customers wait too often at the current level.",
    "Start stocking": "Start to keep these parts on the shelf. Customers ask for them often enough.",
    "No change": "The current level is correct.",
}


def classify(rec: pd.Series, cur: pd.Series) -> pd.Series:
    rec, cur = rec.fillna(0), cur.fillna(0)
    return pd.Series(np.select(
        [(cur > 0) & (rec == 0), (rec == 0) & (cur == 0), (cur == 0) & (rec > 0), rec > cur, rec < cur],
        ["Stop stocking", "No change", "Start stocking", "Keep more", "Keep less"], "No change"), index=rec.index)


def reason(row) -> str:
    a, mu, dm, n = row["action"], row["mu"], row["demand_months"], row["n_months"]
    sold = f"Sold in {int(dm)} of {int(n)} months. Forecast: {mu:.1f} units a month."
    why = {
        "Stop stocking": "Sales are rare. A shelf stock costs more than a special order when a customer asks.",
        "Keep less": "The current level is more than the expected sales need.",
        "Keep more": "The current level is too low. Customers wait too often.",
        "Start stocking": "Customers ask for this part often. A small stock prevents waits.",
        "No change": "The current level is correct.",
    }[a]
    if row.get("sales_drop", False):
        why = "Sales fell to almost zero in the last 3 months. A newer part may replace this part."
        if a == "Stop stocking":
            why += " Do not order more. Sell the remaining stock first."
    return f"{sold} {why}"


def build(plan: pd.DataFrame, seg: pd.DataFrame, current: pd.DataFrame, review_months: float,
          has_stock: bool) -> dict:
    """plan: MILP plan indexed by material (S, OH, fill_rate, cost, mu...)
    current: same cost model evaluated at the current level (S, OH, fill_rate, cost)."""
    p = plan.copy()
    n_months = int(seg["demand_months"].max()) if len(seg) else 0
    p["current_level"] = current["S"].reindex(p.index).fillna(0)
    p["action"] = classify(p["S"], p["current_level"])
    p["group"] = seg["pattern"].reindex(p.index)
    p["group_name"] = p["group"].map(GROUP_NAMES)
    p["demand_months"] = seg["demand_months"].reindex(p.index).fillna(0)
    p["n_months"] = int(seg["n_months"].iloc[0]) if "n_months" in seg and len(seg) else n_months
    p["months_cover"] = np.where(p["mu"] > 0, p["S"] / p["mu"].where(p["mu"] > 0), np.nan)
    if "recent3" in seg and "prior" in seg:
        p["sales_drop"] = (seg["recent3"].reindex(p.index) < 0.1 * seg["prior"].reindex(p.index)) & \
                          (seg["prior"].reindex(p.index) >= 1)
    p["reason"] = p.apply(reason, axis=1)

    w = p["mu"].clip(lower=0)
    cw = current["fill_rate"].reindex(p.index)
    head = {
        "lines_now": int((p["current_level"] > 0).sum()),
        "lines_rec": int((p["S"] > 0).sum()),
        "units_now": float(current["OH"].reindex(p.index).fillna(0).sum()),
        "units_rec": float(p["OH"].sum()),
        "ready_now": float((w * cw).sum() / max(w.sum(), 1e-9)),
        "ready_rec": float((w * p["fill_rate"]).sum() / max(w.sum(), 1e-9)),
        "cost_now": float(current["cost"].reindex(p.index).sum()),
        "cost_rec": float(p["cost"].sum()),
        "parts": int(len(p)),
    }
    counts = p["action"].value_counts().reindex(ACTIONS, fill_value=0)
    actions = []
    for a in ACTIONS:
        g = p[p["action"] == a]
        actions.append({"action": a, "help": ACTION_HELP[a], "parts": int(len(g)),
                        "units_change": float((g["S"] - g["current_level"]).sum()),
                        "cost_change": float((g["cost"] - current["cost"].reindex(g.index)).sum())})
    rules = []
    for grp, g in p.groupby("group"):
        stocked = g[g["S"] > 0]
        share = len(stocked) / max(len(g), 1)
        cover = float(stocked["months_cover"].median()) if len(stocked) else 0.0
        if share < 0.2:
            rule = ("Do not keep these parts in stock. Order a part when a customer asks for it. "
                    f"Exception: keep stock of the {len(stocked):,} parts that the list shows.")
        else:
            rule = (f"Keep about {cover:.1f} months of expected sales on the shelf. "
                    f"Check the stock and order every {review_months:g} month{'s' if review_months != 1 else ''}.")
            if share < 0.9:
                rule += f" Do not keep the other {len(g) - len(stocked):,} parts. Order them when a customer asks."
        rules.append({"group": grp, "name": GROUP_NAMES.get(grp, grp), "help": GROUP_HELP.get(grp, ""),
                      "parts": int(len(g)), "stocked": int(len(stocked)), "share_stocked": share,
                      "lines_now": int((g["current_level"] > 0).sum()),
                      "months_cover": cover, "rule": rule,
                      "units_now": float(g["current_level"].sum()), "units_rec": float(g["S"].sum())})
    extra = {}
    if has_stock and "order_qty" in p:
        o = p[p["order_qty"] > 0]
        extra["order"] = {"parts": int(len(o)), "units": float(o["order_qty"].sum()),
                          "value": float((o["order_qty"] * o["unit_cost"]).sum())}
    if has_stock and "dispose_qty" in p:
        d = p[p["dispose_qty"] > 1e-6]
        extra["clear"] = {"parts": int(len(d)), "units": float(d["dispose_qty"].sum()),
                          "writedown": float(d["writedown"].sum())}
    return {"headline": head, "actions": actions, "rules": rules, "extra": extra, "table": p}
