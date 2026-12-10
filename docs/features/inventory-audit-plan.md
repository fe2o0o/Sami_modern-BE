# Warehouse Inventory Audit (جرد المخزون) — Phase 0 plan (v2)

Status: analysis only. No code has been written for this feature yet.
Scope: ERP (BE `furniture_acc`, FE `furniture_acc`) and the employee portal (`employee_app`). Branch QC.
v2 (2026-12-10) rebuilds the plan around the owner's requirements (section 1). Section 10 lists the decisions to approve before Phase 1.

---

## 1. Owner requirements (2026-12-10)

1. A role assigned to **manage inventory audits** (e.g. the admin) creates one **audit** (جرد).
2. Inside the audit the system creates a **separate part for every branch**, and inside every branch a **separate sheet for every warehouse**.
3. The creator **assigns** each branch's sheets to people who complete them. They can open their sheets in the **employee portal**.
4. The assignee counts, **completes and submits** the sheet. A user holding the **approve** role approves it.
5. **Every warehouse sheet is its own record**, so for each warehouse you can see which adjustment it produced and for how much.
6. **Excel download and upload** next to the in-system counting sheet.

## 2. What exists today (reused, not duplicated)

| Area | Today | Use in the audit |
|---|---|---|
| Stock | `warehouse_stock`: `quantity` (regular), `reservedQuantity`, `avgCost` (per warehouse), `mtoQuantity`/`mtoValue` (made-to-order, **outside** `quantity`) | Physical stock on the shelf = `quantity + mtoQuantity`. |
| Movements | `stock_movements` (immutable; reversals post opposite rows) | Expected quantity = snapshot + movements since the snapshot. |
| Adjustments | `inventory_adjustments` + items (increase / decrease), posting moves stock + one journal on `inventoryAdjustmentAccountId`; reversal exists; branch-scoped | **Each approved warehouse sheet posts exactly one adjustment.** |
| Warehouses | `warehouses.branchId`, type, manager employee, `isActive` | The branch → warehouse tree of the audit. |
| Employees | `employees.userId` (optional ERP user), `employee_branches`, `app_permissions` (portal sections) | Assignees are **employees**: portal always; ERP too when the employee has a user. |
| Portal | `AppFeature` per employee, `EmployeeAppGuard`, PWA with camera access | New section «الجرد». |
| RBAC / branches | code catalog, ADMIN bypass, `all_branches.view`, `applyBranchScope` / `isWithinBranchScope` | New module `stock_audits`; approvers limited to their branches. |
| Notifications | catalog + producers, ERP bell, portal bell, Web Push | Assignment, submit, return, approve events. |
| Excel | opening-balance inventory template + import (xlsx already in the BE) | Same library for sheet download / upload. |

## 3. Structure — three levels

```
Audit  INV-AUD-2026-0001  «جرد نهاية السنة 2026»        (creator: audit manager)
 ├── Branch part: الفرع الرئيسي        supervisor (optional)
 │     ├── Sheet  مخزن الفرع الرئيسي      assignees: أحمد، محمود   → Adjustment ADJ-…  (عجز 12,400 / زيادة 1,150)
 │     └── Sheet  معرض الفرع الرئيسي      assignee: سارة           → Adjustment ADJ-…
 └── Branch part: فرع التجمع
       └── Sheet  مخزن التجمع            assignee: كريم           → not approved yet
```

- **Audit (header)** — title, planned date(s), scope (branches + warehouses ticked when creating; optional category filter), blind count on/off, notes, status. Creating it **generates the branch parts and one sheet per active warehouse** of the chosen branches; the creator can untick warehouses before starting.
- **Branch part** — groups the sheets of one branch, holds an optional **branch supervisor** (employee), progress (sheets counted / submitted / approved), branch totals.
- **Warehouse sheet** — the working unit. Own status, assignees, snapshot, lines, Excel, submit, approval, **its own adjustment**, its own shortage / surplus totals.

## 4. Lifecycles

**Audit:** `draft` → `in_progress` (first sheet started) → `completed` (every sheet approved or cancelled) / `cancelled`.

**Sheet:**
```
pending ──start──▶ counting ──submit──▶ submitted ──approve──▶ approved(+posted) ──reverse──▶ reversed
   │                  ▲                     │
   │                  └──── return (recount lines + note) ◀─┘
   └──cancel (any time before approval)
```

