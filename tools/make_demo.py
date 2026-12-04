"""Make the fake demo dataset in demo/. Nothing in it comes from TQA data.

All part numbers start with DEMO-, all names end with "(demo)", and the
customers and prices are invented. Run:  python tools/make_demo.py
"""
from pathlib import Path

import numpy as np
import pandas as pd

rng = np.random.default_rng(2024)
OUT = Path(__file__).resolve().parents[1] / "demo"
MONTHS = pd.period_range("2024-01", "2025-06", freq="M")   # 18 months
NAMES = ["Oil filter", "Air filter", "Cabin filter", "Brake pad set", "Brake disc", "Spark plug", "Wiper blade",
         "Drive belt", "Coolant 1L", "Engine oil 4L", "Gasket", "Clip", "Bolt", "Bulb", "Fuse", "Shock absorber",
         "Bushing", "Water pump", "Radiator hose", "Clutch disc", "Mirror glass", "Door handle", "Bumper cover",
         "Headlamp unit", "Sensor", "Relay", "Battery", "Timing belt", "Fuel filter", "Wheel bearing"]
CUSTOMERS = ["Walk-in customer"] * 6 + ["Demo Fleet Corp", "Sample Rent-a-Car Inc", "Example Logistics Inc",
                                         "Retail customer A (demo)", "Retail customer B (demo)"]
MODELS = ["Sedan A", "Sedan B", "SUV C", "Van D", "Pickup E"]



def monthly_qty(pattern: str, m: int) -> np.ndarray:
    """Units sold each month for one part, by demand pattern."""
    if pattern == "steady":
        return rng.poisson(rng.uniform(8, 40), m)
    if pattern == "uneven":
        return np.ceil(rng.gamma(0.7, rng.uniform(10, 30), m)).astype(int)
    if pattern == "occasional":
        return (rng.random(m) < rng.uniform(0.25, 0.5)) * rng.integers(1, 3, m)
    if pattern == "occasional_uneven":
        return (rng.random(m) < rng.uniform(0.2, 0.45)) * np.ceil(rng.lognormal(1.2, 1.0, m)).astype(int)
    q = np.zeros(m, int)          # rare: one month only
    q[rng.integers(m)] = rng.integers(1, 4)
    return q


PLAN = [("steady", 30), ("uneven", 15), ("occasional", 60), ("occasional_uneven", 30), ("rare", 25)]
rows, parts = [], []
n = 0
for pattern, k in PLAN:
    for _ in range(k):
        n += 1
        mat = f"DEMO-{n:04d}"
        name = f"{NAMES[n % len(NAMES)]} {chr(65 + n % 26)} (demo)"
        cost = float(np.round(rng.lognormal(6.5, 1.0), 2))        # about 700 pesos median
        q = monthly_qty(pattern, len(MONTHS))
        if n % 23 == 0:
            q[:12] = 0                                            # a new part
        if n % 19 == 0:
            q[-4:] = 0                                            # a part that stopped selling
        avg = max(q.mean(), 0.2)
        over = 10 if (pattern == "rare" and n % 3 == 0) else 8.0
        parts.append((mat, cost, int(round(avg * rng.uniform(0.3, over) + (4 if over == 10 else 0)))))
        for per, units in zip(MONTHS, q):
            while units > 0:
                u = int(min(units, rng.integers(1, 5)))
                units -= u
                rows.append({
                    "Invoice Creation Date": f"{per.year}-{per.month:02d}-{int(rng.integers(1, 28)):02d}",
                    "Customer Name": CUSTOMERS[int(rng.integers(len(CUSTOMERS)))],
                    "Order Type": "Z100",
                    "Material": mat,
                    "Material Description": name,
                    "Order Quantity": u,
                    "SRP Less Discount": round(u * cost * 1.35, 2),
                    "Purchased Cost (w/o VAT)": round(u * cost, 2),
                    "Model Text 1": MODELS[int(rng.integers(len(MODELS)))] if rng.random() < 0.7 else "",
                    "Cancelled Billing Indicator": "",
                })
sales = pd.DataFrame(rows).sort_values(["Invoice Creation Date", "Material"])
# a few returns (negative quantity), as in a real export
sales.loc[sales.sample(60, random_state=2).index, "Cancelled Billing Indicator"] = "X"
ret = sales.sample(40, random_state=1).copy()
ret["Order Type"] = "Z801"
for c in ["Order Quantity", "SRP Less Discount", "Purchased Cost (w/o VAT)"]:
    ret[c] = -ret[c].abs()
sales = pd.concat([sales, ret]).sort_values(["Invoice Creation Date", "Material"])
OUT.mkdir(exist_ok=True)
sales.to_csv(OUT / "demo_sales.csv", index=False)

stock = pd.DataFrame(parts, columns=["material", "unit_cost", "on_hand"])
stock["on_order"] = 0
stock["lead_time"] = 1
stock["critical"] = ["TRUE" if i < 5 else "FALSE" for i in range(len(stock))]
stock["pack_size"] = 1
stock["salvage_value"] = ""
stock[["material", "on_hand", "on_order", "lead_time", "critical", "pack_size", "salvage_value", "unit_cost"]] \
    .to_csv(OUT / "demo_stock.csv", index=False)
# the browser version (docs/) loads its own copy
WEB = OUT.parent / "docs" / "data"
if WEB.exists():
    for f in ["demo_sales.csv", "demo_stock.csv"]:
        (WEB / f).write_bytes((OUT / f).read_bytes())
print(len(sales), "sales lines,", len(stock), "parts")
