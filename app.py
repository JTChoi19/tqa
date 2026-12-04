"""TQA Parts Stock Planner - Streamlit version.

Same pages, wording and results as the browser artifact. Run:  streamlit run app.py
Prepared for the Toyota Quezon Avenue parts team. Not an official Toyota product.
"""
from __future__ import annotations

import html
import os
from pathlib import Path

import numpy as np
import pandas as pd
import plotly.graph_objects as go
import streamlit as st

from tqa.recommend import ACTIONS, GROUP_NAMES
from tqa.service import Planner, read_upload

st.set_page_config(page_title="TQA Parts Stock Planner", layout="wide", initial_sidebar_state="collapsed")

HERE = Path(__file__).resolve().parent
DEMO_DIR = Path(os.environ.get("TQA_DEMO_DIR", HERE / "demo"))
DEMO_LABEL = "fake demo, Jan 2024 to Jun 2025"
NO_DATA = "none loaded"
PAGES = ["Decisions", "Parts list", "Load data", "Settings", "How it works"]
GROUP_ORDER = ["Smooth", "Erratic", "Intermittent", "Lumpy", "Sparse"]
GROUP_FILTER = {"All": "All", "Steady sellers": "Smooth", "Steady sellers, uneven amounts": "Erratic",
                "Occasional sellers": "Intermittent", "Occasional sellers, uneven amounts": "Lumpy",
                "Rare parts": "Sparse"}
LIST_FILTER = {"All parts": "", "Order this month": "order", "Clear out": "clear"}
CARD_CLS = {"Stop stocking": "stop", "Keep less": "less", "Keep more": "more", "Start stocking": "start",
            "No change": "same"}
RED, GREY, INK = "#eb0a1e", "#b5b6b8", "#111111"
STOCK_TEMPLATE = ("material,on_hand,on_order,lead_time,critical,pack_size,salvage_value,unit_cost\n"
                  "DEMO-0001,35,10,1,FALSE,1,,\nDEMO-0002,120,0,1,TRUE,1,,\n")

# (key, label, default, step, min, max, section). "pct_" keys are percentages and are divided by 100.
SETTINGS = [
    ("m_review_period", "Months between orders", 1.0, 0.25, 0.25, None, "Ordering"),
    ("m_lead_time", "Months from order to delivery (default)", 1.0, 0.25, 0.0, None, "Ordering"),
    ("m_scope", "Plan parts sold in the last … months", 12, 1, 1, None, "Ordering"),
    ("m_tmp_kappa", "Limit per order, × normal monthly sales (TMP limit, 0 = none)", 0.0, 0.5, 0.0, None, "Ordering"),
    ("pct_service_target", "Target: parts ready when a customer asks (%)", 95.0, 1.0, 0.0, 99.9, "Service"),
    ("pct_critical_floor", "Target for critical parts (%)", 98.0, 1.0, 0.0, 99.9, "Service"),
    ("m_max_lines", "Maximum number of part lines on the shelf (0 = no limit)", 0, 1, 0, None, "Service"),
    ("pct_capital_rate", "Cost of money, % per year", 12.0, 1.0, None, None, "Costs (assumed)"),
    ("pct_storage_rate", "Storage cost, % of part cost per year", 5.0, 1.0, None, None, "Costs (assumed)"),
    ("pct_omega0", "Loss of value, % per year", 2.0, 1.0, None, None, "Costs (assumed)"),
    ("pct_omega1", "Extra loss of value per month without sales, %", 1.0, 0.5, None, None, "Costs (assumed)"),
    ("m_tau", "Months without sales before extra loss", 6, 1, None, None, "Costs (assumed)"),
    ("pct_eta", "Rush orders: % of shortages", 50.0, 5.0, 0.0, 100.0, "Costs (assumed)"),
    ("pct_emergency_premium", "Rush order extra cost, % of part cost", 20.0, 5.0, None, None, "Costs (assumed)"),
    ("m_order_cost", "Order cost per part line (₱)", 50.0, 10.0, None, None, "Costs (assumed)"),
    ("pct_rho", "Chance that a wait loses the next visit, %", 0.0, 5.0, 0.0, 100.0, "Costs (assumed)"),
    ("m_clv", "Service value of one visit (₱)", 3000.0, 500.0, None, None, "Costs (assumed)"),
    ("m_budget", "Stock budget, average value on hand (₱, 0 = none)", 0.0, 1_000_000.0, None, None, "Costs (assumed)"),
    ("pct_salvage_rate", "Scrap value, % of part cost", 5.0, 1.0, None, None, "Costs (assumed)"),
    ("m_excess_horizon_years", "Years extra stock stays on the shelf", 3.0, 0.5, None, None, "Costs (assumed)"),
]


# ------------------------------------------------------------------ formatting
def esc(v) -> str:
    return html.escape("" if v is None else str(v))


def fint(v) -> str:
    return "—" if v is None or (isinstance(v, float) and np.isnan(v)) else f"{round(v):,}"


def fpct(v) -> str:
    return "—" if v is None or (isinstance(v, float) and np.isnan(v)) else f"{round(v * 100)}%"


def fpeso(v) -> str:
    return "—" if v is None or (isinstance(v, float) and np.isnan(v)) else f"₱{v / 1e6:.1f}M"