| Sheet status | Who | What happens |
|---|---|---|
| pending | audit manager | assignees set; nothing counted; no snapshot. |
| counting | assignee | «بدء العد» takes the **snapshot** of that warehouse (per sheet, so each branch can count on its own day). Counts entered in the ERP, in the portal, by barcode, or by Excel upload. |
| submitted | assignee | locked for the assignee; variances computed. |
| returned → counting | approver | chosen lines sent back for recount with a note. |
| approved | approver (branch-scoped) | figures locked; **the sheet's inventory adjustment is created and posted** in the same transaction (D4). |
| reversed | accountant | reverses that adjustment; the sheet stays for history. |
| cancelled | audit manager | no stock / GL effect. |

## 5. Who does what (permissions + portal)

| Permission (`stock_audits.*`) | Meaning |
|---|---|
| `view` | see audits of own branches (all branches with `all_branches.view`). |
| `manage` | create audits, choose branches / warehouses, assign people, cancel. **The audit-manager role.** |
| `count` | count and submit sheets in the ERP — only sheets assigned to the user's linked employee (D2). |
| `approve` | approve / return submitted sheets of own branches (posts the adjustment). |
| `reverse` | reverse an approved sheet. |
| `export` | download / upload Excel in the ERP. |

- **Portal:** new `AppFeature.STOCK_AUDIT` («الجرد»). The employee sees **only sheets assigned to them** (and, if they are a branch supervisor, the sheets of that branch part). They can start, count (manual / camera barcode), download & upload Excel, and submit. No costs or values are ever shown in the portal.
- **Segregation:** the person who counted a sheet cannot approve it (checked by employee ↔ user link).
- **Assignment rules:** assignees must work in the sheet's branch (`employee_branches`, empty = all branches); a sheet can have several assignees (they share the lines; every entry records who).

## 6. Data model (one migration, check-then-DDL, MySQL-safe)

- **`stock_audits`**: `audit_number`, `title`, `planned_date`, `status`, `blind` (bool), `category_ids` (json, optional filter), `notes`, totals (sheets, approved sheets, shortage value, surplus value, net), audit columns.
- **`stock_audit_branches`**: `stock_audit_id`, `branch_id`, `supervisor_employee_id`, `status`, totals.
- **`stock_audit_sheets`**: `stock_audit_id`, `audit_branch_id`, `branch_id`, `warehouse_id`, `sheet_number` (`INV-AUD-2026-0001-03`), `status`, `snapshot_at`, `count_date`, `started_by/at`, `submitted_by/at`, `approved_by/at`, `returned_note`, **`inventory_adjustment_id`**, totals (`lines`, `counted_lines`, `variance_lines`, `shortage_qty`, `shortage_value`, `surplus_qty`, `surplus_value`, `net_value`), reversal columns.
- **`stock_audit_assignees`**: `sheet_id`, `employee_id`, `assigned_by/at`.
- **`stock_audit_lines`**: `sheet_id`, `product_id` + snapshots (code, barcode, name, unit, category), `snapshot_qty`, `snapshot_mto_qty`, `snapshot_reserved_qty`, `unit_cost` (average at snapshot), `expected_qty`, `counted_qty`, `recount_qty`, `final_qty`, `variance_qty`, `variance_value`, `line_status` (pending / counted / recount / accepted), `reason_code`, `note`, `location`, `last_counted_by/at`.
- **`stock_audit_entries`** (audit trail): every entry / scan / Excel row — `line_id`, `qty`, `mode` (set / add), `employee_id` or `user_id`, `source` (erp / portal / excel / scan), `entered_at`.
- `inventory_adjustments.source_type/source_id` → the sheet, so the adjustment opens its sheet and vice-versa.

## 7. Excel (download + upload)

- **Download** per sheet (ERP and portal): columns `كود الصنف | الباركود | اسم الصنف | الوحدة | التصنيف | الموقع | الكمية المعدودة` (+ `كمية النظام` only when the sheet is **not** blind and the user has `approve`). A hidden column carries the line id; the file name carries the sheet number.
- **Upload**: matches rows by line id, else product code, else barcode; mode **replace** or **add to current** (D6); preview with errors (unknown code, negative, text in quantity, product outside the warehouse) before saving; every accepted row becomes an entry with `source = excel`.
- Also: download the **variance report** of a sheet / branch / whole audit (Excel + PDF).
- **As built (Phase 2):** the download also has a very-hidden `meta` sheet with the sheet id, so a file from another sheet is refused. Upload is two calls: `POST …/excel/preview` (reads and matches, saves nothing) then the normal `PUT …/counts` with `excel: true`. Rows without a quantity are skipped; the same item twice is summed; a known product that is not on the sheet becomes a «وُجد على الرف» line (same rule as typing its code). The download needs `stock_audits.export` plus view or count. The variance report (`GET stock-audits/:id/variances`) needs view, export, and approve or manage; the FE builds the Excel (summary + lines) and PDF for a sheet, a branch, or the audit.

