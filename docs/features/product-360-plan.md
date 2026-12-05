# Product 360° Overview — analysis and plan

Status: analysis only. No code has been written for this feature yet.
Scope: ERP (BE `furniture_acc`, FE `furniture_acc`), branch QC.
Section 11 lists the decisions that must be approved before Phase 1 starts.

---

## 1. Existing entities and relationships

| Area | Table / entity | What matters for this feature |
|---|---|---|
| Product | `products` | `code` (SKU), `barcode`, `name`, `nameEn`, `categoryId`, `brandId`, `unitId`, `productType` (raw_material / semi_finished / finished_product / service), `trackInventory`, `isManufactured`, `costPrice`, `sellingPrice`, `min/max/reorderPoint`, `isActive`. Images in `product_images`. BOM in `product_components`, route in `product_stages`. |
| Stock balance | `warehouse_stock` (unique warehouse + product) | `quantity` (on hand, regular stock), `reservedQuantity`, `avgCost` (weighted average for this warehouse), `mtoQuantity` / `mtoValue` (made to order for a customer: held, not for sale, own cost). |
| Stock ledger | `stock_movements` | One row per physical in/out: `warehouseId`, `productId`, `direction` (in/out), `movementType`, `quantity`, `unitCost`, `movementDate` (date only), `sourceType`, `sourceId`, `sourceNumber`, `madeToOrder`, `createdBy`, `createdAt`. **Append-only**: a reversal writes an opposite row; nothing is deleted. |
| Warehouse | `warehouses` | `branchId`. This is how stock is scoped to a branch. |
| Purchases | `purchase_invoices` / `purchase_invoice_items` | Status draft / posted / reversed / cancelled. Line: `quantity`, `unitPrice`, `discountAmount`, `netBeforeTax`, `landedCost`, `unitCostAtPost`, `warehouseId`. A line with `manufacturingOrderId` is **direct material** charged to an order and never enters stock. |
| Purchase returns | `purchase_returns` / items | Goods leave at full landed cost. |
| Sales | `sales_invoices` / `sales_invoice_items` | Line: `lineType` (stock / manufacturing / service), `quantity`, `unitPrice`, `discountAmount`, `netBeforeTax`, `vatAmount`, `deliveredQuantity`, `cogsAccrued`, `cogsAccruedSettled`, `cogsReleasedQty`. Posting reserves stock and does **not** issue it. |
| Deliveries | `sales_deliveries` / `sales_delivery_items` | The physical issue: `quantity`, `unitCostAtPost`, `lineCost`, `cancelledQuantity`, `mtoDeliveredQuantity`, `manufacturingOrderId`. |
| Sales returns | `sales_returns` / items | `quantity`, `netBeforeTax`, `costAtPost`, `restockedQuantity`, `closedQuantity`, `cogsAccrualReleased(_Qty)`. |
| Quick sale | sales invoice with an immediate issue | Movement `sale` with `sourceType = sales_invoice`. |
| Transfers | `stock_transfers` | Draft / posted / reversed. Posting is **instant**: an out row and an in row with the same `sourceId`. No in-transit state. |
| Adjustments | `inventory_adjustments` | Increase / decrease, draft / posted / reversed. |
| Opening balance | `opening_balances` | Movement types `opening` and `opening_reversal`. |
| Manufacturing | `manufacturing_orders` + components, stages, stage workers | `quantity` (planned), `status` (new / in_progress / produced / done / cancelled), `orderDate`, `deliveryDate` (promised date), `startedAt`, `producedAt`, `doneAt`, `factorySupplierId` (external factory), `manufacturingFee`, `directMaterialCost`, `laborCost`, `totalCost`, `toOrderQuantity`, `salesInvoiceItemId`, `warehouseId`. |
| Finance | `journal_entries` / lines, `accounting_settings` | COGS ledger, inventory accounts, «بضاعة مباعة لم تُسلَّم» clearing account. |

## 2. Transaction lifecycle (as implemented today)

**Costing method: weighted average per warehouse.**
- `warehouse_stock.avgCost` is re-averaged on every receipt and unchanged by an issue.
- Made-to-order units (`mto*`) are kept out of the average and leave at their own order cost.
- No FIFO and no costing-method setting exist. The header will show «متوسط مرجّح لكل مخزن».

**Purchase**
1. Draft (nothing happens).
2. Post: stock is received at once at `(net + landed) ÷ qty` (movement `purchase`). The journal is DR inventory / CR supplier.
3. Reverse: an opposite movement is written.

