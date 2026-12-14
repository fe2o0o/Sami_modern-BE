# Cost-center dashboard — audit and plan

Status: **D1–D8 approved (2026-12-14). Phase 1 (BE) done, uncommitted; phase 2 (FE) next.** Builds on cost centers phases 1–4 (`cost-centers-plan.md`).

## 1. Audit of what exists

| Topic | What the code does today |
|---|---|
| Entity | `cost_centers`: code (unique), name, nameEn, type (`production` / `sales` / `service` / `admin`), parent_id, level, is_header, is_active, notes, soft delete. |
| Hierarchy | Unlimited parent → child. Header centers can't be posted to; only leaves carry amounts. |
| Where the center lives | **On the journal line** (`journal_entry_lines.cost_center_id`, indexed). One entry can carry several centers. No header-level center. |
| Which lines | Revenue and expense lines only. Balance-sheet lines never carry a center (the rules clear them). |
| How it's set | `applyCostCenters`: explicit on the line → the document's link (branch → sales, stage, warehouse, employee / department, internal / outside manufacturing) → the account's default center. |
| Mandatory | Global switch `accounting_settings.require_cost_center` (off by default); when on, every revenue/expense line must resolve a center. Not per account. |
| Branch link | A center isn't owned by a branch. The **line** carries `branch_id`; a branch points to its sales center (`branches.sales_cost_center_id`). Branch filtering is done on the line. |
| Allocation | Fixed-percent keys, one posted run per accounting period (`source_type = cost_allocation`), same accounts, P&L unchanged. |
| Reports | `/cost-centers/reports/{income, production, make-or-buy, unallocated}`: P&L by center, production absorption, make-or-buy, untagged lines. The e2e checks Σ centers + unallocated = income-statement net. |
| GL | General ledger has a cost-center filter and accepts `costCenterId` in the URL (needs fiscal year + account). |
| Budgets | **None.** No table, entity or screen. The Budget & Forecast module is a deferred plan; the Financial Center hides its budget section. |
| Journal statuses | `draft` / `posted` / `reversed`. `is_posted = 1` for both posted and reversed. A reversal is a separate posted entry with swapped amounts, so including both nets to zero; that is how the income statement and the GL work. |
| Opening balances | `opening_balance` entries touch balance-sheet accounts only, so they never reach a P&L-by-center figure. |
| Year-end closing | `fiscal_year_closing` entries are excluded (same as the income statement). |

### Data quality on dev (after the tagging script, 2026-12-14)

| | Lines with a center | Lines without |
|---|---:|---:|
| Revenue | 194 | 30 |
| Expense | 438 | 76 |

The rest are manual entries with no default center, adjustments on the E2E warehouse and one payroll line. They're reported as «غير موزّع», never pushed into a center.

## 2. Gaps (things the spec asks for that the data can't support)

1. **Budget, utilisation, remaining, variance, over-budget count**: no budget data. Not shown as numbers until budgets exist (D1).
2. **Counterparty**: resolved — journal lines carry `customer_id` / `supplier_id` / `employee_id`. The P&L line itself rarely has one, so the transactions list shows the entry's party (customer → supplier → employee) found on any of its lines.
3. **"Branch" of a center**: not a field. Branch is a filter on lines, not an attribute of the center.
4. **Profitability** is only meaningful for centers that earn revenue (sales centers). Production, service and admin centers carry costs only (D3).

## 3. KPI definitions

Common basis for every actual figure: **posted** journal lines (`je.is_posted = 1`), **excluding** `fiscal_year_closing`, on revenue / expense accounts, in the date window (`entry_date` inclusive), branch-scoped by the user's branches + the branch filter, on the line. Reversed entries and their reversals are both included, so they net to zero (same as the income statement and the GL). Opening balances don't apply (balance-sheet only). All sums are done in SQL on DECIMAL columns; results are rounded with `round2`, never accumulated in JS floats beyond a single addition per row.

| KPI | Formula | Notes |
|---|---|---|
| Total revenue | Σ (credit − debit), revenue accounts, lines **with** a center | |
| Total expenses | Σ (debit − credit), expense accounts (COGS included), lines **with** a center | Option to split COGS vs operating (follows `account_sub_type`). |
| Net result | revenue − expenses | Only labelled "profit" for revenue-bearing centers (D3). |
| Unallocated | the same two sums on lines **without** a center | Shown beside the totals, never merged into a center. |
| Allocation completeness | allocated ÷ (allocated + unallocated) by **absolute amount**, separately for revenue and expenses | Hidden when the window has no lines. |
| Active centers | leaf centers with `is_active = 1` | |
| Centers with no activity | active leaves with no line in the window | |
| Unusual increase | expense this window vs the previous equal window: ≥ 25 % **and** ≥ a minimum amount (D8) | |
| Budget KPIs | **not shown** (D1) | |

Reconciliation invariant (tested): Σ every center + unallocated = income-statement net profit for the same window and branch.

## 4. Proposed dashboard (tab «مراكز التكلفة» in the main dashboard)

Same pattern as the other tabs: `WorkspaceStore` filters, sticky section nav, `@defer` sections, `fin-help` popups on every KPI and chart, skeleton / empty / error states, Chart.js only.