# ------------------------------------------------------------------ look
st.markdown("""
<style>
@import url('https://fonts.googleapis.com/css2?family=Noto+Sans:wght@400;500;600;700&display=swap');
.stApp, .stApp *:not([data-testid="stIconMaterial"]):not(.material-symbols-rounded) {font-family:"Noto Sans",system-ui,sans-serif!important}
[data-testid="stHeader"]{background:transparent;height:0}
[data-testid="stToolbar"]{right:8px}
.block-container{padding-top:0!important;max-width:1240px}
h1,h2,h3{font-weight:700!important;letter-spacing:0!important}
.tqa-top{background:#111;color:#fff;margin:0 -100vw 0;padding:14px 100vw;display:flex;flex-wrap:wrap;gap:8px 20px;align-items:center;justify-content:space-between}
.tqa-top b{font-size:18px}.tqa-top small{display:block;color:#bdbdbd;font-size:13px}
.tqa-chip{font-size:13px;border:1px solid #444;border-radius:99px;padding:4px 12px;color:#ddd;white-space:nowrap;margin-left:8px}
.tqa-chip i{display:inline-block;width:8px;height:8px;border-radius:50%;background:#5fd69a;margin-right:6px}
/* page switcher styled as tabs */
.st-key-page [role="radiogroup"]{gap:2px!important;border-bottom:1px solid #dcdcdc;flex-wrap:nowrap!important;overflow-x:auto;width:100%}
.st-key-page [data-testid="stRadioOption"]{padding:12px 14px 9px;margin:0!important;border-bottom:3px solid transparent;cursor:pointer}
.st-key-page [data-testid="stRadioOption"] > div > div:first-child{display:none}
.st-key-page [data-testid="stRadioOption"] p{font-weight:600;font-size:15px;color:#58595b;white-space:nowrap}
.st-key-page [data-testid="stRadioOption"][data-selected="true"]{border-bottom-color:#eb0a1e}
.st-key-page [data-testid="stRadioOption"][data-selected="true"] p{color:#111}
.st-key-page{margin-bottom:-8px}
.tqa-hero h1{font-size:clamp(28px,4.2vw,46px)!important;line-height:1.12;max-width:24ch;padding:18px 0 0!important}
.tqa-hero p{font-size:clamp(17px,1.8vw,20px);color:#58595b;margin:10px 0 0;max-width:60ch}
.tqa-kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:12px;margin:22px 0}
.tqa-kpi{border-top:3px solid #111;padding:12px 2px 4px}
.tqa-kpi span{display:block;color:#58595b;font-size:14px}
.tqa-kpi b{display:block;font-size:clamp(26px,3vw,34px);font-weight:700;white-space:nowrap;margin:2px 0}
.tqa-kpi i{font-style:normal;font-size:14px;color:#58595b}.tqa-kpi i.good{color:#1a7f45}
.tqa-kpi.lock b{font-size:18px;font-weight:600;color:#58595b;white-space:normal;line-height:1.3}
.tqa-card{border:1px solid #dcdcdc;border-radius:4px;padding:16px;min-height:260px}
.tqa-card h3{font-size:18px!important;padding:0!important;margin:0 0 4px}.tqa-card .n{font-size:30px;font-weight:700}
.tqa-card p{margin:4px 0 0;font-size:14px;color:#58595b}
.tqa-card.stop{border-top:4px solid #eb0a1e}.tqa-card.less{border-top:4px solid #f0a0a8}.tqa-card.more{border-top:4px solid #111}
.tqa-card.start{border-top:4px solid #58595b}.tqa-card.same{border-top:4px solid #dcdcdc}
.tqa-sub{color:#58595b;margin:0 0 14px;max-width:70ch}
.tqa-note{font-size:14px;color:#58595b}
.tqa-band{background:#f4f4f4;border-radius:4px;padding:16px 18px}
.tqa-msg{border-left:4px solid #eb0a1e;background:#f4f4f4;padding:10px 14px;margin:12px 0;font-size:15px}
.tqa-msg.info{border-color:#111}
.tqa-rules{border-collapse:collapse;width:100%;font-size:14px}
.tqa-rules th,.tqa-rules td{padding:8px 10px;border-bottom:1px solid #dcdcdc;text-align:left;vertical-align:top}
.tqa-rules th{background:#f4f4f4;font-weight:600}.tqa-rules td.n{text-align:right;font-variant-numeric:tabular-nums}
.tqa-steps{counter-reset:s;list-style:none;padding:0;margin:0}
.tqa-steps li{counter-increment:s;padding:6px 0 6px 40px;position:relative}
.tqa-steps li::before{content:counter(s);position:absolute;left:0;top:4px;width:28px;height:28px;border-radius:50%;background:#111;color:#fff;font-weight:700;text-align:center;line-height:28px;font-size:14px}
.tqa-ready{list-style:none;padding:0;margin:0}.tqa-ready li{padding:4px 0}
.ok{color:#1a7f45;font-weight:700}.no{color:#c8091a;font-weight:700}
.tqa-tag{display:inline-block;font-size:12px;font-weight:600;padding:2px 8px;border-radius:2px;background:#f4f4f4}
.tqa-tag.stop{background:#eb0a1e;color:#fff}.tqa-tag.more{background:#111;color:#fff}.tqa-tag.less{background:#fbd5d9;color:#5c0009}.tqa-tag.start{background:#58595b;color:#fff}
.stButton button[kind="primary"],.stFormSubmitButton button{border-radius:3px;font-weight:600}
.stButton button[kind="tertiary"]{color:#c8091a;padding-left:0}
</style>""", unsafe_allow_html=True)