## 8. Reports — "each warehouse: which adjustment and for how much"

| View | Content |
|---|---|
| Audit page | tree branch → warehouse; per sheet: status, assignees, progress %, shortage / surplus / net value, **adjustment number (link)**. |
| Sheet page | lines with expected / counted / variance / value / reason; entries history; the posted adjustment and its journal entry. |
| Audit summary report | per branch and per warehouse: lines counted, accuracy %, shortage qty & value, surplus qty & value, net, adjustment number. Excel / PDF. |
| Product 360 | «سجل الجرد»: last counted date and variance per warehouse. |
| Inventory dashboard (later) | accuracy % by warehouse, shortage value by month, warehouses not audited in N days. |

## 9. Edge cases

- **Warehouse keeps working** (D1): expected = snapshot + net movements of that warehouse since `snapshot_at` up to the moment the line was counted.
- **Reserved stock:** warn when counted < reserved quantity.
- **Made-to-order goods:** counted and shown apart; variances flagged, not posted (D7).
- **Average cost 0:** surplus uses the product cost price, else the approver must enter a cost.
- **Products not in the snapshot found on the shelf:** the counter adds a line (snapshot 0).
- **Two open sheets for the same warehouse** (from two audits): refused.
- **Closed period on approval:** post on today's date with a note (D5).
- **Inactive warehouse / branch:** not generated; empty warehouse still gets a sheet (finding surplus is the point).

## 10. Decisions to approve

| # | Question | Recommendation |
|---|---|---|
| D1 | Keep the warehouse working during counting? | Yes; optional freeze per sheet (blocks deliveries / transfers / adjustments of that warehouse). |
| D2 | Assign to employees or users? | **Employees** (portal for everyone); an employee with a linked ERP user can also count in the ERP. |
| D3 | Blind count by default? | Yes — counters never see system quantities (portal never shows them). |
| D4 | Approval = posting? | Yes: approving a sheet creates and posts its adjustment immediately (one step). Needs `approve` (+ the user must be in that branch's scope). |
| D5 | Posting date? | The sheet's count date; if that period is closed, today with a note. |
| D6 | Excel upload mode? | Default **replace** the counted quantity; option **add** for counting in batches. |
| D7 | Made-to-order goods? | Counted and shown apart, flagged, not posted. |
| D8 | Shortage / surplus accounts? | Two optional settings accounts (عجز الجرد / زيادة الجرد); fall back to the adjustment account. |
| D9 | Recount tolerance? | Highlight lines with \|variance\| > 2% or value > 1,000 EGP; the approver decides (no forced recount). |
| D10 | Reason codes? | تلف، فقد/سرقة، خطأ تسجيل، استلام غير مسجّل، صرف غير مسجّل، خطأ عدّ، أخرى (+ note). Required on lines with a variance before approval. |

## 11. Phases

| Phase | Content |
|---|---|
| 1 — Audit core (ERP) ✅ | migration + permissions; create audit → branch parts → warehouse sheets; assign employees; start (snapshot); count in the ERP; submit; return; approve = post adjustment; reverse; audit / branch / sheet pages with per-warehouse adjustment and totals; EN i18n; e2e. |
| 2 — Excel + reports ✅ | sheet Excel download / upload with preview; variance report (sheet / branch / audit) in Excel + PDF; reason codes; separate accounts (settings «حساب عجز الجرد» / «حساب زيادة الجرد», migration 1795900000000; empty → the adjustment account). |
| 3 — Employee portal ✅ | «الجرد» section: my sheets, count screen with camera barcode, Excel, submit; notifications (assigned, returned → employee; submitted → approvers; approved → manager) + Web Push. **As built:** barcode / code entry (camera scan in the portal, quick code entry in the ERP and portal) was built, then removed at the owner's request (2026-12-10) — counts are entered per line or by Excel; the BE still accepts `code` / `scanned` on counts. Notifications `stock_audit.assigned/returned` (portal, on by default), `submitted` (approve holders in the branch, on), `approved` (manage holders, on), `reversed` (admin only); approve / reverse also raise the inventory-adjustment event and stock check. |
| 4 — Insight | inventory-dashboard accuracy section, Product 360 history, «not audited in N days» alerts, repeat an audit (copy branches / warehouses / assignees). |
