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

# Dead and slow stock (added for the dead stock page). A second random stream keeps the parts above unchanged.
# DEMO-0161..0172: last sale 12 or more months ago (dead). DEMO-0173..0182: last sale 6 to 11 months ago (slow).
# DEMO-0183..0190: on the shelf, but no sale in the data. Many fit "Wagon F", a demo model that left the fleet.
rng2 = np.random.default_rng(7)
dead_rows, dead_stock = [], []
for k in range(30):
    n = 161 + k
    mat = f"DEMO-{n:04d}"
    name = f"{NAMES[n % len(NAMES)]} {chr(65 + n % 26)} (demo)"
    cost = float(np.round(rng2.lognormal(6.8, 1.0), 2))
    if k < 12:
        last = int(rng2.integers(0, len(MONTHS) - 12))           # dead
    elif k < 22:
        last = int(rng2.integers(len(MONTHS) - 12, len(MONTHS) - 6))   # slow
    else:
        last = -1                                             # no sale in the data
    model = "Wagon F" if k % 3 != 2 else MODELS[k % len(MODELS)]
    for t in range(0, last + 1):
        if t != last and rng2.random() > 0.35:
            continue
        u = int(rng2.integers(1, 4))
        per = MONTHS[t]
        dead_rows.append({
            "Invoice Creation Date": f"{per.year}-{per.month:02d}-{int(rng2.integers(1, 28)):02d}",
            "Customer Name": CUSTOMERS[int(rng2.integers(len(CUSTOMERS)))],
            "Order Type": "Z100", "Material": mat, "Material Description": name, "Order Quantity": u,
            "SRP Less Discount": round(u * cost * 1.35, 2), "Purchased Cost (w/o VAT)": round(u * cost, 2),
            "Model Text 1": model, "Cancelled Billing Indicator": "",
        })
    salvage = round(cost * float(rng2.uniform(0.05, 0.3)), 2) if k % 2 == 0 else ""
    dead_stock.append((mat, cost, int(rng2.integers(2, 25)), salvage))
sales = pd.concat([sales, pd.DataFrame(dead_rows)]).sort_values(["Invoice Creation Date", "Material"], kind="stable")
# Workshop PMS visits (added for the customer retention page). Fake vehicles DEMOVIN0000001.., plates DEM1001..
# A third random stream keeps all rows above unchanged. Each PMS visit sells one oil filter and one engine oil.
rng3 = np.random.default_rng(11)
unit_cost = (sales[sales["Order Quantity"] > 0].groupby("Material")["Purchased Cost (w/o VAT)"].sum()
             / sales[sales["Order Quantity"] > 0].groupby("Material")["Order Quantity"].sum())
PMS_PARTS = ["DEMO-0030", "DEMO-0009"]          # "Oil filter E (demo)", "Engine oil 4L J (demo)"
pms_names = sales.drop_duplicates("Material").set_index("Material")["Material Description"]
ws_rows, ws_vehicles = [], []
for v in range(400):
    vin, plate = f"DEMOVIN{v + 1:07d}", f"DEM{1001 + v}"
    model = MODELS[int(rng3.integers(len(MODELS)))]
    fleet = rng3.random() < 0.2
    cust = "Demo Fleet Corp" if fleet else f"Private owner {v + 1:04d} (demo)"
    rate = float(rng3.lognormal(np.log(1100), 0.4))           # km per month
    keep = 0.80 if fleet else 0.68                             # chance to come back for the next PMS
    t, step = int(rng3.integers(0, len(MONTHS) - 2)), 1000
    ws_vehicles.append((vin, model, t, fleet))
    while t < len(MONTHS):
        km = int(step * float(rng3.uniform(0.95, 1.08)))
        per = MONTHS[t]
        day = int(rng3.integers(1, 28))
        for mat in PMS_PARTS:
            ws_rows.append({
                "Invoice Creation Date": f"{per.year}-{per.month:02d}-{day:02d}",
                "Customer Name": cust, "Order Type": "Z200", "Material": mat, "Material Description": pms_names[mat],
                "Order Quantity": 1, "SRP Less Discount": round(float(unit_cost[mat]) * 1.35, 2),
                "Purchased Cost (w/o VAT)": round(float(unit_cost[mat]), 2), "Model Text 1": f"{model} (demo)",
                "Cancelled Billing Indicator": "", "VIN": vin, "Lic. Plate No.": plate, "KM Reading": km,
                "Job Description": f"{step:,} KM CHECK-UP",
            })
        if rng3.random() > keep:
            break                                              # the owner does not come back
        nxt = 5000 if step == 1000 else step + 5000
        if rng3.random() < 0.08:
            nxt += 5000                                        # skips one step
        t += max(1, min(6, int(np.ceil((nxt - km) / rate)))) + int(rng3.integers(0, 2))
        step = nxt