def plot_style(fig: go.Figure, h: int) -> go.Figure:
    fig.update_layout(height=h, margin=dict(l=10, r=20, t=10, b=10), paper_bgcolor="rgba(0,0,0,0)",
                      plot_bgcolor="rgba(0,0,0,0)", font=dict(family="Noto Sans, sans-serif", size=13, color=INK),
                      legend=dict(orientation="h", y=-0.15))
    fig.update_xaxes(gridcolor="#e6e6e6", zeroline=False)
    fig.update_yaxes(gridcolor="#e6e6e6", zeroline=False)
    return fig


# ------------------------------------------------------------------ state
ss = st.session_state
for k, _, d, *_ in SETTINGS:
    ss.setdefault(k, d)
ss.setdefault("costs_ok", False)
ss.setdefault("page", PAGES[0])
ss.setdefault("f_action", "All")
ss.setdefault("f_group", "All")
ss.setdefault("f_list", "All parts")
ss.setdefault("f_q", "")
ss.setdefault("msg", None)
ss.setdefault("data_label", NO_DATA)


def settings_dict() -> dict:
    o = {}
    for k, *_ in SETTINGS:
        if k.startswith("pct_"):
            o[k[4:]] = float(ss[k]) / 100
        else:
            o[k[2:]] = float(ss[k])
    o["omega_max"] = 0.5
    return o


def planner() -> Planner:
    if "planner" not in ss:
        ss.planner = Planner()
    return ss.planner


def run_plan(P: Planner) -> bool:
    with st.spinner("Calculating the plan…"):
        r = P.run(settings_dict())
    if "error" in r:
        ss.msg = (r["error"], "")
        return False
    return True


# ------------------------------------------------------------------ callbacks
def go_to(page, action=None, lst=None):
    ss.page = page
    if action is not None:
        ss.f_action, ss.f_list = action, "All parts"
    if lst is not None:
        ss.f_action, ss.f_list = "All", lst


def on_sales_upload():
    files = ss.get("up_sales") or []
    if not files:
        return
    P = ss.planner
    tables = []
    with st.spinner("Reading files…"):
        for f in files:
            tables += read_upload(f.name, f.getvalue())
    try:
        with st.spinner("Cleaning the sales lines…"):
            caps, audit = P.load_tables(tables)
    except ValueError as e:
        ss.msg = (str(e), "")
        return
    ss.data_label = f"{len(files)} file(s), {audit['months'][0]} to {audit['months'][-1]}"
    stock = ss.get("up_stock")
    if stock is not None:
        P.load_stock(stock.getvalue())
    if run_plan(P):
        ss.msg = (f"Loaded {fint(audit['clean_lines'])} sales lines for {fint(audit['parts'])} parts, "
                  f"{caps['months']} months. The decisions are updated.", "info")


def on_stock_upload():
    P = ss.planner
    f = ss.get("up_stock")
    r = P.load_stock(f.getvalue() if f is not None else None)
    if "error" in r:
        ss.msg = (r["error"], "")
        return
    if run_plan(P):
        ss.msg = ((f"Stock file: {fint(r['rows'])} parts. {fint(r['matched'])} match the sales data. "
                   f"{fint(r['unmatched'])} have no sales in the data.") if r["rows"] else
                  "The stock file is removed. The decisions use the estimated current rule.", "info")


def on_demo(go_decisions=False):
    P = ss.planner
    with st.spinner("Loading the demo data…"):
        P.load_demo(DEMO_DIR, with_stock=False)
    ss.data_label = DEMO_LABEL
    if run_plan(P):
        ss.msg = ("The demo data is loaded. It is fake data. The decisions are updated.", "info")
        if go_decisions:
            ss.page = "Decisions"


def on_demo_stock():
    P = ss.planner
    if P.source != "demo":
        on_demo()
    r = P.load_stock((DEMO_DIR / "demo_stock.csv").read_bytes())
    if run_plan(P):
        ss.msg = (f"The demo stock file is loaded: {fint(r['rows'])} fake parts. "
                  "The decisions now include an order list.", "info")


def on_apply():
    if run_plan(ss.planner):
        ss.page = "Decisions"


def on_reset():
    for k, _, d, *_ in SETTINGS:
        ss[k] = d


# ------------------------------------------------------------------ header and navigation
P = planner()
st.markdown(f"""<div class="tqa-top"><div><b>TQA Parts Stock Planner</b>
<small>Prepared for the Toyota Quezon Avenue parts team. Not an official Toyota product.</small></div>
<div><span class="tqa-chip"><i></i>Data: {esc(ss.data_label)}</span><span class="tqa-chip"><i></i>Calculator: ready</span></div></div>""",
            unsafe_allow_html=True)
st.radio("Page", PAGES, key="page", horizontal=True, label_visibility="collapsed")
R = P.last_run
COSTS_OK = ss.costs_ok
page = ss.page