There are **no purchase orders**. Ordered = received for every posted stock line. Direct-material lines go to a manufacturing order and never touch stock.

**Sales**
1. Invoice post: revenue is booked and stock is **reserved** (`reservedQuantity`), not issued.
   - If the clearing account is configured, COGS is accrued at the invoice (`cogsAccrued`), at estimated cost.
2. Delivery note post: stock is issued at the warehouse average (movement `sale`, `sourceType = sales_delivery`) and the accrual is settled to the actual cost.
3. Sales return: stock comes back (movement `sale_return`) at the delivery cost. For undelivered manufactured units, the accrual is released instead.

A quick sale issues stock at once (`sale`, `sourceType = sales_invoice`).

**Manufacturing**
1. new → in_progress (start).
   - Factory fee booked to the product's cost account.
   - Components soft-reserved.
   - Stage wages booked as each stage completes.
2. **produce**, all at once (no partial production):
   - Components are issued: movement `manufacturing` **out**, on each component product.
   - The finished product is received: movement `manufacturing` **in**. Cost = components + fee + direct material + labour.
   - Units owed to a customer go to MTO; the rest go to regular stock.
3. done, when delivered or nothing is owed.
4. Reverse production writes the opposite movements.
5. Cancel releases the reservations and reverses the fee and wages.

There is **no waste/rejected quantity, no partial production, and no separate QC/receipt step**. The produce transaction *is* the inventory receipt.

**Transfers / adjustments / opening:** instant posted movements; a reversal writes opposite rows.

**Not tracked anywhere:**
- damaged / defective stock;
- in-transit stock;
- purchase orders, so no pending purchase quantity;
- the time of day of a movement (only `movementDate`; `createdAt` has the time it was recorded);
- the document status on the movement row.

## 3. Source of truth per KPI

| KPI | Source | Rule |
|---|---|---|
| Purchased qty | `purchase_invoice_items` of POSTED invoices, stock lines only | Σ qty, invoice date in range, branch = invoice branch / warehouse. |
| Received qty | `stock_movements` type `purchase` in − (reversal rows) | Equal to purchased while there are no POs (see decision D1). |
| Purchase returns qty | `stock_movements` `purchase_return` out | |
| Pending purchase qty | — | **Not available** (no POs). The card is hidden, or shows «غير متاح», per D1. |
| Manufactured qty | `stock_movements` `manufacturing` **in** where the source order's product = this product, net of reverse-production rows | Uses the movement, not the order status. |
| In-production qty | `manufacturing_orders.quantity` with status new / in_progress for this product | Planned, not physical, so shown separately (D3). |
| Sold qty | Delivered: `stock_movements` `sale` out (delivery + quick sale) net of reversals. Invoiced: `sales_invoice_items.quantity` of POSTED invoices. | Both are shown, labelled (D2). |
| Sales returns qty | `sales_return_items.quantity` of POSTED returns (returned) + `restockedQuantity` (back in stock) | |
| On-hand | `warehouse_stock.quantity + mtoQuantity` | Current, not filtered by date. |
| Reserved | `warehouse_stock.reservedQuantity` (invoices + component holds) | Current. |
| Available | `quantity − reservedQuantity` (MTO excluded, it is held for a customer) | Same rule as the stock screen. |
| Held for customers (MTO) | `warehouse_stock.mtoQuantity` | Its own card / column. |
| Inventory value | Σ `quantity × avgCost + mtoValue` | Equals `balancesSummary.stockValue` and the GL. |
| Revenue, returns, net revenue, COGS, gross profit, margin | **`ProductIncomeReportService.summary({ productId })`**, reused | Already reconciled to the COGS ledger. Keeps the agreed rule: a stock product with nothing delivered shows COGS «غير متاح», not 100 % margin. |
| Average selling price | Net revenue ÷ net quantity | |
| Top customers | `sales_invoice_items` ⨝ invoices (POSTED) − returns, grouped by customer | |
| Average production cost | Σ `totalCost` ÷ Σ qty of produced orders in range | |

## 4. Formulas

- **Gross sales** = Σ line `netBeforeTax` = qty × price − line discount, **before VAT**. This matches the product income report.
  - The invoice-level `discountAmount` must be checked in Phase 3. If it is ever more than Σ line discounts, the extra is spread pro-rata.