sales = pd.concat([sales, pd.DataFrame(ws_rows)]).sort_values(["Invoice Creation Date", "Material"], kind="stable")
for c in ["VIN", "Lic. Plate No.", "Job Description"]:
    sales[c] = sales[c].fillna("")
sales["KM Reading"] = sales["KM Reading"].astype("Int64")

# Vehicle sales file (for "From sale to first service"). The 400 workshop vehicles were sold 0 to 1 month before
# their first visit. 160 more fake vehicles were sold but never came to the workshop.
rng4 = np.random.default_rng(13)
veh = []
for vin, model, t, fleet in ws_vehicles:
    veh.append((vin, model, max(0, t - int(rng4.integers(0, 2))), fleet))
for k in range(160):
    veh.append((f"DEMOVIN9{k + 1:06d}", MODELS[int(rng4.integers(len(MODELS)))], int(rng4.integers(0, len(MONTHS))), rng4.random() < 0.2))
vs_rows = []
for n_, (vin, model, t, fleet) in enumerate(sorted(veh, key=lambda x: (x[2], x[0]))):
    per = MONTHS[t]
    pay = "Corp. PO" if fleet else ["Cash", "Financing", "Financing", "Bank PO"][int(rng4.integers(4))]
    vs_rows.append({"ReleaseDate": f"{per.month}/{int(rng4.integers(1, 28))}/{per.year}", "CsNo": f"DC{n_ + 1:04d}",
                    "Frame #": vin, "CarModelName": f"{model} (demo)", "PaymentModeName": pay})
VEH = pd.DataFrame(vs_rows)

# material group (no random numbers, so the parts above stay the same)

# Margin check examples (added for the sales mix page). The list price and the discount become columns; the sales
# amounts above do not change. 8 parts get a discount of 25% or 30% of the list price. A fifth random stream adds
# a few clearance lines in the last 6 months: 3 parts sold below cost and 3 parts sold at a low margin.
rng5 = np.random.default_rng(17)
BELOW, LOW = ["DEMO-0021", "DEMO-0045", "DEMO-0068"], ["DEMO-0033", "DEMO-0057", "DEMO-0089"]
names = sales.drop_duplicates("Material").set_index("Material")["Material Description"]
cl_rows = []
for mat in BELOW + LOW:
    for _ in range(4):
        per = MONTHS[len(MONTHS) - 6 + int(rng5.integers(0, 6))]
        u = int(rng5.integers(1, 4))
        c = float(unit_cost[mat]) * u
        cl_rows.append({
            "Invoice Creation Date": f"{per.year}-{per.month:02d}-{int(rng5.integers(1, 28)):02d}",
            "Customer Name": "Walk-in customer", "Order Type": "Z100", "Material": mat,
            "Material Description": names[mat], "Order Quantity": u,
            "SRP Less Discount": round(c * (0.85 if mat in BELOW else 1.05), 2), "Purchased Cost (w/o VAT)": round(c, 2),
            "Original SRP": round(c * 1.35, 2),
        })
