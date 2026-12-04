"""Fleet / institutional relevance phi_i (edit M5).

phi_i in [0, 1] feeds the service weight w_i = mu_R,i (1 + gamma phi_i) and the
retention term of the shortage cost (edit M4). Two signals, both from data TQA
already provided:
  * account share - share of the part's service lines billed to institutional
                    accounts (government, corporate, fleet), detected from the
                    customer name;
  * family share  - share of the part's lines on vehicle families TQA has sold
                    recently (Vehicle Releases 2025, Dealer Wholesale 2026).
"""
from __future__ import annotations

import re
from pathlib import Path

import pandas as pd

ALIAS = {"LAND": "LAND CRUISER", "LC300": "LAND CRUISER"}
INSTITUTION_RE = re.compile(
    r"\b(?:INC|CORP|CORPORATION|CO\.|COMPANY|LTD|ENTERPRISES?|TRADING|LOGISTICS|TRUCKING|SERVICES|"
    r"INDUSTRIES|FARMS?|BANK|INSURANCE|LIFE|HOSPITAL|UNIVERSITY|COLLEGE|SCHOOL|FOUNDATION|"
    r"DEPARTMENT|DEPT|OFFICE|BUREAU|AUTHORITY|COMMISSION|AGENCY|PHILIPPINE|PHILS?|NATIONAL|"
    r"ARMED FORCES|AIR FORCE|NAVY|ARMY|POLICE|GOVERNMENT|CITY|MUNICIPALITY|PROVINCE|PROVINCIAL|"
    r"BARANGAY|PAGASA|DENR|DPWH|PMS|PRESIDENTIAL|UNILAB|SAN MIGUEL|BREWERY|MOTORS?|SALES|"
    r"WAREHOUSE|GROUP|HOLDINGS|COOPERATIVE|ASSOCIATION|CHURCH|EMBASSY|COURT|ADMINISTRATION|SENATE|CONGRESS|LGU)\b", re.I)


def is_institutional(names: pd.Series) -> pd.Series:
    return names.fillna("").astype(str).str.contains(INSTITUTION_RE)


def _fam(s: pd.Series) -> pd.Series:
    return s.astype(str).str.upper().str.strip().str.split().str[0].replace(ALIAS)


def recent_fleet(paths: list[str | Path]) -> pd.Series:
    """Units sold per vehicle family from whichever vehicle files exist."""
    frames = []
    for p in map(Path, paths):
        if not p.exists():
            continue
        df = pd.read_csv(p)
        if "CarModelName" in df:
            frames.append(_fam(df["CarModelName"]))
        elif "Model Description" in df:
            frames.append(_fam(df["Model Description"]))
    return pd.concat(frames).value_counts() if frames else pd.Series(dtype=float)


def part_phi(lines: pd.DataFrame, fleet: pd.Series | None = None, mode: str = "accounts") -> pd.DataFrame:
    """Return DataFrame[material -> phi_accounts, phi_families, phi]."""
    l = lines[lines["qty"] > 0]
    # fleet line = institutional customer AND a vehicle on the job (excludes
    # over-the-counter sales to workshops / parts resellers)
    fleet_line = is_institutional(l["customer_name"]) & (l["vehicle_model"] != "")
    acc = fleet_line.groupby(l["material"]).mean()
    out = pd.DataFrame({"phi_accounts": acc})
    if fleet is not None and not fleet.empty:
        lf = l[l["vehicle_family"] != ""]
        fam = lf["vehicle_family"].replace(ALIAS).isin(set(fleet.index)).groupby(lf["material"]).mean()
        out["phi_families"] = fam
    else:
        out["phi_families"] = float("nan")
    out = out.fillna({"phi_accounts": 0})
    if mode == "accounts":
        out["phi"] = out["phi_accounts"]
    elif mode == "families":
        out["phi"] = out["phi_families"].fillna(0)
    else:
        out["phi"] = out[["phi_accounts", "phi_families"]].mean(axis=1, skipna=True)
    return out