# ================================================================== DECISIONS
def page_decisions():
    if R is None:
        st.markdown("""<div class="tqa-hero"><h1>Load your sales data to get a stocking plan.</h1>
<p>The planner reads your Parts Retail Sales files. It then tells you which parts to stop stocking,
keep less of, keep more of, or start stocking. You can also try it with fake demo data.</p></div>""",
                    unsafe_allow_html=True)
        st.write("")
        c1, c2, _ = st.columns([1, 1, 3])
        c1.button("Load your data", type="primary", on_click=go_to, args=("Load data",), width="stretch")
        c2.button("Try the demo data", on_click=on_demo, args=(True,), width="stretch")
        return
    if P.source == "demo":
        st.markdown('<div class="tqa-msg info"><b>This is fake demo data.</b> The parts, sales, customers and '
                    'costs are invented. Load your own data on the Load data page.</div>', unsafe_allow_html=True)
    h = R["headline"]
    stop = next(a for a in R["actions"] if a["action"] == "Stop stocking")
    rp = ss.m_review_period
    st.markdown(f"""<div class="tqa-hero"><h1>Keep {fint(h['lines_rec'])} part lines on the shelf. Stop stocking {fint(stop['parts'])} part lines.</h1>
<p>Parts ready when a customer asks: {fpct(h['ready_now'])} now, {fpct(h['ready_rec'])} with the plan. Check the stock and order every {rp:g} month{'s' if rp != 1 else ''}.</p></div>""",
                unsafe_allow_html=True)
    k = [("Part lines on the shelf", fint(h["lines_rec"]), f"Now: {fint(h['lines_now'])}", ""),
         ("Parts ready when a customer asks", fpct(h["ready_rec"]), f"Now: {fpct(h['ready_now'])}",
          "good" if h["ready_rec"] >= h["ready_now"] else ""),
         ("Average units on the shelf", fint(h["units_rec"]), f"Now: {fint(h['units_now'])}", "")]
    kp = "".join(f'<div class="tqa-kpi"><span>{esc(l)}</span><b>{esc(v)}</b><i class="{c}">{esc(d)}</i></div>'
                 for l, v, d, c in k)
    if COSTS_OK:
        kp += (f'<div class="tqa-kpi"><span>Yearly stock cost</span><b>{fpeso(h["cost_rec"])}</b>'
               f'<i class="{"good" if h["cost_rec"] <= h["cost_now"] else ""}">Now: {fpeso(h["cost_now"])}</i></div>')
    else:
        kp += ('<div class="tqa-kpi lock"><span>Yearly stock cost</span>'
               '<b>Shown when TQA confirms the cost values in Settings.</b></div>')
    st.markdown(f'<div class="tqa-kpis">{kp}</div>', unsafe_allow_html=True)

    e = R.get("extra") or {}
    if R["has_stock"]:
        c1, c2 = st.columns(2)
        with c1:
            o = e.get("order", {})
            st.markdown(f'<div class="tqa-card more"><h3>Order this month</h3><div class="n">{fint(o.get("parts"))} parts</div>'
                        f'<p>{fint(o.get("units"))} units. Order up to the new maximum for each part.</p></div>',
                        unsafe_allow_html=True)
            st.button("Show order list", key="b_order", type="tertiary", on_click=go_to, args=("Parts list", None, "Order this month"))
        with c2:
            c = e.get("clear", {})
            st.markdown(f'<div class="tqa-card stop"><h3>Clear out</h3><div class="n">{fint(c.get("parts"))} parts</div>'
                        f'<p>{fint(c.get("units"))} units. Sell or scrap these units. They cost more to keep than to clear.</p></div>',
                        unsafe_allow_html=True)
            st.button("Show clear-out list", key="b_clear", type="tertiary", on_click=go_to, args=("Parts list", None, "Clear out"))
    else:
        st.markdown('<p class="tqa-note">Load stock on hand (Load data) to get an order list and a clear-out list.</p>',
                    unsafe_allow_html=True)
    st.markdown(f'<p class="tqa-note">Comparison: {esc(R["basis"])}. Data: {R["months"]} months. '
                f'{"Uses confirmed cost values." if COSTS_OK else "Uses assumed cost values to rank the choices."}</p>',
                unsafe_allow_html=True)

    st.header("What to change")
    st.markdown('<p class="tqa-sub">Each card is one change to the way you stock parts. Select "Show parts" to see the parts and the new levels.</p>',
                unsafe_allow_html=True)
    cols = st.columns(len(R["actions"]))
    for col, a in zip(cols, R["actions"]):
        with col:
            extra = ""
            if a["units_change"]:
                extra += f' Change: {"+" if a["units_change"] > 0 else ""}{fint(a["units_change"])} units at the maximum level.'
            if COSTS_OK and a["cost_change"]:
                extra += f' Yearly cost: {"+" if a["cost_change"] > 0 else "−"}{fpeso(abs(a["cost_change"]))}.'
            st.markdown(f'<div class="tqa-card {CARD_CLS[a["action"]]}"><h3>{esc(a["action"])}</h3>'
                        f'<div class="n">{fint(a["parts"])}</div><p>{esc(a["help"])}{esc(extra)}</p></div>',
                        unsafe_allow_html=True)
            if a["parts"]:
                st.button("Show parts", key=f"b_{a['action']}", type="tertiary",
                          on_click=go_to, args=("Parts list", a["action"]))

    st.header("Stocking rules by part group")
    st.markdown('<p class="tqa-sub">Use these rules when you plan orders. The parts list gives the exact level for each part.</p>',
                unsafe_allow_html=True)
    rules = sorted(R["rules"], key=lambda g: GROUP_ORDER.index(g["group"]) if g["group"] in GROUP_ORDER else 9)
    rows = "".join(f'<tr><td><b>{esc(g["name"])}</b><br><span class="tqa-note">{esc(g["help"])}</span></td>'
                   f'<td class="n">{fint(g["parts"])}</td><td class="n">{fint(g["stocked"])}</td><td>{esc(g["rule"])}</td></tr>'
                   for g in rules)
    st.markdown(f'<table class="tqa-rules"><thead><tr><th>Part group</th><th>Parts</th><th>Keep on shelf</th>'
                f'<th>Rule</th></tr></thead><tbody>{rows}</tbody></table>', unsafe_allow_html=True)

    st.header("Part lines on the shelf, by group")
    names = [g["name"] for g in rules][::-1]
    now = [g["lines_now"] for g in rules][::-1]
    planned = [g["stocked"] for g in rules][::-1]
    fig = go.Figure()
    fig.add_bar(y=names, x=planned, name="Planned", orientation="h", marker_color=RED,
                text=[f"{fint(v)} planned" for v in planned], textposition="outside", cliponaxis=False)
    fig.add_bar(y=names, x=now, name="Now", orientation="h", marker_color=GREY,
                text=[f"{fint(v)} now" for v in now], textposition="outside", cliponaxis=False)
    fig.update_xaxes(range=[0, max(now + planned + [1]) * 1.2])
    fig.update_layout(barmode="group", showlegend=False)
    st.plotly_chart(plot_style(fig, 360), width="stretch", config={"displayModeBar": False})


