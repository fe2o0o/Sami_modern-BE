# Contracts & Custom Orders — Phase 0 audit and plan

Status: analysis only. No code has been written for this feature yet.
Scope: ERP (BE `furniture_acc`, FE `furniture_acc`), branch QC.
Section 10 lists the decisions that must be approved before Phase 1 starts.

---

## 0. Decision override (2026-12-06) — contracts never change the current flow

The owner's rule: *"don't change current flow or don't make contract break flow"*. This replaces D3, D9 and D10 below:

- A contract is **optional and manual**: the «إنشاء عقد» button on a posted sales invoice that has made-to-order lines. Nothing creates contracts automatically.
- Posting an invoice still creates one manufacturing order per manufacturing line, exactly as before. **No MO split** (the code assumes one MO per invoice line: delivery `moByItem`, produce `owedNow`, MTO cost).
- **No gates**: starting an MO, returns, invoice reversal and deliveries do not check contracts. Conflicts show only as **warnings on the contract** (invoice reversed/not posted, returned after contracting, MO started before confirmation).
- Contracts post **no journal entries** and change no invoice, stock or manufacturing data.
- **Scope (owner, 2026-12-06):** a contract includes EVERY product line of the invoice except services (stock + made-to-order), at the full quantity less posted returns. One active contract per invoice; cancel it to create a new one.
- **Design per item:** product images are snapshotted on the item; the user ticks the approved images («نفس صور المنتج») or marks «تصميم مخصص», which enables the sketch editor (Fabric.js) for that item. Sketch = canvas JSON in `sales_contract_sketches` + PNG preview in private `storage/contracts/<contractId>/`; product images for the editor background are streamed through the API.

Phase 1 + sketch editor (e2e 41/41) — design columns + sketches table come from migration `1795450000000-SalesContractDesign` (1795400000000 was already run, so it must not be edited): tables + migration `1795400000000-SalesContracts` (starter template «تفصيل عام», grants), API `/sales/contracts`, FE list `/app/sales/contracts`, wizard `/app/sales/contracts/new?invoiceId=`, details page, invoice header button + contracts card, EN i18n, unit tests (`spec-values.util.spec.ts`), e2e 33/33.

## 1. Existing entities and relationships

| Area | Table / entity | What matters for contracts |
|---|---|---|
| Sales invoice | `sales_invoices` | `invoiceNumber` (given at posting, `SI-YYYY-000001`), `invoiceDate`, `customerId`, `branchId`, `warehouseId`, `fiscalYearId`, `status` (draft / posted / reversed / cancelled), `deliveryStatus` (not_applicable / pending / partial / delivered / cancelled), totals, `notes`, `createdBy/updatedBy/deletedBy`. **Posted invoices cannot be edited** — only reversed. |
| Invoice line | `sales_invoice_items` | `lineType` (stock / **manufacturing** / service), `productId` + snapshots (`productCode`, `productName`, `unitName`), `quantity`, `unitPrice`, discount, `netBeforeTax`, `vatAmount`, `lineTotal`, `deliveryDate`, **free-text spec fields `dimensions`, `color`, `material`, `specifications`**, `factorySupplierId`, `manufacturingFee`, `deliveredQuantity`, COGS accrual columns. Per-line BOM in `sales_invoice_item_components`. |
| Spec dialog (FE) | invoice editor «المواصفات» dialog | Today's only place for custom specs: 4 text inputs per manufacturing line. |
| Customer / branch | `customers`, `branches` | Invoice carries `customerId` + `branchId`; branch scope is enforced through the invoice's branch. |
| Manufacturing | `manufacturing_orders` (+ components, stages, stage workers) | `status` new → in_progress → produced → done / cancelled; `quantity`; **copies of the line's `dimensions/color/material/specifications` text**; `deliveryDate`; `customerId`; `sourceType/sourceId/sourceNumber` (the invoice); **`salesInvoiceItemId`**; costs (`manufacturingFee`, `directMaterialCost`, `laborCost`, `estimatedCost`, `totalCost`); `toOrderQuantity` (made-to-order stock). |
| Deliveries | `sales_deliveries` / items | Per invoice line; partial deliveries supported; `manufacturingOrderId` on the delivery line. |
| Returns | `sales_returns` / items | Bound to invoice lines (`salesInvoiceItemId`, `closedQuantity` for undelivered manufacturing lines). |
| Products | `products`, `product_categories` | Category tree (`parentId`, `level`). **No attribute / configurable-field model exists.** BOM (`product_components`) and route (`product_stages`) only. |
| Receipts | vouchers (`voucher` module), invoice `paidAmount/remainingAmount` | Contracts must not touch them. |