mats = sorted(m for m in sales["Material"].unique() if m <= "DEMO-0160")
HIGH = {mats[i]: (0.25 if k % 2 == 0 else 0.30) for k, i in enumerate(range(3, 160, 20))}
d = sales["Material"].map(HIGH).fillna(0.0)
sales["Original SRP"] = (sales["SRP Less Discount"] / (1 - d)).round(2)
cl = pd.DataFrame(cl_rows)
sales = pd.concat([sales, cl]).sort_values(["Invoice Creation Date", "Material"], kind="stable")
for c in ["VIN", "Lic. Plate No.", "Job Description", "Model Text 1", "Cancelled Billing Indicator"]:
    sales[c] = sales[c].fillna("")
sales["Discount Amount"] = -(sales["Original SRP"] - sales["SRP Less Discount"]).round(2)

GROUPS = {"filter": "Filters (demo)", "oil": "Oils and fluids (demo)", "coolant": "Oils and fluids (demo)",
          "brake": "Brake parts (demo)", "bulb": "Electrical (demo)", "fuse": "Electrical (demo)", "relay": "Electrical (demo)",
          "sensor": "Electrical (demo)", "battery": "Electrical (demo)", "headlamp": "Body parts (demo)",
          "bumper": "Body parts (demo)", "mirror": "Body parts (demo)", "door": "Body parts (demo)"}
sales["Material Group Desc."] = [next((g for k, g in GROUPS.items() if k in d.lower()), "General parts (demo)")
                                 for d in sales["Material Description"]]
OUT.mkdir(exist_ok=True)
sales.to_csv(OUT / "demo_sales.csv", index=False)
VEH.to_csv(OUT / "demo_vehicle_sales.csv", index=False)

stock = pd.DataFrame(parts, columns=["material", "unit_cost", "on_hand"])
stock["on_order"] = 0
stock["lead_time"] = 1
stock["critical"] = ["TRUE" if i < 5 else "FALSE" for i in range(len(stock))]
stock["pack_size"] = 1
stock["salvage_value"] = ""
extra = pd.DataFrame(dead_stock, columns=["material", "unit_cost", "on_hand", "salvage_value"])
extra["on_order"], extra["lead_time"], extra["critical"], extra["pack_size"] = 0, 1, "FALSE", 1
stock = pd.concat([stock, extra], ignore_index=True)
stock[["material", "on_hand", "on_order", "lead_time", "critical", "pack_size", "salvage_value", "unit_cost"]] \
    .to_csv(OUT / "demo_stock.csv", index=False)

# Purchase orders, goods receipts and the stock month file, with the column names of the SAP exports (added for the
# supply upload). A sixth random stream keeps the files above unchanged. Units come from the demo sales of each month.
rng6 = np.random.default_rng(23)
last_day = MONTHS[-1].end_time.normalize()
q_m = sales[(sales["Order Quantity"] > 0) & (sales["Cancelled Billing Indicator"] == "")].copy()
q_m["per"] = pd.PeriodIndex(q_m["Invoice Creation Date"].str[:7], freq="M")
q_m = q_m.groupby(["Material", "per"])["Order Quantity"].sum()
desc = sales.drop_duplicates("Material").set_index("Material")["Material Description"]
cost_of = stock.set_index("material")["unit_cost"]
VENDORS = [("9000000001", "DEMO PARTS SUPPLIER"), ("9000000002", "DEMO LOCAL WAREHOUSE")]
po_rows, gr_rows = [], []


def order(mat, units, day, wait, kind="ZD1", vendor=0, cancelled=False):
    """One order line, and its receipt when wait is not None and the receipt is before the end of the data."""
    po = f"DEMOPO{len(po_rows) + 1:05d}"
    got = None if wait is None or cancelled else day + pd.Timedelta(days=int(wait))
    if got is not None and got > last_day:
        got = None
    c = float(cost_of[mat])
    po_rows.append({"Vendor/supplying plant": " ".join(VENDORS[vendor]), "Document Date": day.date().isoformat(),
                    "Purchasing Document": po, "Material": mat, "Short Text": desc.get(mat, "Old part (demo)"),
                    "Order Quantity": units, "Net price": round(c, 2), "Deletion Indicator": "L" if cancelled else "",
                    "Price Unit": 1, "Still to be delivered (qty)": units if got is None and not cancelled else 0,
                    "Purchasing Doc. Type": kind})
    if got is not None:
        gr_rows.append({"Movement Type Text": "GR goods receipt", "Posting Date": got.date().isoformat(), "Material": mat,
                        "Material Description": desc.get(mat, "Old part (demo)"), "Qty in Un. of Entry": units,
                        "Material Document": f"DEMOGR{len(gr_rows) + 1:05d}", "Amount in LC": round(units * c, 2),
                        "Purchase Order": po, "Supplier": VENDORS[vendor][0], "Movement Type": 101})