# ================================================================== PARTS
def page_parts():
    if R is None:
        st.markdown('<div class="tqa-msg">There is no plan yet. Load data on the Load data page.</div>',
                    unsafe_allow_html=True)
        return
    has_stock = R["has_stock"]
    if not has_stock:
        ss.f_list = "All parts"
    c = st.columns([1, 1.3, 1, 1.6] if has_stock else [1, 1.3, 1.6])
    c[0].selectbox("Decision", ["All"] + ACTIONS, key="f_action")
    c[1].selectbox("Part group", list(GROUP_FILTER), key="f_group")
    if has_stock:
        c[2].selectbox("List", list(LIST_FILTER), key="f_list")
    c[-1].text_input("Search part number or name", key="f_q", placeholder="For example DEMO-0012 or FILTER")
    t = P.parts(ss.f_action, GROUP_FILTER[ss.f_group], LIST_FILTER[ss.f_list], ss.f_q)
    st.markdown(f"<h1 style='font-size:clamp(26px,3.4vw,36px);padding:8px 0 0'>{fint(len(t))} parts</h1>"
                "<p class='tqa-sub'>Select a row to see the sales history and the reason for the decision.</p>",
                unsafe_allow_html=True)
    show = t.head(300)
    view = pd.DataFrame({
        "Part number": show.index, "Name": show["description"].values, "Group": show["group_name"].values,
        "Decision": show["action"].values, "Now": show["current_level"].values, "New maximum": show["S"].values,
        "Forecast / month": show["mu"].values, "Ready when asked": (show["fill_rate"] * 100).values})
    if has_stock:
        for lab, col in [("On hand", "on_hand"), ("Order now", "order_qty"), ("Clear out", "dispose_qty")]:
            view[lab] = show[col].values if col in show else np.nan
    left, right = st.columns([1.7, 1], gap="large")
    with left:
        nc = st.column_config.NumberColumn
        ev = st.dataframe(view, hide_index=True, height=560, width="stretch", key="parts_tab",
                          on_select="rerun", selection_mode="single-row",
                          column_config={"Now": nc(format="%d"), "New maximum": nc(format="%d"),
                                         "Forecast / month": nc(format="%.1f"), "Ready when asked": nc(format="%.0f%%"),
                                         "On hand": nc(format="%d"), "Order now": nc(format="%d"),
                                         "Clear out": nc(format="%d")})
        if len(t) > 300:
            st.markdown('<p class="tqa-note">The list shows the 300 parts with the largest change. '
                        'Use the search to find other parts.</p>', unsafe_allow_html=True)
        st.download_button("Download full list (CSV)", P.plan_csv(), "tqa_stock_plan.csv", "text/csv")
    with right:
        sel = ev.selection.rows if ev is not None and hasattr(ev, "selection") else []
        if not len(view):
            st.markdown('<div class="tqa-band"><p class="tqa-note">No parts match the filters.</p></div>',
                        unsafe_allow_html=True)
            return
        part_detail(view["Part number"].iloc[sel[0] if sel else 0])