- **Discounts** = Σ line `discountAmount` (shown for information; already inside gross sales).
- **Net revenue** = gross sales − returns (`netBeforeTax` of POSTED returns, return date). VAT is excluded everywhere.
- **COGS** = accrued at invoice (invoice date) + (delivery cost − settled accrual) (delivery date) − released accrual (return date) − cost of restocked returns.
  - This is the existing `cogsAgg`, and it equals the COGS ledger for the product.
- **Gross profit** = net revenue − COGS, only over a cost-covered base. Otherwise «غير متاح» with a coverage %.
- **Margin %** = gross profit ÷ net revenue × 100.
- **Profit per unit** = gross profit ÷ net quantity.
- **Running balance** (movements) = opening balance before `fromDate` + Σ (in − out), ordered by `movementDate, createdAt, id`. Per warehouse, or all warehouses when none is selected.
- **Transfers:** when no warehouse is filtered, a transfer's out row and in row net to zero and are excluded from in/out totals. With a warehouse filter, they count as in/out for that warehouse.
- **Manufacturing on this product:**
  - `manufacturing` in on an order *for this product* = finished-goods receipt.
  - `manufacturing` out on an order *for another product* = consumed as a component.
  - They are separate KPIs, never summed together.
- **Slow / non-moving:**
  - Days since the last OUT movement (sale / delivery / consumption).
  - Stock cover = on-hand ÷ average daily outflow over the last N days.
  - Thresholds are set by D6.
- **Overstock:** on-hand > `products.maxQuantity` (when > 0).

## 5. Existing endpoints / services to reuse

| Need | Reuse |
|---|---|
| Header | `GET /products/:id` (+ images, category, brand, unit) |
| Stock per warehouse | `StockService.findAll` / `balancesSummary` with `productId` (branch-scoped through the warehouse) |
| Movements | `StockService.findMovements` / `movementsSummary` with `productId`. These need a running balance and source enrichment (new). |
| Sales and profitability | `ProductIncomeReportService.summary` (productId, branch, warehouse, range, comparison, trend). `ProductSalesDetailService` (line level). |
| Costs | `StockService.costs` |
| Manufacturing | `manufacturing_orders` list (filters: productId, status, late) |
| Export | `core/utils/excel-export.ts`, `pdf-export.ts` |
| FE building blocks | `fin-filters` + workspace store (`financial/workspace-store.ts`), `fin-help`, `app-stat-card`, `section-card`, `status-badge`, `table-skeleton`, theme-aware Chart.js |

## 6. Missing endpoints / data

New module `product-360` (read-only), all under `GET /products/:id/360/…`:

| Endpoint | Returns |
|---|---|
| `overview` | Header data + all KPI cards (+ previous-period values) |
| `stock` | Per-warehouse rows (+ last movement date), by-branch totals, quantity/value trend (rebuilt from movements per bucket) |
| `purchases` | KPIs, invoice lines (paged), suppliers comparison, price trend |
| `manufacturing` | KPIs, orders (paged), status split, planned vs produced, cost trend; also «consumed as component» |
| `sales` | Wraps product income + lines (paged), top customers, by-branch, price min/max/avg trend |
| `movements` | Paged unified ledger with running balance, source doc, party, user name, document status |
| `slow-moving` | For the reports tab: list across products (phase 5) |

**Data gaps (no schema change proposed unless approved):**
- pending purchase quantity;
- damaged stock;
- in-transit stock;
- rejected / wasted production;
- movement time of day (`createdAt` is used for ordering and display);
- partial production.

**Indexes to add** (justified: every query filters on product + date):
- `stock_movements (product_id, movement_date)`;
- `stock_movements (source_type, source_id)`.

## 7. Proposed frontend

Route `/app/master-data/products/:id/360`, opened from the product details page with a «نظرة 360°» button. Product details stays as it is.

The page follows the same pattern as the Sales and Financial workspaces:
- a sticky header with product identity and the global filter bar;
- a scroll-spy section nav;
- sections that load when scrolled into view (`@defer (on viewport)`).

**Sections:**
1. نظرة عامة (KPI cards)
2. المخزون
3. المشتريات
4. التصنيع
5. المبيعات والربحية
6. حركة الصنف
7. التقارير

**Shared pieces:**
- `Product360Store`, extending the workspace store, holds the filters, the refresh nonce and the cache.
- `product-360-help.ts` holds the help content, bilingual.
- Help popups reuse `fin-help`.