for (mat, per), units in q_m.items():
    if mat not in cost_of.index:
        continue
    slow = int(mat[-4:]) % 17 == 0                            # these parts always come late
    k = 1 if units < 8 else int(rng6.integers(2, 5))
    for part_units in np.diff(np.linspace(0, int(units), k + 1).astype(int)):
        day = per.start_time.normalize() + pd.Timedelta(days=int(rng6.integers(0, 28)))
        wait = rng6.integers(20, 50) if slow else rng6.choice([0, 1, 1, 1, 2, 3, 6, 15], p=[.1, .2, .2, .2, .12, .1, .05, .03])
        order(mat, int(part_units), day, wait, "ZD2" if slow else "ZD1", int(int(mat[-4:]) % 10 == 0), rng6.random() < 0.03)
for mat in sorted(cost_of.index)[:8]:                         # old order lines that never came
    order(mat, int(rng6.integers(2, 9)), MONTHS[int(rng6.integers(2, 12))].start_time.normalize(), None)
po_out = pd.DataFrame(po_rows).sort_values(["Document Date", "Purchasing Document"], kind="stable")
gr_out = pd.DataFrame(gr_rows).sort_values(["Posting Date", "Material Document"], kind="stable")
total = {"Qty in Un. of Entry": gr_out["Qty in Un. of Entry"].sum(), "Amount in LC": round(gr_out["Amount in LC"].sum(), 2)}
gr_out = pd.concat([gr_out.astype(object), pd.DataFrame([total], dtype=object)])   # the export ends with a total row
sm = stock[["material", "on_hand", "unit_cost"]].copy()
# the Supply page needs some fast-moving parts with no stock (the first five) and with little stock (the next three)
top = q_m.groupby(level=0).agg(["size", "sum"]).query("size >= 12").sort_values("sum", ascending=False, kind="stable").index
sm.loc[sm["material"].isin(top[2:7]), "on_hand"] = 0
sm.loc[sm["material"].isin(top[7:10]), "on_hand"] = 1
use = q_m.unstack(fill_value=0).reindex(sm["material"]).fillna(0).astype(int).to_numpy()
smo = pd.DataFrame({"  Material": sm["material"], "Description": [desc.get(m, "Old part (demo)") for m in sm["material"]],
                    "Available Quantity": sm["on_hand"], "Matl Group": "GEN"})
avg = use[:, -6:].mean(axis=1)
smo["Movement Code"] = np.select([avg >= 10, avg >= 5, avg >= 2, avg >= 0.5, avg > 0], list("ABCDE"), "J")
smo["Current Demand"] = 0
for k in range(6):
    smo[f" Period {k + 1}"] = use[:, -1 - k]
smo["  Average"] = avg.round(2)
smo["        MAP"] = sm["unit_cost"]
smo["Available Amount"] = (sm["on_hand"] * sm["unit_cost"]).round(2)
po_out.to_csv(OUT / "demo_orders.csv", index=False)
gr_out.to_csv(OUT / "demo_receipts.csv", index=False)
smo.to_csv(OUT / "demo_stock_month.csv", index=False)
# the browser version (docs/) loads its own copy
WEB = OUT.parent / "docs" / "data"
if WEB.exists():
    for f in ["demo_sales.csv", "demo_stock.csv", "demo_vehicle_sales.csv", "demo_orders.csv", "demo_receipts.csv",
              "demo_stock_month.csv"]:
        (WEB / f).write_bytes((OUT / f).read_bytes())
print(len(sales), "sales lines,", len(stock), "parts")
