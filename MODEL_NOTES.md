### Workflow
**① Pipeline** → **② Segmentation** → **③ Forecasts** → **④ Backtest** → **⑤ MILP ordering & disposal**

### Data used
* **SAP Parts Retail Sales**: One sheet per month, Jan 2025 to Oct 2026.
* **Demand** = net quantity per part per month. Cancelled billings are removed. Warranty and internal lines count as demand.
* **Unit cost** = Purchased Cost ÷ qty. **Unit price** = SRP less discount ÷ qty.
* **Vehicle files**: only used for the optional vehicle-family part of φ.

### Approved edits to the thesis model (2026-12-04)
| # | Edit |
|---|---|
| F1 | A **Sparse** class (fewer than 2 demand months) and a **New part** flag. New parts are never flagged non-moving. |
| F2 | The method and α are chosen per segment by rolling backtest. Segments with fewer than 20 parts keep the thesis default. |
| F3 | An inventory-replay backtest (fill rate vs stock value) alongside MAE, RMSE, bias, WAPE and MASE. |
| F4 | Demand over the protection period is Poisson when variance ≤ mean, otherwise negative binomial, using the forecast mean and the residual variance. |
| M1 | ES = E(D_(L+R) − S)⁺ − E(D_L − S)⁺; β = 1 − ES/μ_R; OH = E(S − D_P)⁺ + μ_R/2; π = P(D_R > 0). |
| M2 | Costs are annual: C = h·OH + (12/R)(s·ES + A·π). |
| M3 | The budget and the slow-moving cap apply to expected on-hand value by default. Peak (S) is a switch. |
| M4 | s = η·ε + (1 − η)(m⁺ + ρ·φ·CLV). Setting ρ = 0 gives back the thesis cost. |
| M5 | φ = the part's share of service lines billed to institutional or fleet accounts that have a vehicle on the job. Optionally it is averaged with the share on recently sold vehicle families. |
| M6 | New parts use months since first sale, capped at τ, as the obsolescence clock. |
| M7 | Optional TMP cap: S ≤ κ × average monthly demand × P. |
| M8 | With stock on hand: per part, kept excess e and disposed units y satisfy S + e + y ≥ on hand. Cost = h·H·e + (c − salvage)·y, with an optional write-down budget. |
| M9 | Candidate levels are rounded to the pack size or MOQ when one is given. |

**Solver.** The app first solves the LP relaxation with HiGHS. In a multiple-choice knapsack, only a handful of parts are fractional at that point. It then fixes the integral parts and solves the rest as an exact MILP, and reports the gap to the LP bound. The full catalogue (about 8–9k parts, about 65k binaries) solves in about 1 second, typically within 0.05% of the bound.

### Placeholders until TQA provides data
| Input | Default |
|---|---|
| Review period R | 1 month |
| Lead time L | 1 month |
| Capital cost r | 12% |
| Storage r_s | 5% |
| ω₀ / ω₁ / ω_max / τ | 2% / 1% per month / 50% / 6 months |
| η | 0.5 |
| ε | 20% of cost |
| A | ₱50 per line per cycle |
| β* | 95% |
| Critical floor | 98% |
| Salvage | 5% of cost |
| Excess horizon H | 3 years |

Budget, volume, N_max, O_max and κ are off by default.

Stock data goes in a stock CSV, uploaded on the Load data page (the older notes call it **part_attributes.csv**). Its columns are `material, on_hand, on_order, lead_time, volume, critical, pack_size, salvage_value, unit_cost`. Every column is optional, and the tab has a template to download.

The engine also reads three SAP exports (`engine/src/supply.ts`): purchase orders, goods receipts and the stock month file. The stock month file gives `on_hand` and `unit_cost` (MAP; a zero cost means "not known"). Open order lines that are 90 days old or less give `on_order`. Older open lines are reported, but they are not counted. Lead times from the receipts are not used in the plan yet.

### Known limits
* Parts that never sold in the window are invisible until on-hand data arrives.
* The inventory replay uses one α (0.3) for every method.
* The institutional-account detector is a name heuristic. A customer-type field from SAP would replace it.
