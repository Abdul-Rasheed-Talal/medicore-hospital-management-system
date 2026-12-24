# Tasks: Online Payments (010) — Module M9

**Spec**: [spec.md](./spec.md) (APPROVED 2026-12-21, OP-01–OP-11)

**Plan**: [plan.md](./plan.md) (converged with the implemented codebase
in M9-T02)

This file follows the per-module task definitions in
`docs/modules-and-schedule.md`: T03 backend, T04 frontend, T05 tests,
T06 review + converge. Each task is worked test-first, committed in the
`M9-T0<m> (feat/fix/docs/test): ...` format, pushed to the fork, opened
as a cross-fork PR, and merged only when all 4 CI checks are green. The
post-merge main CI run and fork sync are verified before a task is
reported done.

Starting baselines at M9-T02 (main `eb561d0`): backend 536 passed,
frontend 426 passed, frontend build clean, E2E 11 passed. Later tasks
must not regress these suites; new tests increase the counts.

## M9-T03 — Backend: payments app, fake gateway, webhook reconciliation

**Type**: feat

**Depends on**: M9-T01 (Spec 010 approval, merged PR #48) and M9-T02
(this plan and task list).

### Scope

- Create the flat `backend/payments/` app mirroring `backend/billing/`:
  `apps.py`, `models.py`, `permissions.py`, `serializers.py`,
  `services.py`, `gateway.py`, `views.py`, `urls.py`, migrations, and
  tests. Register the app in settings and include its URLs under
  `/api/` in `backend/medicore/urls.py`. Routes are flat:
  `/api/online-payments/` plus `webhook/`, `{id}/simulate/`,
  `{id}/refund/` (plan.md API groups; contract docs/api-contract.md
  §12a).
- Add `OnlinePayment` exactly as specified in plan.md: gateway
  reference (unique), invoice FK, payment OneToOne nullable, amount
  Decimal(12,2), gateway enum (Easypaisa/JazzCash/Bank Transfer/Card,
  OP-07), status enum (Initiated/Paid/Failed/Refunded/Expired,
  FR-005), gateway_event_id (unique, nullable), payment_link,
  expires_at, failure_reason, dispute_reported_at, initiated_by/at,
  paid_at, timestamps. DB constraints: `amount > 0`, unique reference
  and event id, **partial unique constraint one Initiated per invoice**
  (OP-04). No hard delete; no `PUT`/`PATCH`/`DELETE` (405).
- Migration in `backend/billing/`: `Payment.recorded_by` becomes
  nullable (null = system/gateway, spec Data fields). Existing
  serializers/frontend types must tolerate null (frontend display is
  T04; backend serializer must not crash).
- Gateway adapter interface in `gateway.py` with
  `FakeGatewayAdapter` as the v1 default (OP-10): generates the
  gateway reference + clearly-sandbox payment link, signs/verifies
  canonical callbacks. Mode/secret from environment only
  (`MEDICORE_PAYMENTS_GATEWAY_MODE` default `fake`,
  `MEDICORE_PAYMENTS_WEBHOOK_SECRET`); no real credentials, no gateway
  SDK, no card data anywhere (FR-013/FR-014).
- Services (business rules in services, not views):
  - initiate (Billing/Admin): invoice Unpaid/Partially paid only;
    amount positive 2dp ≤ outstanding balance, partial allowed
    (OP-11), locked at initiation; gateway required (OP-07); lazy-
    expire any previous Initiated payment for the invoice in the same
    transaction (re-issue, OP-04); `expires_at` = now + 24h; invoice
    unchanged; adapter failure → error, no record created;
  - lazy expiry: Initiated past `expires_at` → Expired + audit when
    read/listed/re-initiated/called back (no scheduler in v1);
  - webhook reconcile: HMAC-SHA256 verify raw body
    (`X-MediCore-Signature`, constant-time) before trusting any field;
    unverified → 401, nothing recorded, security audit; unknown
    reference → 404 logged; duplicate `event_id` → 200 no-op, never a
    second Payment (OP-05/FR-004); amount mismatch → 400 + audit, no
    Payment; verified success in one transaction with
    `select_for_update` on OnlinePayment + invoice: balance re-checked
    (already paid another way → no Payment, conflict audited for Admin
    manual refund, OP-05), billing `Payment` created (method =
    gateway, reference = gateway_reference, date = paid date
    Asia/Karachi, RCPT receipt OP-06, `recorded_by` null), invoice
    balance/status updated, OnlinePayment Paid + payment linked;
    late success after Expired reconciles if invoice still unpaid
    (FR-018, the one Expired→Paid transition, audited as late);
    failure → Failed + reason, invoice untouched (FR-006);
    dispute → `dispute_reported_at` + audit only, invoice/status
    unchanged (OP-09);
  - refund (Admin only, OP-03): Paid online payment + Paid invoice
    only; reason required; creates Spec 008 `Refund` full paid amount
    (method = gateway, reference = supplied manual reference or
    gateway reference), invoice → Refunded, OnlinePayment → Refunded,
    one transaction; Billing → 403; partial-invoice refund refused
    (judgement call, record for T06);
  - simulate (sandbox only): Billing/Admin, fake mode only (else
    404), drives success/failure/dispute through the same signed
    reconciliation service — demo/E2E path, never a live mark-Paid.
- Permissions per spec matrix with 403 no-leak: Billing/Admin
  initiate/view/simulate, Admin refund; Doctor, Nurse, Lab
  Technician, Pharmacist, Receptionist denied on every staff endpoint
  with a generic error; unauthenticated 401. Responses carry invoice
  number + patient name/MRN only — never `national_id`, clinical
  content, secrets, or card data. Money as decimal strings,
  `"currency": "PKR"` constant; **no fee or settlement field anywhere**
  (OP-01/OP-02).
- Audit events in the same transaction as each mutation:
  `online_payment.initiate`, `.callback`, `.reconcile`, `.fail`,
  `.expire`, `.refund`, `.dispute`, `.conflict`, plus security event
  for unverified callbacks. Metadata: ids, gateway reference, event
  id, amount, status only — never reason text, secrets, full payloads
  (FR-010).
- Record every implementation judgement call in code comments for the
  M9-T06 review (laboratory/prescriptions/billing precedent).
- Update `docs/api-contract.md` §12a, `docs/data-model.md` §3.16c,
  `docs/architecture.md`, and `docs/modules-and-schedule.md` to the
  implemented backend state.

### Verification

- Backend tests written first, covering: model constraints/enums/
  one-active partial unique; initiate happy + partial (US1), invoice
  unchanged (SC-001); over-balance, Paid/Voided/Refunded,
  zero/negative/3dp refused with no record (SC-004); re-issue expires
  previous active; 24h lazy expiry on read/list; each gateway →
  Payment method mapping; verified success partial → Partially paid
  and completing → Paid with exact balances, RCPT receipt,
  `recorded_by` null (US2); duplicate callback → exactly one Payment
  (SC-002); unverified/missing/wrong signature → 401, nothing
  recorded (SC-003); unknown reference 404; amount mismatch refused;
  failure → Failed + reason, invoice unchanged, re-initiation succeeds
  (SC-005); late success after expiry reconciles + late audit; late
  success after cash-paid → no Payment + conflict audit (OP-05);
  dispute flag set, invoice/status unchanged (OP-09); refund
  Admin-only (Billing 403), full only, reason required, non-Paid
  refused; simulate works in fake mode and is 404 outside it; every
  denied role 403 no-leak on every staff endpoint, unauthenticated
  401; no `national_id`/card/fee/settlement fields in any response;
  audit events + metadata limits; no PUT/PATCH/DELETE.
- Full backend pytest suite passes from `backend/` with no regression
  from the 536-test baseline; frontend tests/build and E2E still pass;
  all 4 CI jobs green on the PR and on post-merge main.

### Out of scope

Frontend (T04), E2E journey (T05), real gateway adapters/merchant
onboarding/live credentials (OP-10 deferred), patient portal, fees
(OP-01), settlement tracking (OP-02), partial refunds (OP-03), card
handling, scheduler/cron expiry, and any change to Spec 009.

## M9-T04 — Frontend: initiate, link/status, online payments list, refund

**Type**: feat

**Depends on**: M9-T03 merged (the API contract above is live on main).
Load `DESIGN.md` + antislop skills before UI/copy work (repo AGENTS.md).

### Scope

- Typed client `frontend/src/lib/onlinePayments.ts` (decimal-string
  money, integer-paisa preview only, no float arithmetic — billing.ts
  pattern): initiate, list, detail, simulate (sandbox), refund.
- Invoice detail (`/invoices/:id`) online-payment section for
  Billing/Admin on Unpaid/Partially paid invoices: amount input capped
  at outstanding balance with guidance, gateway picker (Easypaisa /
  JazzCash / Bank Transfer / Card), initiate → active payment card
  with copyable payment link/reference, gateway, amount, expiry
  countdown/date, status badge (not colour alone); re-issue action
  (expires previous, OP-04); history of online payments for the
  invoice with Failed/Expired reasons; reconciled payment shows RCPT
  receipt with gateway name + reference (OP-06); `recorded_by` null
  displays as online gateway, never blank/crash.
- Sandbox simulate controls (success/failure) shown only when the API
  reports fake mode, clearly labelled sandbox/demo — never presented
  as marking Paid by hand in live mode.
- `/online-payments` list page (Billing/Admin nav entry): status/
  gateway filters, invoice number + patient name/MRN, amount, gateway,
  status, initiated/paid dates; dispute badge visible to Admin
  (OP-09); Admin-only refund action with mandatory reason (absent for
  Billing, OP-03).
- No fee, settlement, or "processing time" copy anywhere (OP-01/
  OP-02). Denied roles see no nav/routes and make zero API calls.
  44px targets, labelled fields, field-level errors from nested DRF
  responses (existing `lib/api.ts` flattening).

### Verification

- Component tests: initiate form validation (over-balance, zero,
  gateway required), link/expiry/status display, re-issue, simulate
  controls sandbox-labelled and hidden when not fake, refund absent
  for Billing / present for Admin with reason required, dispute badge,
  receipt gateway info, denied-role zero API calls, no fee/settlement
  text.
- Frontend suite + build pass with no regression from 426; backend
  and E2E still pass; all 4 CI green on PR and post-merge main.
  Mobile-viewport check of invoice detail + list before reporting.

### Out of scope

E2E journey (T05), real gateway redirect pages, patient-facing pages,
email/SMS link sending, partial refunds, settlement/fee displays.

## M9-T05 — Tests: gap analysis, permission/coverage probes, E2E journey

**Type**: test

**Depends on**: M9-T04 merged.

### Scope

- Gap analysis against Spec 010: US1–US3 acceptance scenarios,
  FR-001–FR-019, SC-001–SC-006, OP-01–OP-11, permissions matrix —
  verdict per item in test-file headers (M8-T05 pattern); close gaps
  test-first, fixing any production bug found with a failing test
  first.
- Backend gap probes: concurrent/duplicate callback sequential
  simulation, expiry boundary (exactly 24h), re-issue race with
  one-active constraint, amount edge values (0.01, MAX_MONEY),
  webhook malformed JSON/missing fields, dispute on Initiated vs
  Paid, refund after dispute, audit metadata leak probes.
- Frontend gap probes: expiry display past-due, long reference/link
  wrapping on mobile, error states, filter combinations.
- Playwright E2E: create invoice → initiate online payment → sandbox
  simulate success → invoice Paid + receipt visible; failure path
  leaves invoice unchanged and re-initiation succeeds; denied-role
  no-access probe.

### Verification

- New tests pass; full backend/frontend/E2E suites pass with counts
  reported against 536/426/11 baselines; all 4 CI green on PR and
  post-merge main.

### Out of scope

New features beyond gap fixes; real gateway integration; load testing.

## M9-T06 — Review + converge, then tag M9-v1.0.0 — DONE 2026-12-24

Spec 010 verified (US1–US3, FR-001–FR-019, SC-001–SC-006,
OP-01–OP-11); judgement calls 1–8 confirmed; two gaps fixed
test-first in `backend/payments/tests/test_m9_t06_review.py`
(out-of-order failure callback after a final state; future gateway
paid_at). Tag `M9-v1.0.0` on this task's upstream merge commit.

**Type**: docs/review

**Depends on**: M9-T05 merged.

### Scope

- Verify Spec 010 US1–US3 / FR-001–FR-019 / SC-001–SC-006 /
  OP-01–OP-11 against T03–T05 implementation and tests; confirm or
  correct every judgement call recorded in T03/T04 (adapter-failure
  no-record, lazy expiry, simulate sandbox endpoint, partial-invoice
  refund refusal, Expired→Paid late-success exception, recorded_by
  null).
- Converge docs: spec/plan/tasks status, `docs/modules-and-schedule.md`
  M9 complete, api-contract §12a, data-model §3.16c, architecture —
  no stale draft/awaiting-approval wording.
- Tag `M9-v1.0.0` on the upstream merge commit with release notes;
  verify post-merge main CI green and fork synced.

### Verification

- All 4 CI green on PR and post-merge main; tag + release published;
  final backend/frontend/E2E counts reported.

### Out of scope

M10 Spec 009 work, real merchant onboarding, Master Plan §§19–23.