1. **Filters**: date range (+ fiscal year / period shortcuts), compare (previous / same last year / none), branch, center (with its children), type, before / after allocation (D5).
2. **KPIs**: revenue, expenses, net result, unallocated + completeness %, active centers, no-activity centers; each with the compare delta.
3. **Distribution**: expenses by center (bar, toggle amount / %), revenue by center, expenses by center type (donut).
4. **Monthly trend**: revenue / expenses / net, pick one or more centers (≤ 5 lines).
5. **Ranking**: top expenses, top revenue, largest increase vs compare, negative net (sales centers only).
6. **Comparison table**: center, type, revenue, expenses, net, share %, change %, flags; sort, search by code / name, leaf / main toggle (main = sum of descendants, computed from leaf rows so nothing is counted twice).
7. **Expense breakdown**: by account / by sub-type / by branch / by month for the current filter.
8. **Drill-down drawer** (click a center): summary (code, name, notes, parent, type, status), accounts (debit / credit / net), monthly trend, paginated transactions (date, entry no., account, description, source document, branch, debit, credit) with links to the entry and to the GL.
9. **Budget**: an "unavailable" card that explains the dependency (D1); no fake numbers.

## 5. API

Under the existing `cost-centers/reports` controller, permission `report_cost_centers.view`, branch scope as today.

| Endpoint | Returns |
|---|---|
| `GET cost-centers/reports/dashboard` | One aggregate per window: KPIs + compare, per-center rows (revenue, expenses, compare), by type, by sub-type, by branch, monthly buckets per center, completeness. Built from **two** grouped SQL queries (current + compare) over lines; everything else is derived in memory from those grouped rows (a few hundred rows at most, not raw lines). |
| `GET cost-centers/reports/center/:id` | Summary + accounts + monthly for one center (and its children if it's a header). |
| `GET cost-centers/reports/center/:id/lines` | Paginated transactions (`page`, `perPage`, search), ordered by date. |

Why one aggregate endpoint plus a drill-down: the widgets all share one filter, and one grouped scan feeds all of them, so the totals agree with each other by construction. Splitting it into eight endpoints would mean eight scans and eight chances to drift. The drill-down is separate because it's on-demand and paginated.

Indexes: `journal_entry_lines(cost_center_id)` and `journal_entries(entry_date)` already exist. Add an index migration only if `EXPLAIN` on the prod-sized dataset shows a full scan (MySQL check-then-DDL).

## 6. Decisions to approve

| # | Question | Recommendation |
|---|---|---|
| D1 | Budgets don't exist. | Build the dashboard on actuals now, with a "budget unavailable" card. Budget per center becomes part of the Budget & Forecast module (budget lines gain an optional cost center), and is wired into this dashboard then. |
| D2 | Where does it live? | A new tab «مراكز التكلفة» in the main dashboard, plus a drill-down drawer. |
| D3 | Net result for non-sales centers? | Show net / "profit" only for centers that have revenue (or sales-type centers). Others show "cost center: costs only". |
| D4 | Header centers. | Table toggle leaf / main; main = sum of children computed from leaf rows. |
| D5 | Allocation entries. | Default "after allocation" (include `cost_allocation`), with a switch "before allocation" that excludes them. |
| D6 | API shape. | One aggregate endpoint + drill-down endpoints, as in section 5. |
| D7 | Permission. | Reuse `report_cost_centers.view`; no new migration. |
| D8 | "Unusual increase" threshold. | ≥ 25 % vs the compare window and ≥ 1,000 in amount. |

## 7. Phases

1. **BE**: dashboard + center + lines endpoints, DTOs, i18n; e2e reconciliation (dashboard totals = income statement; Σ leaves = header; branch filter; allocation before/after; reversal nets to zero; transactions sum = center total).
2. **FE**: the tab, sections, drawer, help texts, i18n (AR/EN), browser check on dev.
3. **Budget** (after D1 and the Budget & Forecast phase 1): budget vs actual, utilisation, remaining, variance, over-budget, period handling (YTD / full year / custom, prorated months).

## Phase 1 — done (BE)

- `cost-center-dashboard.math.ts` (+ spec, 8 tests): natural sides, subtree, roll-up, D3 `showsProfit`, D8 `isUnusualIncrease`, completeness.
- `cost-center-dashboard.service.ts`: `dashboard` (3 grouped queries + 1 compare query), `detail` (accounts, trend, children for headers, linked branches, compare), `lines` (paginated, search, account / section filter, entry party).
- Routes on `cost-centers/reports`: `dashboard`, `center/:id`, `center/:id/lines`; `:id` = uuid or `unallocated` (`CostCenterTargetPipe`). Permission `report_cost_centers.view`, branch scope.
- e2e test 7 in `test/cost-centers.e2e-spec.ts`: KPI deltas, header = Σ children, Σ leaves = KPI, Σ centers + unallocated = income-statement net, trend Σ = net, branch / empty scope, center filter, drill-down = row, accounts = totals, lines totals = net, search + pagination, unallocated detail, reversal back to zero.
- Not covered by a test: `beforeAllocation` (a one-line filter on `source_type`); the allocation itself is covered by test 6.