**Every KPI card:**
- value + Δ vs the previous period, when meaningful;
- a tooltip;
- a click that scrolls to its section or opens the existing report pre-filtered (product income, product sales detail, stock movements, orders list).

## 8. Proposed backend

New module `modules/product-360`:
- `Product360Controller`;
- `Product360Service`, which composes the other services: `ProductIncomeReportService`, `StockService`, and raw aggregation SQL for purchases / manufacturing / movements.

**Query DTO:**
- `fromDate`, `toDate`;
- `preset` (today / week / month / quarter / year);
- `branchId`, `warehouseId`;
- `compare` (none / previous_period / previous_year);
- `page`, `perPage`, `sort`.

**Scoping and permissions:**
- Branch scope: invoices by `branchId`, stock and movements by `warehouse.branchId`, manufacturing by `branchId`.
- Permission:
  - new key `product_360.view` (D7);
  - sections additionally need the module key (purchases → `purchase_invoices.view`, costs/profit → `report_product_income.view`…). A section without the key shows «لا تملك صلاحية».

## 9. Risks

- **Double counting:**
  - transfers (handled by netting with no warehouse filter);
  - manufacturing component vs finished receipt (separate by order product);
  - reversals (opposite rows net automatically; the movement list labels them «عكس»).
- **Invoiced vs delivered** are different quantities on purpose. Labels must say which one is shown.
- **Draft / cancelled documents** never create movements, so stock figures are posted-only by construction. Drafts can only appear in the document tables, with a status badge.
- **Historic cost:** movements carry `unitCost`, so the stock value trend is reliable. Product income COGS is ledger-reconciled. Lines without a cost basis show «غير متاح».
- **Performance:** per-product queries are small. The slow-moving report scans all products, so it is aggregated in SQL with the new indexes.
- **Untracked files:** `modules/purchase-dashboard/` and the sales/financial dashboard work are uncommitted user work. They will not be touched; the new module only reads.

## 10. Phases

| Phase | Content | Check |
|---|---|---|
| 1 | Module + permission + indexes migration; page shell, header, filters, KPI cards, stock section | Totals = stock balances screen = GL inventory for the product |
| 2 | Purchases + manufacturing sections | Σ purchased = purchase movements; produced = manufacturing-in movements |
| 3 | Sales + profitability (wrapping product income) | Equals the product income report for the same filters |
| 4 | Unified movement ledger (running balance, drill-down, export) | Closing running balance = on-hand |
| 5 | Reports tab (10 reports as filtered views + Excel/PDF) + help popups everywhere | — |

Each phase: e2e on a throw-away DB, reconciliation queries against real transactions, AR/EN check, ERP build.

## 11. Decisions needed

- **D1 — Pending purchase quantity.** There are no purchase orders.
  - (a) Hide the card and the «pending» columns, with a note «لا توجد أوامر شراء في النظام». *(recommended)*
  - (b) Treat DRAFT purchase invoices as «pending». Misleading if drafts are abandoned.
  - (c) Build a purchase-order module first (a separate project).
- **D2 — «Sold quantity».**
  - Show **both** «مُفوتر» (posted invoices) and «مُسلَّم» (delivered from stock), with net sold = invoiced − returned. *(recommended)*
  - Or only one of them.
- **D3 — In-production quantity.**
  - Count orders new + in_progress (planned, not started included). *(recommended, with a split «لم يبدأ / قيد التنفيذ»)*
  - Or in_progress only.
- **D4 — «Delayed» production.** An order not produced after its `deliveryDate` (the same rule as the existing «متأخر» flag on the orders list). OK?
- **D5 — Product with no cost basis yet** (invoiced, not delivered). Keep the agreed rule: COGS / profit «غير متاح» with a coverage %, no estimate. OK?
- **D6 — Slow-moving thresholds.**
  - Default: no OUT movement in 90 days = «راكد», 180 days = «غير متحرك».
  - Stock cover over 180 days = «مخزون زائد».
  - These can become settings later. OK?
- **D7 — Permission.** New key `product_360.view`, granted by migration to roles that hold `products.view` + `report_product_income.view`. Section-level checks as in §8. OK?
- **D8 — Page placement.** A new page linked from product details (recommended), vs replacing the product details page.
- **D9 — Damaged / in-transit / waste.** Not tracked today; show «غير متاح» columns, or omit them? *(recommended: omit, mentioned in help)*