def part_detail(material: str):
    d = P.part(material)
    r = d["rec"]
    body = f"<h3 style='font-size:20px;padding:0'>{esc(d['material'])}</h3><p>{esc(d['desc'])} · {esc(d['group'])}</p>"
    if r is not None:
        a = r["action"]
        body += (f"<p><span class='tqa-tag {CARD_CLS.get(a, '')}'>{esc(a)}</span></p>"
                 f"<p style='font-size:17px'><b>New maximum: {fint(r['S'])} units.</b> Now: {fint(r['current_level'])}.</p>")
        if "order_qty" in r.index and pd.notna(r.get("order_qty")):
            body += (f"<p>On hand: {fint(r.get('on_hand'))}. Order now: <b>{fint(r['order_qty'])}</b>. "
                     f"Clear out: {fint(r.get('dispose_qty'))}.</p>")
        body += f"<p>{esc(r['reason'])}</p><p class='tqa-note'>Ready when a customer asks: {fpct(r['fill_rate'])}.</p>"
    else:
        body += "<p class='tqa-note'>This part is not in the plan. It did not sell in the planning period.</p>"
    st.markdown(f"<div class='tqa-band'>{body}</div>", unsafe_allow_html=True)
    n = len(d["fx"])
    fig = go.Figure()
    fig.add_bar(x=d["x"], y=d["y"], marker_color=GREY, name="Units sold")
    fig.add_scatter(x=d["fx"][:n], y=d["fy"], mode="lines", line=dict(color=RED, width=2), name="Forecast")
    fig.update_layout(showlegend=False, bargap=0.3)
    st.plotly_chart(plot_style(fig, 240), width="stretch", config={"displayModeBar": False})
    st.markdown(f"<p class='tqa-note'>Grey bars: units sold each month. Red line: forecast ({esc(d['method'])}).</p>",
                unsafe_allow_html=True)


# ================================================================== LOAD DATA
def audit_html(a: dict) -> str:
    s = (f"<p>{fint(a.get('raw_lines'))} lines read. {fint(a.get('cancelled_lines_removed'))} cancelled lines removed. "
         f"{fint(a.get('clean_lines'))} clean lines. {fint(a.get('parts'))} parts. {len(a['months'])} months "
         f"({esc(a['months'][0])} to {esc(a['months'][-1])}).</p>")
    if a.get("duplicate_sheets_removed"):
        s += f"<p>Repeated sheets removed: {esc('; '.join(map(str, a['duplicate_sheets_removed'])))}.</p>"
    if a.get("missing_months"):
        s += f"<p>Months with no data, filled from the months before and after: {esc(', '.join(map(str, a['missing_months'])))}.</p>"
    if a.get("read_log"):
        s += "<p>" + "<br>".join(esc(x) for x in a["read_log"]) + "</p>"
    return s


def page_load():
    st.markdown("<h1 style='font-size:clamp(26px,3.4vw,36px);padding:18px 0 0'>Load your data</h1>"
                "<p class='tqa-sub'>The planner reads the files on the server that runs this app. "
                "It keeps them only for this session.</p>", unsafe_allow_html=True)
    if ss.msg:
        txt, kind = ss.msg
        st.markdown(f'<div class="tqa-msg {kind}">{esc(txt)}</div>', unsafe_allow_html=True)
    left, right = st.columns([1.7, 1], gap="large")
    with left:
        st.subheader("1. Sales files (necessary)")
        st.markdown("""<ol class="tqa-steps">
<li>Export the Parts Retail Sales (PRS) report from SAP. Use one sheet for each month, or one file with a date column.</li>
<li>Use Excel (.xlsx) or CSV files. You can load many files at the same time.</li>
<li>Make sure that each file has the columns in the table on the right. The names can be different. The planner finds most names.</li></ol>""",
                    unsafe_allow_html=True)
        st.file_uploader("Sales files", type=["xlsx", "xls", "csv"], accept_multiple_files=True, key="up_sales",
                         on_change=on_sales_upload, label_visibility="collapsed")
        st.subheader("2. Stock on hand (optional)")
        st.markdown('<p class="tqa-sub">Add this file to get an order list for this month and a list of parts to clear out.</p>',
                    unsafe_allow_html=True)
        st.file_uploader("Stock file", type=["csv"], key="up_stock", on_change=on_stock_upload,
                         label_visibility="collapsed")
        st.download_button("Download stock file template", STOCK_TEMPLATE, "stock_template.csv", "text/csv")
        st.subheader("3. Or try the demo data")
        st.markdown('<p class="tqa-sub">The demo data is fake. It has 160 invented parts (DEMO-0001 to DEMO-0160) '
                    'and 18 months of invented sales. Use it to see how the planner works. You can also download it '
                    'to see the file format.</p>', unsafe_allow_html=True)
        c1, c2 = st.columns(2)
        c1.button("Try the demo sales data", on_click=on_demo, width="stretch")
        c2.button("Add the demo stock file", on_click=on_demo_stock, width="stretch")
        c1.download_button("Download demo sales file", (DEMO_DIR / "demo_sales.csv").read_bytes(),
                           "demo_sales.csv", "text/csv", width="stretch")
        c2.download_button("Download demo stock file", (DEMO_DIR / "demo_stock.csv").read_bytes(),
                           "demo_stock.csv", "text/csv", width="stretch")
    with right:
        caps = P.caps
        has_stock = bool(R and R["has_stock"])
        items = [(caps.get("segmentation"), "Put parts into groups", f"{caps.get('months')} months of sales."),
                 (caps.get("forecast_selection"), "Select the best forecast method",
                  "" if caps.get("forecast_selection") else "Needs 9 months or more."),
                 (caps.get("backtest"), "Test the plan on past months",
                  f"Uses the last {caps.get('holdout')} months." if caps.get("backtest") else "Needs 9 months or more."),
                 (caps.get("optimisation"), "Calculate stock levels", ""),
                 (caps.get("has_cost"), "Use real part costs",
                  "" if caps.get("has_cost") else "No cost column. All parts use the same cost."),
                 (caps.get("has_customer"), "Weight fleet customers", "" if caps.get("has_customer") else "No customer column."),
                 (has_stock, "Order list and clear-out list", "" if has_stock else "Load stock on hand.")]
        if not P.loaded:
            items = [(False, "No data loaded yet", "Load sales files or try the demo data.")]
        li = "".join(f'<li><span class="{"ok" if ok else "no"}">{"✓" if ok else "✗"}</span> {esc(t)}'
                     f'{f" <span class=tqa-note>{esc(n)}</span>" if n else ""}</li>' for ok, t, n in items)
        st.markdown(f'<div class="tqa-band"><h3 style="padding:0 0 6px">What the data can do</h3><ul class="tqa-ready">{li}</ul></div>',
                    unsafe_allow_html=True)
        st.subheader("Columns")
        st.markdown("""<table class="tqa-rules"><thead><tr><th>Information</th><th>Necessary?</th><th>Names the planner finds</th></tr></thead><tbody>
<tr><td>Part number</td><td>Yes</td><td>Material, Part Number, Part No, SKU</td></tr>
<tr><td>Quantity sold</td><td>Yes</td><td>Order Quantity, Qty, Quantity, Units</td></tr>
<tr><td>Date or month</td><td>Yes</td><td>Invoice Creation Date, Date, Month. A sheet name such as JAN also works.</td></tr>
<tr><td>Part name</td><td>No</td><td>Material Description, Part Description</td></tr>
<tr><td>Cost</td><td>No</td><td>Purchased Cost (w/o VAT), Cost. Line total.</td></tr>
<tr><td>Sales amount</td><td>No</td><td>SRP Less Discount, Net Sales</td></tr>
<tr><td>Cancelled flag</td><td>No</td><td>Cancelled Billing Indicator (X = cancelled)</td></tr>
<tr><td>Customer</td><td>No</td><td>Customer Name</td></tr>
<tr><td>Vehicle model</td><td>No</td><td>Model Text 1, Vehicle Model</td></tr></tbody></table>""", unsafe_allow_html=True)
        st.subheader("Stock file columns")
        st.markdown("<p class='tqa-note'><code>material</code> (necessary), <code>on_hand</code>, <code>on_order</code>, "
                    "<code>lead_time</code> (months), <code>critical</code> (TRUE/FALSE), <code>pack_size</code>, "
                    "<code>salvage_value</code>, <code>unit_cost</code>.</p>", unsafe_allow_html=True)