## 2. How production is linked to sales today (the key finding)

1. Posting an invoice creates **one manufacturing order per manufacturing line, for the full line quantity**, automatically (`SalesInvoicePostingService.post` → `ManufacturingService.createFromInvoiceLine`). The order starts as **NEW**, gets an `MO-YYYY-…` number, and copies the line's four spec texts and per-line BOM.
2. The order is linked by `salesInvoiceItemId` + `sourceId = invoice`. There is no quantity split: one line ↔ one order.
3. Starting (`ManufacturingProductionService.start`) books the factory fee and soft-reserves components. Produce consumes components and receives the product (made-to-order stock). Delivery issues it.
4. Reversing the invoice forces an explicit decision per open order (cancel / keep). A sales return of an undelivered manufacturing line closes quantity (`closedQuantity`) and releases the accrued cost.
5. Editing an order (`PUT`) is allowed while NEW / IN_PROGRESS (quantity, components, specs text).

Consequence: **orders already exist before any contract**. Contracts must *link to* these orders, not create new ones (that would duplicate production), and must stop them from starting while the contract is unconfirmed.

## 3. Reusable services and conventions

| Need | Reuse |
|---|---|
| Numbering | `SequenceService.nextDocumentNumber(prefix, fiscalYear, manager)` → `CT-YYYY-000001` (new prefix `CT`, keyed by the invoice's fiscal year). |
| Branch scope | `@BranchScope()` + the invoice's `branchId` (same as invoices / deliveries). |
| Permissions | `permission.catalog.ts` + `@RequirePermissions` on every endpoint + FE `permissionGuard` / `*hasPermission`; migration grants defaults to roles. |
| Private files | The HR documents pattern: files under `storage/…` (**not** the public `/uploads`), MIME allow-list, size limit via `FileInterceptor({ limits })`, served only through an authenticated, permission-checked endpoint (`employee-hr.service.ts` / `employee-documents`). New root: `storage/contracts`. |
| Printing / PDF | FE `core/utils/print-document.ts`: shared A4 RTL print pipeline (brand header, info cells, item table, signatures, footer) → browser print / «Save as PDF». It renders Arabic correctly; the backend has **no PDF library**. Invoice, delivery note and manufacturing order prints already use it. |
| Audit | No general audit-log table. Entities carry `createdBy/updatedBy/deletedBy` + timestamps + soft delete + optimistic `version` (`BaseEntity`). Modules keep their own history tables (e.g. employee status changes). → a `sales_contract_events` table. |
| Notifications | `notification` module producers (e.g. contract waiting for review / confirmation). Optional. |
| FE patterns | Page header / section card / info grid / status badge / dialogs (design system), invoice details page for the entry button, the workspace help pattern. |

## 4. Gaps (must be built)

- Specification templates and per-item specification values (only 4 free-text fields exist today).
- A 2D sketch editor: no canvas/drawing library in the FE (`package.json`: Angular 21, PrimeNG 21, chart.js, xlsx).
- Contract terms library, contract versions, change requests, signed-copy storage.
- A "contract confirmed" gate on manufacturing orders.

## 5. Proposed data model

Fewer tables than the brief: contract-level versions and approvals are folded into a version counter + an event log; specs and their versions are one table.

| Table | Purpose / key columns |
|---|---|
| `sales_contracts` | `contractNumber`, `salesInvoiceId` (FK), `customerId`, `branchId`, `fiscalYearId`, `contractDate`, `expectedDeliveryDate`, `status`, `version` (int, +1 per approved change), `notes`, `internalNotes`, `signatureDate`, `signedUploadedAt/By`, `reviewedAt/By`, `confirmedAt/By`, `cancelledAt/By`, `cancelReason`, audit columns, soft delete. Index (`salesInvoiceId`), (`status`), (`branchId`). |
| `sales_contract_items` | `contractId`, `salesInvoiceItemId` (FK), `productId`, snapshots (`productName`, `description`, `unitName`), `quantity` (decimal 15,3), `unitPrice` / `netAmount` snapshots (decimal 15,2), `templateId`, `approvedVersionId`, `draftVersionId`. Unique guard: Σ quantity per invoice line ≤ line quantity − returned/closed (checked in a transaction with a row lock on the invoice line). |
| `sales_contract_item_versions` | The specification: `itemId`, `versionNo`, `status` (draft / approved / superseded), `templateSnapshot` (JSON: fields as they were), `values` (JSON), `approvedAt/By`. **Immutable once approved.** |
| `spec_templates` | `nameAr/nameEn`, `categoryId` (optional default by category), `isActive`. |
| `spec_template_fields` | `templateId`, `key`, `labelAr/labelEn`, `type` (text / number / select / multiselect / checkbox / color / file), `required`, `options` (JSON), `unit`, `sortOrder`, `validation` (JSON: min/max/pattern). |
| `sales_contract_sketches` | `itemVersionId`, `view` (front / side / top / internal / custom), `title`, `data` (LONGTEXT editor JSON), `imagePath` (PNG in private storage), `sortOrder`. Copied (not shared) into a new version. |
| `sales_contract_files` | `contractId`, `itemVersionId` (nullable), `kind` (attachment / signed_copy / spec_field), `fieldKey`, `path`, `fileName`, `mimeType`, `size`, `contractVersion`, `uploadedBy/At`. |
| `contract_term_templates` + `contract_terms` | Term library: `group`, `textAr`, `textEn`, `mandatory`, `isActive`, `effectiveFrom`, `templateId`, `sortOrder`. |
| `sales_contract_terms` | Snapshot per contract: copied text + `group` + `mandatory` + `overridden` (+ who). Later template edits never change old contracts. |
| `sales_contract_change_requests` | `contractId`, `itemId`, `fromVersionId`, `proposedVersionId`, `reason`, `requiresCustomerApproval`, `status` (pending / approved / rejected), `requestedBy/At`, `reviewedBy/At`, `affectedOrderIds` (JSON). |
| `sales_contract_events` | Append-only history: `contractId`, `action` (created, submitted, printed, signed_uploaded, confirmed, change_requested…), `fromStatus`, `toStatus`, `note`, `userId`, `at`. Replaces `contract_approvals`. |
| `manufacturing_orders` (+2 columns) | `contractItemId`, `contractItemVersionId` (nullable, indexed). No change for orders without a contract. |

All money decimal(15,2), quantities decimal(15,3), UUID PKs, `BaseEntity`. Reversible migration with check-then-DDL (prod is MySQL: no `IF NOT EXISTS` on indexes, no CTEs/window functions).

## 6. Proposed API

```
GET    /sales/invoices/:id/contractable          lines + invoiced / contracted / returned / remaining
POST   /sales/contracts                          create from invoice (items + qty) — transactional checks
GET    /sales/contracts            ?status&branchId&customerId&invoiceId&q
GET    /sales/contracts/:id
PATCH  /sales/contracts/:id                      header (draft / review only)
PUT    /sales/contracts/:id/items/:itemId/spec   save draft values (template-validated)
POST   /sales/contracts/:id/items/:itemId/sketches        | PUT /…/sketches/:sid | DELETE
GET    /sales/contracts/:id/sketches/:sid/image  (auth, private)
POST   /sales/contracts/:id/files     (multipart)  | GET /…/files/:fid | DELETE
PUT    /sales/contracts/:id/terms                select / override terms
POST   /sales/contracts/:id/submit | /ready | /printed | /signed-copy (multipart) | /confirm | /hold | /resume
POST   /sales/contracts/:id/cancel-request | /cancel
GET    /sales/contracts/:id/validation           what blocks confirmation
POST   /sales/contracts/:id/change-requests      | POST /…/:crId/approve | /reject
POST   /sales/contracts/:id/items/:itemId/link-order   (link an existing order)
CRUD   /spec-templates, /contract-term-templates
```

## 7. Workflow

```
draft → pending_review → ready_for_signature → pending_signed_copy (on print)
      → pending_confirmation (signed copy uploaded) → confirmed
side states: on_hold, cancellation_requested, cancelled
progress (derived, not stored): in production / partially delivered / completed
```

Derived progress comes from the linked orders and deliveries, so it never drifts out of sync. Uploading a signed copy never confirms on its own. Confirmation requires `contracts.confirm`, a clean validation report, and an explicit confirm action.

## 8. Permissions

`contracts.view, create, edit, review, print, upload_signed, confirm, cancel, change_request, manage_templates, view_cost` — new catalog group «العقود والطلبات الخاصة». Defaults granted by migration to roles that hold `sales_invoices.post` (view/create/edit/print/upload) and to admins (all). `view_cost` hides order costs / estimated cost on the contract screens. Every endpoint is checked on the backend plus branch scope of the invoice; files are only served through these endpoints.

## 9. Risks and migration notes

1. **Existing auto-created orders** (section 2) — handled by linking + a start gate (decision D3).
2. **Partial contracts on one line**: one order covers the whole line. Needs a split rule (D3).
3. **Invoice reversal / returns** after a contract: must not leave a confirmed contract pointing at quantities that no longer exist (D9).
4. **Sketch library is a new dependency** (D5); the editor must be lazy-loaded so it doesn't grow the main bundle.
5. **PDF fidelity**: browser printing depends on the browser; page numbers need `@page` margin boxes (Chrome supports them). Long drawings must keep `break-inside: avoid`.
6. **Storage**: signed copies and sketches are customer documents → private storage + backups (same as HR documents).
7. **The reference contract document is not in the repo / was not attached** — terms will be entered by admins; nothing is hard-coded (as the brief asks).
8. Large JSON (sketch data) in MySQL `LONGTEXT` — fine at this scale; PNG files stay on disk.
9. Side finding (unrelated): payroll runs and purchase returns both number with prefix `PR` and share one counter per fiscal year.
10. The brief says Angular 22; the project is on Angular 21 / PrimeNG 21. No impact.

## 10. Decisions needed (with recommendations)

| # | Question | Recommendation |
|---|---|---|
| D1 | Which invoices can get a contract? | **Posted only** (drafts can still change or lose lines; reversed / cancelled: no). |
| D2 | Which lines? | **Manufacturing lines only** by default (custom-made). Stock / service lines excluded. |
| D3 | The order already created at posting | **Link it, don't create a new one.** While a line is in a contract that is not confirmed, the order **cannot be started** (clear message). On confirmation the order gets `contractItemVersionId` and its spec text is refreshed from the approved version. If a contract takes only part of a line and the order is still NEW, **split the order** (quantity, components and fee prorated); if it already started, block partial contracts on that line. |
| D4 | Spec fields on the invoice line | Pre-fill the first contract version from them; after confirmation the **contract** is the source of truth; the invoice text stays as it was (financial document). |
| D5 | Sketch library | **Fabric.js** (built-in object model, free drawing, editable text, JSON save/load, PNG export) over Konva (more custom work for text editing and freehand). Needs one `npm install` — **your approval**. Lazy-loaded on the editor route only. |
| D6 | PDF | Reuse the browser print pipeline (correct Arabic, no server dependency). Record each print (version, user, time) as an event; no PDF file is stored. Server-side PDF (Puppeteer) only if you need a stored generated PDF. |
| D7 | Templates by | Template chosen per item; **default by product category** (inherited by sub-categories). One editable starter template «تفصيل عام» with the Phase 1 fields (dimensions, materials, finishing, color + code, accessories, internal configuration, instructions). |
| D8 | Contract number | Given **at creation** (a draft must be printable for review) — `CT-YYYY-000001`. |
| D9 | Invoice reversal / returns | **Block** reversing an invoice that has a non-cancelled contract; **block** returning contracted quantity until the contract item is cancelled / reduced through a change request. |
| D10 | Change after production started | The change request lists the affected orders; while it is pending those orders cannot start, produce or advance stages. On approval, the order points to the new version; nothing is changed silently. |
| D11 | Customer re-approval on change | Default **required** (new print + signed copy); the reviewer may waive it with a reason (logged). |
| D12 | File limits | PDF / JPG / PNG / WebP, 10 MB each; signed copy may have several pages (several files). |

## 11. Phases (incremental, each shippable)

1. **Contracts core**: tables, permissions, migration; «إنشاء عقد» on invoice details; wizard (lines + quantities, header, items); starter template; list + details pages; event log; order start gate + linking (D3).
2. **Spec templates**: admin screen, dynamic form renderer, validation, versioned values.
3. **Sketch editor**: tools, views, save JSON + PNG, reopen drafts, immutable on approval.
4. **Terms**: library, selection, overrides, snapshots.
5. **Workflow + print + signed copy + confirmation**: validation report, PDF layout, upload, confirm.
6. **Change requests + versions**.
7. **Manufacturing view**: approved spec + drawings on the order page and its print.
8. Tests across the 17 acceptance scenarios on each phase (unit + e2e on a throw-away DB), production build.
