# FAMRIX AI — Actions (doing operations from the chat): structure and plan

Status: analysis and design only. No code has been written for this feature yet.
Scope: BE `furniture_acc` (`src/modules/ai`), FE `furniture_acc` (`src/features/ai`), branch QC.
Section 9 lists the decisions that must be approved before Phase 1 starts.

---

## 1. Where the assistant is today

| Part | Today |
|---|---|
| Endpoint | `POST /ai/chat`, permission `ai_assistant.view`. |
| Loop | OpenAI tool calling, `gpt-4o-mini` by default, temperature 0.1, up to `maxIter` rounds. |
| Tools | 69 **read-only** tools in 18 files under `tools/`, registered in `AiToolRegistry`. |
| Security | The execution context (user, permissions, branch scope, now) is built on the server. The model never supplies it. The registry re-checks each tool's permission before running it. Errors are cleaned before reaching the model. |
| Results | Each tool returns `{ success, presentation, data }`. The FE draws tables, cards and navigation from it. `'confirmation'` already exists in the presentation type, but nothing uses it. |
| Prompt | Rule 6: «الإصدار الحالي للقراءة فقط (لا إنشاء/تعديل/حذف)». |
| Audit | `ai_audit_log`: one row per chat turn (message, tools used, tokens, status). |

What this means for actions:

1. **A tool can't simply call a service to write.** Controllers do more than call the service:
   - They check **several** permissions (e.g. quick sale needs `sales_invoices.create` **and** `sales_invoices.post`).
   - They run side effects: 57 `notify.*` calls live in controllers.
   - They validate the DTO with class-validator.

   An action must go through the same path, or it will skip notifications and validation.
2. **The model must never be the one that writes.** A model can misread a name, a number or a unit. Every write must be shown to the user and confirmed by a click, not by the model.
3. **The tool list gets too big.** Sending 69 + N tool schemas on every message raises cost and lowers tool-choice accuracy. Actions need tool groups.

---

## 2. The idea in one picture

```
User: «اعمل فاتورة بيع لأحمد علي: 2 كنبة مودرن، نقدي على الخزنة الرئيسية»
   │
   ▼
Model ── calls ──► propose_action(type='sales_invoice.create', args={...})
                         │
                         ▼
              Action Engine (server)
              1. permissions (all the action needs)
              2. resolve names → ids (customer, products, warehouse, treasury)
                 ambiguous? → return choices, nothing is saved
              3. build the real DTO + class-validator
              4. preview: lines, totals, stock check, journal preview, warnings
              5. save a PENDING action (expires in N minutes)
                         │
                         ▼
Chat shows a confirmation card: what will happen + «تأكيد» / «إلغاء» / «فتح في الشاشة»
   │
   ▼ (user clicks تأكيد — a normal HTTP call, not the model)
POST /ai/actions/:id/confirm
   → re-check permissions + branch scope + re-validate (data may have changed)
   → run the same service call AND side effects as the controller
   → mark executed (single use), store the created document id
   → card shows «تم: فاتورة SI-2026-000079» with a link
```

The model can only **propose**. Only the user's click runs a write.

---

## 3. Back-end structure

New folder `src/modules/ai/actions/`:

| File | Role |
|---|---|
| `action.types.ts` | `AiActionDefinition`: `type` ('sales_invoice.create'), `group`, `risk` (low / medium / high), `permissions: string[]` (all required), `argsSchema` (JSON schema for the model), `dto` (the module's own DTO class), `resolve(args, ctx)` → DTO or choices, `preview(dto, ctx)` → card data, `execute(dto, ctx)` → `{ id, number, route }`. |
| `action-registry.ts` | Holds the definitions; refuses duplicates; filters by the user's permissions (like `AiToolRegistry`). |
| `action-engine.service.ts` | `propose()` and `confirm()`: permissions, resolve, validate (`class-validator` on the real DTO), preview, save pending, execute, audit. The only place a write happens. |
| `resolvers/` | Shared name → id lookups with branch scope: customer (name/code/mobile), supplier, product (name/code/barcode), warehouse, treasury, bank, account, employee. They return one match, or the choices if ambiguous. Used by every action. |
| `definitions/*.actions.ts` | One file per area (sales, purchases, vouchers, inventory, manufacturing, HR, master data). Each `execute` calls **the same service method the controller calls, plus the same `notify.*`**. |
| `entities/ai-pending-action.entity.ts` | Table `ai_pending_actions`: id, userId, conversationId, type, args (JSON), dto (JSON), preview (JSON), status (pending / confirmed / executed / failed / cancelled / expired), expiresAt, resultId, resultNumber, error, createdAt, executedAt. Also the action audit trail. |

Two new chat tools (in the existing registry):
- `list_actions(group?)` → the operations this user may do, with their argument schemas. The model asks for them only when the user wants to *do* something.
- `propose_action(type, args)` → calls the engine; returns the card (`presentation: 'confirmation'`) or the choices (`'ambiguous'`).

New endpoints (in `AiController`):
- `POST /ai/actions/:id/confirm`: runs it. Only the user who proposed it, only while it is pending and not expired.
- `POST /ai/actions/:id/cancel`.
- `GET /ai/actions?status=`: «عمليات المساعد», the user's action history.

To keep a single path and avoid copying controller logic, the controller's «service call + notify» lines move into a small module-level function or service method (e.g. `SalesInvoiceCommands.createAndPost`). The controller and the action then both call it. This is done one action at a time, as each one is added.

### Tool groups (the size problem)
- Every tool and action gets a `group` (sales, purchases, inventory, finance, accounting, manufacturing, hr, master-data, system).
- Each turn sends: core tools (context, navigation, search, `list_actions`, `propose_action`), plus the groups the question needs.
- Picking the groups: keyword match on the message (Arabic + English), plus the groups used in the last 2 turns of the conversation. No extra model call.

---

## 4. Front-end structure

- New block `confirmation` in `ai-blocks.ts` / `ai-normalize.ts`, drawn by `app-ai-action-card`:
  - Title + risk colour (low = normal, medium = warning, high = danger + typing the document number to confirm).
  - What will happen: party, lines table, totals, payment, warehouse, and the journal preview when the module has one.
  - Warnings (stock not enough, credit limit, closed period…).
  - Buttons «تأكيد» / «إلغاء» / «فتح في الشاشة» (opens the module's form prefilled, for edits the card can't make).
  - After confirm: success state with the document number and a link, or the error in plain words.
- `ai.service.ts` (FE): `confirmAction(id)`, `cancelAction(id)`, `actions()`.
- A small «عمليات المساعد» tab or panel in the assistant page: pending and past actions.
- Prefill: the module forms accept a `?prefill=<pendingActionId>` (read from `GET /ai/actions/:id`). Added per form as actions are added.

---

## 5. Safety rules (built into the engine, not the prompt)

1. Every write is confirmed by a user click. The model has no tool that executes.
2. Permissions: the action's own list (all of them) + a new `ai_assistant.actions` permission. `confirm` re-checks them, in case the user's role changed.
3. Branch scope: resolvers and services get the user's scope, like the screens.
4. Re-validation at confirm: the DTO is validated again and the service applies its normal rules (stock, closed periods, credit limit…). If anything fails, nothing is written and the card shows why.
5. Single use: confirm is atomic (`UPDATE … WHERE status='pending'`). A double click or replay can't run it twice.
6. Expiry: pending actions expire (default 15 minutes).
7. No secrets: no action enters passwords, API keys or bank credentials. Users, roles, permissions and company settings are out of v1 (D4).
8. Audit: `ai_pending_actions` keeps who, what, the arguments, the preview, the result and the time. The document itself also records the user as its creator, like a normal screen.
9. The prompt changes from «read only» to «you can propose operations; never say an operation happened unless the confirm result says so».

---

## 6. Operations catalogue (proposed order)

| Phase | Group | Operations |
|---|---|---|
| 1 (engine + first set) | Sales | Quick sale (create + post); sales invoice draft; post invoice. |
| 1 | Finance | Receipt voucher (customer pays); payment voucher (pay supplier / expense). |
| 1 | Master data | New customer; new supplier. |
| 2 | Sales | Sales return / quick return (with «طريقة التسوية»); delivery note for an invoice. |
| 2 | Purchases | Purchase invoice draft + post; purchase return. |
| 2 | Inventory | Stock transfer; inventory adjustment (draft). |
| 3 | Manufacturing | New manufacturing order; start; complete a stage; produce. |
| 3 | HR | Leave request; advance; attendance correction (for HR users). |
| 3 | Accounting | Journal entry draft (never posted automatically). |
| 4 | Any | Reverse a document (high risk, reason required); edit a draft. |

Each operation = one definition file entry + its resolver needs + a test (propose → confirm → the document exists; ambiguous name → choices; missing permission → refused).

---

## 7. Model

Writes need a stronger model than reads. Config `ai.actionModel` (default the same as `ai.model`). The engine, not the model, does every check, so a cheaper model is still safe. It just asks more follow-up questions.

---

## 8. Phases

| Phase | Content |
|---|---|
| 1 | Engine, pending-action table (migration, check-then-DDL for MySQL), resolvers, `list_actions` / `propose_action`, confirm/cancel endpoints, tool groups, FE confirmation card + history, prompt update, `ai_assistant.actions` permission. First operations: quick sale, sales invoice draft + post, receipt + payment vouchers, new customer / supplier. e2e tests. |
| 2 | Sales returns, deliveries, purchases, purchase returns, transfers, adjustments + form prefill. |
| 3 | Manufacturing, HR, journal entry drafts. Also the missing read tools from the gap report (dashboards, P&L, cost centers, detail tools). |
| 4 | Reverse / edit, «فتح في الشاشة» everywhere, usage report. |

---

## 8b. Support assistant (answering users' cases)

Goal: a user describes a case («مش عارف أرحّل الفاتورة»، «ليه رصيد العميل مانزلش بعد المرتجع؟»، «إزاي أعمل مرتجع سريع؟») and the assistant answers it correctly, from **this** system's rules and the user's **real** data, not generic ERP advice.

Today the only usage knowledge is the static `NAV_MAP` (38 screens, one line each). There is no help content.

### Three kinds of support question → three tools

| Kind | Example | How it is answered |
|---|---|---|
| **How do I…** | «إزاي أعمل مرتجع وأخصمه من رصيد العميل؟» | `search_help(query)` → steps from the knowledge base + link to the screen. |
| **Why is this happening (a document)** | «ليه مش قادر أسلّم SI-2026-000078؟» | `diagnose_document(type, number)` → reads the real document and runs the same checks the service runs (status, stock available vs reserved, closed period, permissions, branch, missing settings account) and returns what blocks it + how to fix. |
| **What does this error mean** | user pastes «لا يحتاج خزنة…» or clicks «اسأل المساعد» on an error | `explain_error(message)` → maps the message (exact BE text, both languages) to cause + fix + screen. |

Plus `check_my_access(screen|operation)`: «ليه مش شايف شاشة الحضور؟» → which permission is missing, and that the admin grants it from الأدوار.

### Knowledge base
- Folder `src/modules/ai/knowledge/` with one Markdown file per module, Arabic + English: purpose, steps for each common task, the business rules that confuse users (reservation vs delivery, COGS at invoice, cash refund vs «خصم من رصيد العميل», made-to-order stock, closed periods…), and FAQs.
- First content is written from what already exists: `docs/features/*-plan.md`, the decisions recorded per feature, and the BE error messages (`src/i18n/*`).
- Search: split into sections by heading; keyword + Arabic-normalised match (ا/أ/إ، ة/ه، ى/ي, no diacritics) scored per section; top 3 sections returned. No embeddings / vector DB in v1 (small corpus; no new infrastructure). Can move to embeddings later behind the same `search_help` tool.
- `NAV_MAP` is moved into the knowledge base so screens, routes and help are kept in one place; the missing routes (cost centers, contracts, HR, attendance, stock audit, quick sale, P&L, Product 360°, dashboards, notifications) are added.
- Rule in the prompt: answer usage questions only from `search_help` results; if nothing is found, say so and offer escalation — never invent steps or menu names.

### Page and error context from the FE
- Every chat message carries `context: { route, screenTitle, documentId? }` so «الشاشة دي» / «الفاتورة دي» is understood.
- A small «اسأل المساعد» link on error toasts and on document pages opens the assistant with the error text / document already attached.

### Escalation when the assistant can't solve it
- `create_support_ticket(summary)` — proposed like any action (user confirms the card). It stores the conversation summary, route, document and error, and notifies the admins through the existing notification system.
- Admin screen «طلبات الدعم»: open / answered / closed. When an admin answers, the answer can be added to the knowledge base (feeds the FAQ).

### Learning loop
- 👍 / 👎 on each answer (stored on `ai_messages`).
- Report «أسئلة بدون إجابة»: questions where `search_help` found nothing or the user gave 👎 — tells us which help to write next.

---

## 9. Decisions to approve

| # | Decision | Recommendation |
|---|---|---|
| D1 | How a write runs | **Always confirmed by a user click on a card.** No auto-run, even for low risk. |
| D2 | Draft or post | Documents are created as **draft** unless the user asks to post and has the post permission. Quick sale posts (that's what it is). The card always says which. |
| D3 | Who can use actions | New permission `ai_assistant.actions` + the module permissions of each action. Admin role gets it; others by role. |
| D4 | Out of v1 | Users, roles, permissions, company/accounting settings, fiscal-year close/reopen, deleting documents. Reversal only in phase 4. |
| D5 | High-risk confirm | Reverse and large amounts: type the document number to confirm. Threshold for «large» configurable. |
| D6 | Pending expiry | 15 minutes. |
| D7 | Tool groups | Keyword match + recent groups, no extra model call. |
| D8 | Model for actions | Config `ai.actionModel`; start with the same model, upgrade if the follow-up questions are too many. |
| D9 | Phase 1 operations | Quick sale, sales invoice draft + post, receipt voucher, payment voucher, new customer, new supplier. |
| D10 | Code path | Move «service + notify» from controllers into shared command methods as each action is added, so screen and AI share one path. |
| D11 | Knowledge base | Markdown per module in the repo (AR + EN), written from the feature plans and error messages; keyword search, no vector DB in v1. |
| D12 | Diagnostics | `diagnose_document`, `explain_error`, `check_my_access` — read-only, same permissions/branch scope as the documents. |
| D13 | Page context | FE sends the current route / document with each message; «اسأل المساعد» on error toasts and document pages. |
| D14 | Escalation | Support ticket (confirmed card) → notification to admins + «طلبات الدعم» screen. |
| D15 | Feedback | 👍/👎 per answer + «أسئلة بدون إجابة» report. |
| D16 | Order | Support (knowledge base + diagnostics + context) in Phase 1 alongside the action engine; tickets and feedback in Phase 2. |