# ================================================================== SETTINGS
def page_settings():
    st.markdown("<h1 style='font-size:clamp(26px,3.4vw,36px);padding:18px 0 0'>Settings</h1>"
                "<p class='tqa-sub'>The planner uses these values to calculate the decisions. "
                "Select \"Apply settings\" after a change.</p>", unsafe_allow_html=True)
    if not ss.costs_ok:
        st.markdown('<div class="tqa-msg"><b>The cost values are assumed.</b> TQA has not confirmed them. '
                    'The planner shows units only. When TQA confirms the values, enter them and select the box below. '
                    'The planner then shows the yearly cost in pesos.</div>', unsafe_allow_html=True)
    st.checkbox("TQA has confirmed these cost values", key="costs_ok")
    for sec in ["Ordering", "Service", "Costs (assumed)"]:
        st.subheader(sec)
        items = [s for s in SETTINGS if s[6] == sec]
        cols = st.columns(4)
        for i, (k, lab, d, step, lo, hi, _) in enumerate(items):
            isint = isinstance(d, int)
            cols[i % 4].number_input(lab, key=k, step=step, min_value=lo, max_value=hi,
                                     format="%d" if isint else ("%.0f" if step >= 1 else "%.2f"))
    c1, c2, _ = st.columns([1, 1, 4])
    c1.button("Apply settings", type="primary", on_click=on_apply, width="stretch")
    c2.button("Use default values", on_click=on_reset, width="stretch")


# ================================================================== HOW IT WORKS
def table_fmt(df: pd.DataFrame, fmt) -> pd.DataFrame:
    return df.apply(lambda c: c.map(lambda v: fmt(c.name, v) if isinstance(v, (int, float, np.number)) else v))


