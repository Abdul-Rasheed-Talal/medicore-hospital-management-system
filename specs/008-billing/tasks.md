# Tasks: Billing (008) — Module M8

**Spec**: [spec.md](./spec.md) (APPROVED 2026-12-16, B-01–B-12)

**Plan**: [plan.md](./plan.md) (converged with the implemented codebase
in M8-T02)

This file follows the per-module task definitions in
`docs/modules-and-schedule.md`: T03 backend, T04 frontend, T05 tests,
T06 review + converge. Each task is worked test-first, committed in the
`M8-T0<m> (feat/fix/docs/test): ...` format, pushed to the fork, opened
as a cross-fork PR, and merged only when all CI checks are green. The
post-merge main CI run and fork sync are verified before a task is
reported done.

Starting baselines at M8-T02 (main `e3bdd5d`): backend 483 passed,
frontend 352 passed, frontend build clean, E2E 9 passed. Later tasks
must not regress these suites; new tests increase the counts.

## M8-T03 — Backend: billing app, catalog price, API, merge re-pointing

**Type**: feat

**Depends on**: M8-T01 (Spec 008 approval, merged PR #41) and M8-T02
(this plan and task list).

### Scope

- Create the flat `backend/billing/` app mirroring
  `backend/prescriptions/`: `apps.py`, `models.py`, `permissions.py`,
  `serializers.py`, `services.py`, `views.py`, `urls.py`, migrations,
  and tests. Register the app in settings and include its URLs under
  `/api/` in `backend/medicore/urls.py`. Routes are flat, consistent
  with prior modules: `/api/invoices/` and `/api/payments/` (not
  `/api/billing/...`); the narrow lookup is
  `GET /api/invoices/lookup/?mrn=`.
- Add the B-12 price field to the M2 catalog: `Service.price`
  `DecimalField(12, 2)`, default `0.00`, migration in
  `backend/organization/`. Price is writable by Admin only (existing
  `IsAdminOrReadOnly` organisation permission already enforces this;
  verify and test it explicitly for `price`). Update
  `ServiceSerializer` and the "No price in v1 (D-10)" docstrings.
  Billing consumes and snapshots prices; Billing never edits them
  (FR-016).
- Add models exactly as specified in plan.md: `Invoice`,
  `InvoiceLineItem`, `Payment`, `Refund`, plus a `BillingSequence`
  counter (`kind` invoice/receipt, `year`, `last_value`, unique
  together) for concurrency-safe yearly numbering (B-01/B-02).
  Database check constraints: `total >= 0`, `balance >= 0`,
  `balance <= total`, positive payment/refund amounts, quantity > 0,
  status/method enums. Unique `invoice_number` and
  `receipt_reference` as backstops. No hard delete anywhere (FR-010);
  no `PUT`/`PATCH`/`DELETE` on invoice/payment endpoints (405) —
  line items and totals are immutable after creation (FR-009).
- Implement services for create invoice, record payment, void, and
  refund. Business rules live in services, not views/serializers:
  - create only for Billing/Admin; patient, appointment/encounter,
    and line items required; at least one of appointment/encounter
    (B-09, standalone refused); the linked appointment/encounter must
    belong to the patient; new invoices for Merged/Archived patients
    refused (spec Edge Cases; Inactive allowed — judgement call,
    record it);
  - unit prices are snapshotted server-side from `Service.price` at
    creation; client-supplied prices/totals/numbers/status/balance
    are never trusted; inactive services cannot be invoiced;
  - all arithmetic in `Decimal`, quantised to 2dp; subtotal = exact
    sum of line totals; discount invoice-level fixed/percentage
    (B-05): reason and authorising user required, discount may not
    exceed the subtotal, Billing may apply up to 10% of subtotal
    (compared on the computed discount total, so fixed discounts are
    capped the same way), above 10% Admin-only; tax always 0 (B-06);
    zero total starts Paid (B-11), otherwise Unpaid;
  - invoice/receipt numbers allocated inside the creation/payment
    transaction from `BillingSequence` with `select_for_update`,
    yearly reset by Asia/Karachi date; on SQLite (dev/E2E)
    `select_for_update` is a no-op, so allocation also retries on
    the unique-constraint `IntegrityError` — same contract on
    PostgreSQL;
  - record payment only on Unpaid/Partially paid invoices; amount
    positive 2dp, method in the B-04 enum, transaction reference
    required for non-cash, date not future and at most 7 days past
    with `backdate_reason` when backdated (B-10, Asia/Karachi
    today); overpayment rejected inside the transaction with the
    invoice row locked (`select_for_update`) and balance re-checked
    (FR-006/FR-007); balance and status updated in the same
    transaction; payments on Voided/Refunded/Paid invoices refused;
  - void only from Unpaid, with a non-blank reason (Billing/Admin);
    any invoice with a payment recorded cannot be voided (FR-008);
  - refund Admin-only, Paid invoices only, full paid amount only —
    a partial amount is refused (B-07); method/date/reference/reason
    required, reference unique; invoice becomes Refunded, payments
    and history retained.
- Implement the narrow billing lookup (B-12/FR-012):
  `GET /api/invoices/lookup/?mrn=` for Billing/Admin returns only
  `{ patient: { id, mrn, full_name }, appointments: [{ id, date,
  status }], encounters: [{ id, date, status }] }` — no CNIC, no
  clinical content, no free-text search; exact MRN match only;
  unknown MRN returns 404 with a generic message. Every lookup
  writes an audit event (`invoice.lookup`, MRN in metadata) so
  patient-identity access by Billing is traceable.
- Implement permissions per the spec matrix with 403 no-leak:
  Billing/Admin full billing access (refund Admin-only); Doctor,
  Receptionist, Nurse, Lab Technician, Pharmacist denied on every
  billing endpoint including lookup, with a generic permission error
  that reveals nothing about the record; unauthenticated 401.
  Responses carry patient id/MRN/name and appointment/encounter
  id/date/status only — never `national_id` or clinical content.
- Serializers/viewsets for the plan.md API contract: invoice
  create/list/detail/`void/`/`refund/`/`lookup/`, payment
  create/list/detail. Money serialised as decimal strings, never
  floats. Invoice detail nests lines, payments, refund (if any),
  and the state-change history needed by US3 (derived from audit
  events for the invoice, actor + timestamp + action only).
- Write audit events through `audit.services.record_event` in the
  same transaction as each mutation: `invoice.create`,
  `invoice.void`, `invoice.refund`, `payment.create`,
  `invoice.lookup`, `invoice.repointed`. Metadata limited to ids,
  invoice/receipt numbers, MRN, status, and amounts as decimal
  strings — never discount/backdate/void/refund reason text, never
  transaction references, never clinical content (FR-014).
- Implement `repoint_invoices_for_merge(*, user, kept, losing)` in
  `backend/billing/services.py` and call it from
  `backend/patients/services.py::merge_patients` inside the existing
  merge transaction, following the prescriptions pattern: invoices
  in all statuses re-point to the surviving patient, appointment/
  encounter FKs unchanged, payments/refunds follow their invoice,
  one `invoice.repointed` audit event per invoice, and re-pointing
  never refuses the merge (no per-patient uniqueness rule exists
  for invoices).
- Record every implementation judgement call in code comments for
  the M8-T06 review, following the laboratory/prescriptions
  precedent.
- Update `docs/api-contract.md` §12, `docs/data-model.md`,
  `docs/architecture.md`, and `docs/modules-and-schedule.md` to the
  implemented backend state.

### Verification

- Backend tests written first, covering: model constraints and
  enums; catalog price default/Admin-only write/Billing read;
  invoice create happy path with snapshot prices (catalog price
  change afterwards does not alter the invoice); missing
  patient/lines/link refusals; standalone invoice refused (B-09);
  appointment/encounter belonging to another patient refused;
  Merged/Archived patient refused; inactive service refused;
  untrusted client prices/totals/number/status; decimal exactness
  with float-exposing amounts (0.10 + 0.20 cases, SC-001); discount
  fixed/percentage, Billing at exactly 10% allowed, above 10%
  refused for Billing and allowed for Admin, missing reason
  refused, discount exceeding subtotal refused; zero-total invoice
  Paid (B-11); sequential invoice/receipt numbers and yearly reset;
  payment happy paths Partially paid → Paid with exact balances
  (SC-002); overpayment rejected with no Payment row (SC-003);
  zero/negative/3dp amounts refused; each B-04 method, non-cash
  without reference refused; future date and >7-day backdate
  refused, backdate within 7 days with reason accepted and without
  reason refused (B-10); payment on Voided/Refunded/Paid refused;
  void from Unpaid with reason, void without reason refused, void
  with payments refused; refund Admin-only (Billing 403), full
  amount only (partial refused), refund of non-Paid refused;
  lookup returns MRN/name/ids/dates only, exact-match only, unknown
  MRN generic 404, lookup audited; every non-Billing/Admin role
  denied on every endpoint with no leak, unauthenticated 401
  (SC-005); no `national_id`/clinical content in any response;
  audit events and metadata limits (SC-004); no PUT/PATCH/DELETE.
- Patient-merge tests prove invoices in all statuses re-point in
  the merge transaction, keep lines/payments/history, emit one
  `invoice.repointed` event each, remain readable under the
  surviving MRN, and never refuse the merge.
- Full backend pytest suite passes from `backend/` with no
  regression from the 483-test baseline; frontend tests/build and
  E2E still pass; all 4 CI jobs green on the PR and on post-merge
  main.

### Out of scope

Frontend pages/client (T04), E2E journey (T05), online gateways
(M9/Spec 010), tax (B-06), partial refunds (B-07), payment voiding
(not in Spec 008 — corrections are invoice void/refund only),
receipt printing/PDF (receipt is a frontend view, B-02), and any
change to Specs 009–010.

## M8-T04 — Frontend: invoice list, create, detail, payment, receipt

**Type**: feat

**Depends on**: M8-T03 merged (the API contract above is live on main).

### Scope

- Add `frontend/src/lib/billing.ts`, mirroring
  `frontend/src/lib/prescriptions.ts`: status/method types and
  lists, invoice/payment/lookup types, Billing/Admin role gate,
  PKR decimal-string formatting (never float arithmetic on money
  in the client — display formatting only), Asia/Karachi date
  formatting, and typed lookup/list/get/create-invoice/
  create-payment/void/refund calls over the existing `api` helper.
  Backend field errors surfaced verbatim.
- Add `InvoicesPage` at `/invoices`: status filter, MRN lookup to
  start an invoice (B-12), and the create form — pick the linked
  appointment/encounter from the lookup result, add line items
  from the service catalog (name/code/price shown, quantity
  editable), optional invoice-level discount (type, value, reason)
  with the B-05 10% guidance shown to Billing users. Totals shown
  are a preview only; the server total is authoritative and is
  what the UI displays after creation.
- Add `InvoiceDetailPage` at `/invoices/:id`: invoice number,
  patient MRN + name, linked appointment/encounter, line items
  with snapshot prices, subtotal/discount/tax/total/balance,
  payments with receipt references, state-change history, and —
  by status and role — record-payment form (amount, method,
  reference for non-cash, date, backdate reason when backdated),
  void with reason (Unpaid only), refund with
  method/date/reference/reason (Admin only, Paid only). Typed
  edits survive a same-record refetch (form-sync discipline from
  M5–M7).
- Add a receipt view (B-02) rendered from invoice detail + payment
  data — invoice number, line items, payments, outstanding
  balance — print-friendly CSS, no PDF generation and no extra
  backend endpoint.
- Admin price editing: surface `price` in the existing setup
  services UI (Admin-only edit, consistent with other catalog
  fields) so B-12 prices can actually be set; Billing sees prices
  read-only in the invoice form.
- Wire routes in `App.tsx` and a Billing/Admin-only Invoices nav
  entry in `Layout.tsx`. A non-Billing/Admin user opening a
  billing route directly sees a no-access message and the page
  makes no billing API call, mirroring the laboratory/
  prescriptions pages.
- Record frontend judgement calls in code comments for M8-T06.
- Update `docs/ux-flows.md` and `docs/modules-and-schedule.md` to
  the implemented frontend state.

### Verification

- Client tests cover URLs, methods, bodies, query parameters,
  role gate, money formatting, and backend error propagation.
- Component tests cover: role-gated nav/routes with no API call
  for denied roles; lookup flow and unknown-MRN error; create
  form line items, discount guidance, required-field and backend
  field-error display; list status filter; detail balances and
  history; record-payment, void, and refund flows with mandatory
  reasons; refund controls absent for Billing; receipt view
  contents; typed edits surviving a same-record refetch.
- Full frontend Vitest suite passes with no regression from the
  352-test baseline, `npm run build` is clean, backend suite
  still passes, E2E still passes, and all 4 CI jobs are green on
  the PR and on post-merge main.

### Out of scope

Backend behaviour changes (report any genuine API gap instead of
working around it silently), E2E journey (T05), online payments
(M9), tax, partial refunds, PDF receipts.

## M8-T05 — Tests: gap analysis, permission/coverage probes, E2E journey

**Type**: test

**Depends on**: M8-T03 and M8-T04 merged.

### Scope

- Gap-analyse T03 backend and T04 frontend against Spec 008
  US1–US4, FR-001–FR-017, SC-001–SC-006, the permissions table,
  and B-01–B-12. Hunt permission and coverage gaps the way the
  M5–M7 test rounds did; fix real production gaps test-first in
  the same branch and report anything deliberately left for T06.
- Add backend gap tests for any uncovered combinations, including
  every role × create/list/detail/lookup/pay/void/refund,
  discount boundary cases (exactly 10%, 10% + 0.01, fixed discount
  at the cap, 100% Admin discount → zero-total Paid), numbering
  across a year boundary, concurrent-payment overpayment
  simulation, filters that attempt to widen scope, invalid
  transitions from every status, audit metadata limits, and
  patient-merge re-pointing across statuses with invoices
  readable under the surviving MRN.
- Add frontend gap tests for role gates, lookup errors, form
  error paths, read-only states, receipt contents, and form-sync
  no-wipe behaviour.
- Add `frontend/e2e/billing.spec.ts`: Admin sets a service price,
  Billing looks the patient up by MRN, creates an invoice from an
  encounter, records a partial payment (Partially paid, exact
  balance), records the remainder (Paid, balance 0), views the
  receipt; a second invoice is voided with a reason and retained;
  no-access role probes for Doctor, Receptionist, Nurse, Lab
  Technician, and Pharmacist, seeding E2E users only if the
  existing seed does not already cover a role. Derive all
  dates/data at run time; no hard-coded calendar dates (backdate
  cases relative to run date).
- Clean only E2E-named dev-database residue if the known
  page-1-only setup-list fragility is hit, following the M5–M7
  precedent; never delete audit events or seed users.
- Update `docs/modules-and-schedule.md` (M8-T04 done, M8-T05 in
  progress).

### Verification

- Every Spec 008 scenario, FR, SC, permission cell, and decision
  B-01–B-12 is checked with a recorded verdict.
- Full backend pytest, frontend Vitest, frontend build, and
  Playwright E2E suites pass with no regression from the T03/T04
  totals; E2E is run twice if shared code changed.
- All 4 CI jobs green on the PR and on post-merge main.

### Out of scope

New features, spec wording changes (T06), online payments, tax,
partial refunds, and the setup-list pagination product change.

## M8-T06 — Review + converge, then tag M8-v1.0.0

**Type**: fix/chore (docs/test as needed)

**Depends on**: M8-T03, M8-T04, and M8-T05 merged.

### Scope

- Verify every Spec 008 acceptance scenario (US1–US4),
  FR-001–FR-017, SC-001–SC-006, the permissions table, and
  decisions B-01–B-12 against the T03 backend, T04 frontend, and
  T05 tests.
- Confirm or dispute every judgement call recorded in T03/T04
  code comments, with evidence. Fix any real gap test-first;
  amend spec or docs wording only where implementation and
  approved decisions show the wording is wrong, and record any
  new owner decision explicitly.
- Re-check the forbidden behaviours by review and test evidence:
  no floats in the money path, no standalone invoices, no tax,
  no partial refunds, no payment voiding, no hard deletion, no
  CNIC/clinical content in billing responses or audit metadata,
  no Billing price editing.
- Converge stale documentation: spec/plan/tasks status, API
  contract, data model, architecture, UX flows, and
  `docs/modules-and-schedule.md` (M8-T05 done, M8-T06 in
  progress; module-complete wording lands with the tag). Flag
  pre-existing staleness outside M8 scope rather than silently
  expanding the review.
- Tag `M8-v1.0.0` on the upstream merge commit with release
  notes once post-merge main CI is green and the fork is synced.

### Verification

- Full backend pytest, frontend Vitest, frontend build, and
  Playwright E2E suites pass; all 4 CI jobs green on the PR and
  on post-merge main; fork synced; tag published.

### Out of scope

M9 online payments, tax, partial refunds, insurance, and any
spec change beyond recording verified wording corrections.
