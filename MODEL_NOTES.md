### Workflow
**① Pipeline** → **② Segmentation** → **③ Forecasts** → **④ Backtest** → **⑤ MILP ordering & disposal**

**The website uses the MILP of step ⑤ with a new goal: the customer requests that the stock serves** (see "Plan that counts requests"). The methods of steps ③ and ④ do not set the stock levels. The thesis goal (lowest yearly cost with a 95% unit target) is still in the engine: it runs when `request_value` is 0 or missing, and the parity test uses it.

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
The website uses only R, L, r, r_s, ω, the critical floor, the salvage value and H from this table. The other values are for the thesis model.

| Input | Default |
|---|---|
| Review period R | 7 days on the website (setting: days between two stock checks). Set it to the real time between two stock files: when the plan expects more checks than there are, many parts run out |
| Lead time L | 1 month, used only when no orders and receipts are loaded |
| Capital cost r | 12% |
| Storage r_s | 5% |
| ω₀ / ω₁ / ω_max / τ | 2% / 1% per month / 50% / 6 months |
| η (share of customers who wait) | 0.5. **Not confirmed.** The page asks for the share of lost sales, 1 − η |
| ε (extra cost of a wait) | 2% of cost. **Not confirmed.** Example value |
| A | ₱50 per line per cycle |
| β* | 95% |
| Critical floor | 98% |
| Salvage | 5% of cost |
| Excess horizon H | 3 years |

Budget, volume, N_max, O_max and κ are off by default.

Stock data goes in a stock CSV, uploaded on the Files page (the older notes call it **part_attributes.csv**). Its columns are `material, on_hand, on_order, lead_time, volume, critical, pack_size, salvage_value, unit_cost`. Every column is optional, and the tab has a template to download.

The engine also reads three SAP exports (`engine/src/supply.ts`): purchase orders, goods receipts and the stock month file. The stock month file gives `on_hand` and `unit_cost` (MAP; a zero cost means "not known"). Open order lines that are 90 days old or less give `on_order`. Older open lines are reported, but they are not counted. Lead times also come from these files (see below).

### Real inputs (2026-12-24)
* **Lead time.** Days from the order date to the first receipt of each order line (PO number and material), for receipts in the last 12 months. The plan uses the 90th percentile, because the model has no lead time variance. A part with 10 or more lines has its own value. A part with 3 to 9 lines uses the longer of the value for all parts and its own median. Other parts use the value for all parts. A `lead_time` in the stock CSV wins.
* **Shortage cost.** When the usual delivery is short, a wait does not need a rush order. ε is now the extra cost of a normal wait, and it was 20% before. Both η and ε change the plan a lot, so Stock decisions always shows the plan for two cases: half of the sales lost, and all customers wait.
* **Now, with a stock file.** The current level is on hand + on order. "Ready now" is the expected share of one day of demand that the stock on hand can supply. Before, the model read one day's stock as the usual maximum level, and "ready now" was too low. Without a stock file, "now" is still an estimate from the 12-month average rule, and it depends on R and L.
* **Month with no sales data.** When goods receipts have that month, the units received replace the average of the months before and after. In a test on the other months, this estimate was closer to the real sales. It does not change the forecast error in a clear way, because the month is old.
* **Older receipts as extra history: tested, not used.** Receipts from before the first sales month can stand in for sales. In the tests the forecast error was slightly lower, but the forecast was too low more often, which gives more shortages.
* The engine defaults in `optimization.ts` keep the thesis values. The page sends its own values. The parity test uses the thesis values.

### Rule for parts that rarely sell (2026-12-24)
The service target counts units, so a few parts with many units can meet it while many other parts get no stock. After the solver, `engine/src/stockrule.ts` changes the levels:
* A part that sold in fewer than `min_months` (3) months gets no stock, unless it has `min_requests` (6) sale lines or more. Without this exception, a new part that sells every day (for example a new engine oil) had no stock for its first months.
* Another part gets one usual order or more (the 75th percentile of its sale line quantities), if that order costs `usual_max_cost` (₱10,000) or less.
* Critical parts keep the level of the solver. The rule is off when the data has fewer than 12 months, or when `min_months` is 0 (the engine default, which the parity test uses).

The model can no longer promise the target after this rule: it is a model estimate. TQA can change the ₱10,000 limit, which was selected on past months of TQA data.

This rule belongs to the thesis model. The website replaced it with the plan below.

### Plan that counts requests (2026-12-24)
`engine/src/requests.ts` makes the candidate levels, and the MILP in `optimization.ts` selects one for each part. One sale line is one customer request.
* **No body repair jobs.** Order type Z201 is left out of the requests, the quantities and the variance. These jobs are open for weeks, so the parts can be ordered for the job. The Clear page, the part groups and the movement checks still use all sales.
* **Requests a month (λ).** Weighted average of the last 12 months; each older month has 80% of the weight of the next. A new part with 3 weighted requests or more starts at its first sale. A month with no sales data gets the average of the months before and after.
* **Quantities.** Five points (10%, 30%, 50%, 70%, 90%) of the sale line quantities of the part. A request is ready when the shelf has the full quantity.
* **Demand D** in P = lead time + the larger of R/2 and one day: mean λ·P·E(Q), variance the larger of λ·P·E(Q²) + Var(λ)·(P·E(Q))² and the residual variance of the 12-month average × P. Poisson, or negative binomial when the variance is more than the mean.
* **Goal.** Maximise Σ V·λ·β(S) − c·H(S) over the selected levels, with β(S) = mean over Q of P(D ≤ S − Q) and H(S) = E(S − D)⁺. V is `request_value`: the most stock value to keep, to serve one more request each month (₱20,000). It replaces the 95% target, the share of lost sales, the cost of a wait and the ₱10,000 limit. TQA can choose V without the values that it does not know.
* The budget, volume and line limits of the MILP still work (off by default). Without them, no limit connects the parts, and the MILP gives the best level of each part alone. The supply check tests this. With a budget and a very high V, the plan serves the most requests for that budget.
* Critical parts keep `critical_floor` or more, and levels are rounded to the pack size.
* "Ready now" and "ready" are shares of requests, weighted by λ. Before, they were shares of units.

### Known limits
* Parts that never sold in the window are invisible until on-hand data arrives.
* The inventory replay uses one α (0.3) for every method.
* The institutional-account detector is a name heuristic. A customer-type field from SAP would replace it.