def page_how():
    st.markdown("<h1 style='font-size:clamp(26px,3.4vw,36px);padding:18px 0 0'>How it works</h1>"
                "<p class='tqa-sub'>This section is for analysts. It shows the method and the test results behind the decisions.</p>",
                unsafe_allow_html=True)
    st.markdown("""<ol class="tqa-steps">
<li><b>Clean the data.</b> The planner removes cancelled lines, nets returns, and finds repeated or empty months.</li>
<li><b>Put parts into groups.</b> The groups use how often a part sells (ADI) and how much the amount changes (CV²). The cut-offs are 1.32 and 0.49 (Syntetos and Boylan).</li>
<li><b>Forecast.</b> For each group, the planner tests four methods (SES, Croston, SBA, TSB) on past months. It uses the method with the smallest error.</li>
<li><b>Optimise.</b> For each part, a mixed-integer program (MILP) selects the maximum stock level with the lowest yearly cost. It must meet the service target and the limits in Settings. The HiGHS solver finds the plan.</li>
<li><b>Compare.</b> The planner compares the plan with the current rule: 12-month average sales × (months between orders + months to delivery). If you load stock on hand, the planner compares with that stock.</li></ol>""",
                unsafe_allow_html=True)
    if R is None:
        return
    st.header("Test on past months")
    caps = P.caps
    run_bt = False
    if caps.get("backtest"):
        run_bt = st.button("Run the test", type="secondary")
    else:
        st.markdown('<p class="tqa-note">The test needs 9 months of sales or more.</p>', unsafe_allow_html=True)
    if run_bt:
        with st.spinner("Testing the plan on past months…"):
            a = P.analyst(True)
    else:
        a = P.analyst(False)
    bt = a.get("backtest")
    if bt:
        st.markdown(f"<p class='tqa-sub'>The test hides the last {bt['holdout']} months, plans with the earlier months, "
                    "and replays the hidden months. Higher \"ready\" with less stock is better.</p>", unsafe_allow_html=True)
        c1, c2 = st.columns(2)
        f = bt["fill"].rename(index=GROUP_NAMES).rename(columns=lambda c: f"Ready: {c}").rename_axis("Group")
        s = bt["stock"].rename(index=GROUP_NAMES).rename(columns=lambda c: f"Stock: {c}").rename_axis("Group")
        c1.dataframe(table_fmt(f, lambda c, v: fpct(v)), width="stretch")
        c2.dataframe(table_fmt(s, lambda c, v: fpeso(v) if caps.get("has_cost") else fint(v)), width="stretch")
    elif caps.get("backtest"):
        st.markdown('<p class="tqa-sub">Select "Run the test" to test the plan on past months. It takes about 5 seconds.</p>',
                    unsafe_allow_html=True)

    st.header("Part groups")
    c1, c2 = st.columns([1.6, 1], gap="large")
    with c1:
        pts = a["points"]
        col = {"Smooth": INK, "Erratic": "#58595b", "Intermittent": RED, "Lumpy": "#f39aa3", "Sparse": GREY}
        fig = go.Figure()
        for g in GROUP_ORDER:
            q = pts[pts["pattern"] == g]
            if len(q):
                fig.add_scatter(x=q["ADI"], y=q["CV2"], mode="markers", name=GROUP_NAMES[g],
                                marker=dict(color=col[g], size=5, opacity=0.55), text=q.index,
                                hovertemplate="%{text}<br>ADI %{x:.2f}, CV² %{y:.2f}<extra></extra>")
        fig.add_vline(x=1.32, line_dash="dash", line_color="#58595b")
        fig.add_hline(y=0.49, line_dash="dash", line_color="#58595b")
        fig.update_xaxes(type="log", title="How often it sells: ADI (log scale)")
        fig.update_yaxes(type="log", title="How much the amount changes: CV²")
        st.plotly_chart(plot_style(fig, 420), width="stretch", config={"displayModeBar": False})
    with c2:
        sm = a["summary"].rename(index=GROUP_NAMES).rename_axis("Group")
        st.dataframe(table_fmt(sm, lambda c, v: fpct(v) if c == "share_parts" else fint(v)), width="stretch")
        if a["methods"] is not None:
            st.subheader("Forecast method per group")
            m = a["methods"].iloc[:, :6].rename(index=GROUP_NAMES).rename_axis("Group")
            st.dataframe(table_fmt(m, lambda c, v: f"{v:.2f}" if c == "alpha" else (f"{v:.3f}" if v < 10 else fint(v))),
                         width="stretch")
    if bt:
        with st.expander("Forecast error (MAE) by group and method"):
            st.dataframe(bt["mae"].round(2).rename(index=GROUP_NAMES).rename_axis("Group"), width="stretch")
    with st.expander("Data check log"):
        st.markdown(f"<div class='tqa-note'>{audit_html(P.audit)}</div>", unsafe_allow_html=True)
    with st.expander("Model formulas"):
        st.markdown("""<div class="tqa-note">
<p>Expected units short per order cycle: ES = E(D<sub>L+R</sub> − S)⁺ − E(D<sub>L</sub> − S)⁺. Parts ready when asked: β = 1 − ES / μ<sub>R</sub>. Average stock: OH = E(S − D<sub>P</sub>)⁺ + μ<sub>R</sub>/2. Demand is Poisson, or negative binomial when sales vary more.</p>
<p>Yearly cost per level: C = h·OH + (12/R)·(s·ES + A·π), with h = (r + r<sub>s</sub> + ω)·c, ω = min(ω₀ + ω₁·max(0, l − τ), ω<sub>max</sub>) and s = η·ε + (1 − η)·(m⁺ + ρ·φ·CLV).</p>
<p>The MILP selects one level per part. It minimises total cost subject to the service target, the critical-part targets, the budget, the line limit and the TMP limit. With stock on hand, it can also clear out extra units: S + kept + cleared ≥ on hand.</p></div>""",
                    unsafe_allow_html=True)
    st.caption(f"Solver gap to the best bound: {R['gap']:.2%}. Solver status: {R['message']}")


{"Decisions": page_decisions, "Parts list": page_parts, "Load data": page_load, "Settings": page_settings,
 "How it works": page_how}[page]()
