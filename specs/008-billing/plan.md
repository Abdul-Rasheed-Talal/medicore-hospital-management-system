# Implementation Plan: Billing and Payments (008)

**Branch**: `docs/m8-t02-billing-plan` | **Date**: 2026-12-16 | **Spec**: [spec.md](./spec.md)

**Input**: Feature specification from `./spec.md`

**Status**: Spec APPROVED 2026-12-16 (decisions B-01–B-12 resolving
OQ-008-2–OQ-008-13). Billing is its own separate module (owner decision
2026-11-22). Converged with the approved spec in M8-T01 and with the
implemented codebase in M8-T02 (flat `backend/billing/` app, flat
`/api/invoices/` + `/api/payments/` routes, `lib/billing.ts`,
`/invoices` pages — mirroring M6/M7). tasks.md sequences T03–T06.

## Summary

Build billing and payments (Master Plan §4.2 P1 Candidate, §6 M09, §7
WF-04, §8 FR-016/FR-017): Billing staff create invoices with line items
from approved services in the service catalog, the system computes
subtotal/discount/total with decimal-safe arithmetic in PKR (invoice-level
discounts per B-05, no tax per B-06), cashiers record payments as records
separate from the invoice, and the outstanding balance and invoice state
(Unpaid / Partially paid / Paid / Voided / Refunded) update in the same
database transaction as each payment. Overpayment is rejected by the
backend; void and refund go through an approved, audited process; no
financial record is hard-deleted.

Technical approach: modular monolith — React + TypeScript + Vite +
Tailwind + shadcn/ui frontend, Django + DRF + PostgreSQL backend,
`billing` Django app, flat REST API under `/api/invoices/` and
`/api/payments/` (consistent with `/api/lab-requests/`,
`/api/prescriptions/`), money as Python
`Decimal` / PostgreSQL `NUMERIC`, invoice state as an explicit enum with
enforced transitions, audit events for create/payment/void/refund. Stack
is ACCEPTED (ADR-001, owner approval 2026-11-22); session auth is the
decided auth strategy (Spec 001 D-09).

## Technical Context

**Language/Version**: Python 3.12, TypeScript 5.x, Node 20 LTS (decided,
ADR-001; verify against the lab machines at scaffold)

**Primary Dependencies**: Django 5.x + Django REST Framework, React 18/19
+ Vite, Tailwind CSS + shadcn/ui (all decided, ADR-001 ACCEPTED)

**Storage**: PostgreSQL 16 (Constitution Principle IV requires PostgreSQL)

**Testing**: pytest + Django test client (backend), Vitest + React Testing
Library (frontend), Playwright (E2E, one journey: create invoice → record
payment → Paid)

**Target Platform**: Modern desktop browsers (primary); usable on smaller screens

**Project Type**: Web application (frontend + backend, modular monolith)

**Performance Goals**: Common list/detail API operations respond within 2
seconds under a small demo dataset and local test conditions (Master Plan
NFR-05, provisional)

**Constraints**: Synthetic data only; no real patient or financial records;
no real money moves (payments recorded here are records of money received
offline, not gateway settlement); secrets via environment only; backend
validation is authoritative (frontend validation is usability only); no
hard deletion of invoices, payments, or refunds; no floats for money

**Scale/Scope**: Single hospital, single deployment; tens of staff users;
thousands of invoices in demo data

## Constitution Check

*GATE: Must pass before Phase 0 research. Re-check after Phase 1 design.*

| Principle | Check for this feature |
|---|---|
| I. Requirements-first | Spec APPROVED 2026-12-16 (B-01–B-12). GATE PASSED; M8-T02 writes tasks.md before code. |
| II. Modular architecture | `billing` Django app, separate frontend pages/components, money/state rules in services — not duplicated in views/serializers. PASS by design. |
| III. Security/privacy by design | Auth required; RBAC backend-enforced; least privilege (Billing sees name + MRN only, no CNIC, no clinical notes); synthetic data only; no secrets in code; no patient data in logs. PASS by design. |
| IV. Data integrity | PostgreSQL, `Decimal`/`NUMERIC` for all money, invoice-number and receipt-reference unique constraints, balance + state updated in the same transaction as each payment, migrations version-controlled, no hard delete. PASS by design. |
| V. Test-first | Overpayment, decimal-arithmetic, state-transition, and permission tests are specified before implementation. PASS by design. |
| VI. Consistent/accessible UX | shadcn/ui components, labelled forms, field-level errors, keyboard-operable, visible focus, status not by colour alone. PASS by design. |
| VII. Documentation/traceability | Spec → plan → tasks → tests traceable; API contract documented; every financial change auditable. PASS by design. |
| VIII. Scope discipline | Invoices/payments/discounts/void/refund only. No settlement, banking, insurance, or tax; prices Admin-set in catalog (B-12). PASS. |

## Project Structure

### Documentation (this feature)

```text
specs/008-billing/
├── spec.md              # Feature specification (APPROVED 2026-12-16, B-01–B-12)
├── plan.md              # This file (converged M8-T01, codebase-converged M8-T02)
└── tasks.md             # M8-T02 output: T03 backend, T04 frontend, T05 tests, T06 review
```

### Source Code (repository root)

```text
backend/
├── medicore/            # Django settings (env-based), urls (flat /api/ includes)
├── accounts/            # Users, roles, permissions (M1)
├── organization/        # Departments, staff, service catalog + B-12 price (M2, price added M8-T03)
├── patients/            # Patient identity + merge (M3 — Spec 001)
├── appointments/        # Appointments (M4)
├── encounters/          # Encounters (M5)
├── laboratory/          # Lab requests/results (M6)
├── prescriptions/       # Prescriptions (M7)
├── billing/             # Invoices, line items, payments, refunds (M8-T03)
│   ├── apps.py
│   ├── models.py        # Invoice, InvoiceLineItem, Payment, Refund, BillingSequence
│   ├── permissions.py   # Billing/Admin gate, refund Admin-only, 403 no-leak
│   ├── serializers.py   # Decimal strings, patient id/MRN/name only
│   ├── services.py      # Totals, discount authorisation, numbering, payment/void/refund, merge re-pointing
│   ├── views.py         # DRF viewsets, permission-checked
│   ├── urls.py          # /api/invoices/, /api/payments/, lookup action
│   ├── migrations/
│   └── tests/
└── audit/               # Audit events (shared)

frontend/src/
├── lib/billing.ts       # Typed client, role gate, PKR formatting (M8-T04)
├── pages/InvoicesPage.tsx        # /invoices — list, MRN lookup, create
├── pages/InvoiceDetailPage.tsx   # /invoices/:id — lines, payments, history, receipt view
└── App.tsx / components/Layout.tsx  # Routes + Billing/Admin nav entry
```

**Structure Decision**: Modular monolith, monorepo `frontend/` +
`backend/` + `docs/`, flat backend apps (no `apps/` package) as
implemented in M1–M7. All prerequisites exist on main `e3bdd5d`:
accounts, organization (service catalog), patients, appointments,
encounters, laboratory, prescriptions, audit. M8 adds only
`backend/billing/`, the B-12 `Service.price` field, and the frontend
billing client/pages.

## Data model sketch

No separate `data-model.md` is written for this spec: the entities below
are the full sketch, converged with approved decisions B-01–B-12
(2026-12-16). Amounts are PKR (B-03). The M2 service catalog gains an
Admin-only price field (B-12) as part of M8 backend work.

### Invoice

| Field | Type | Notes |
|---|---|---|
| id | UUID (PK) | Stable internal key; never exposed as the invoice identifier |
| invoice_number | String, unique, indexed | System-generated `INV-YYYY-NNNNNN`, yearly-reset sequence (B-01) |
| patient | FK → Patient | The patient billed, by MRN; Billing sees name + MRN only |
| appointment | FK → Appointment, nullable | Originating appointment; at least one of appointment/encounter required (B-09) |
| encounter | FK → Encounter, nullable | Originating encounter; at least one of appointment/encounter required (B-09) |
| status | Enum: Unpaid / Partially paid / Paid / Voided / Refunded | Explicit enum; transitions enforced in the service layer and by a DB check constraint where practical; zero-total invoices start Paid (B-11) |
| subtotal | Decimal(12, 2) | Exact sum of line totals (PKR) |
| discount_type / discount_value | Enum (fixed/percentage) + Decimal, nullable | Invoice-level discount (B-05) |
| discount_total | Decimal(12, 2) | Computed from type/value; Billing ≤10% of subtotal, above Admin-only |
| discount_reason / discount_authorised_by | Text + FK → User, nullable | Required when a discount is applied (B-05) |
| tax_total | Decimal(12, 2) | Always 0 in v1 (B-06) |
| total | Decimal(12, 2) | = subtotal − discount_total |
| balance | Decimal(12, 2) | total − sum(payments); maintained in the same transaction as each payment; never negative |
| created_by | FK → User | Who created the invoice |
| created_at | DateTime (UTC) | Displayed in Asia/Karachi |
| updated_at | DateTime (UTC) | Displayed in Asia/Karachi |

Constraints: `invoice_number` unique (database); `total >= 0`,
`balance >= 0`, `balance <= total` (database check constraints);
`status` transitions enforced server-side (Unpaid → Partially paid →
Paid; Unpaid → Voided; Paid → Refunded; no other transition).

### InvoiceLineItem

| Field | Type | Notes |
|---|---|---|
| id | UUID (PK) | — |
| invoice | FK → Invoice | — |
| service | FK → ServiceCatalogItem | Approved charge item from M02; never free text |
| description | String | As shown on the invoice (copied from the catalog item at creation) |
| quantity | Positive integer | — |
| unit_price | Decimal(12, 2) | Snapshot of the catalog price at invoice creation; later catalog changes never alter it |
| line_total | Decimal(12, 2) | quantity × unit_price, computed server-side |

Rule: line items are immutable once the invoice is created. Corrections
go through void-and-reissue or refund, never an edit.

### Payment

| Field | Type | Notes |
|---|---|---|
| id | UUID (PK) | — |
| invoice | FK → Invoice | — |
| amount | Decimal(12, 2) | Positive; must not exceed the invoice's outstanding balance at the time of recording |
| method | Enum | Cash / Card / Bank Transfer / Easypaisa / JazzCash (B-04) |
| reference | String, nullable | Transaction reference; required for non-cash methods (B-04) |
| date | Date | Not in the future; at most 7 days in the past with backdate_reason (B-10) |
| backdate_reason | Text, nullable | Required when date is before today (B-10) |
| receipt_reference | String, unique, indexed | System-generated `RCPT-YYYY-NNNNNN` (B-02) |
| recorded_by | FK → User | Who recorded the payment |
| recorded_at | DateTime (UTC) | Displayed in Asia/Karachi |

Rule: recording a payment and updating the invoice balance + status
happens in one database transaction, with the balance re-checked inside
that transaction so two concurrent payments cannot together overpay.

### Refund

| Field | Type | Notes |
|---|---|---|
| id | UUID (PK) | — |
| invoice | FK → Invoice | Must be Paid at the time of the refund |
| amount | Decimal(12, 2) | Must equal the full paid amount in v1; partial refunds refused (B-07) |
| method | Enum | Same allowed values as Payment (B-04) |
| date | Date | Not in the future |
| reference | String, unique | Required |
| reason | Text, required | Why the refund was made |
| processed_by | FK → User | Admin only (B-07) |
| processed_at | DateTime (UTC) | Displayed in Asia/Karachi |

Rule: a full refund moves the invoice to Refunded. The invoice, its line
items, and its payments remain visible — nothing is deleted.

### BillingSequence (numbering, B-01/B-02)

| Field | Type | Notes |
|---|---|---|
| kind | Enum: invoice / receipt | One counter per document kind |
| year | Integer | Asia/Karachi calendar year; sequence resets yearly |
| last_value | Positive integer | Last allocated number |

Unique together `(kind, year)`. Numbers are allocated inside the
invoice-creation / payment-recording transaction with
`select_for_update` on the counter row, formatted
`INV-YYYY-NNNNNN` / `RCPT-YYYY-NNNNNN`. On SQLite (dev/E2E)
`select_for_update` is a no-op, so allocation retries on the
unique-constraint `IntegrityError` on `invoice_number` /
`receipt_reference`; PostgreSQL row locking makes collisions
impossible there. Numbers are never reused, including for voided
invoices.

### Service catalog price (B-12)

`organization.Service` gains `price DecimalField(12, 2)` default
`0.00` (migration in M8-T03). Writable by Admin only via the existing
`IsAdminOrReadOnly` organisation permission; readable by
authenticated roles so Billing can build invoices. Invoice line items
snapshot the price at creation (FR-002/FR-016); a price of 0 is valid
(free service, B-11 zero-total path). Inactive services cannot be
invoiced.

### Patient merge re-pointing

`repoint_invoices_for_merge(*, user, kept, losing)` in
`billing/services.py`, called from `patients.services.merge_patients`
inside the merge transaction (prescriptions pattern): invoices in all
statuses re-point to the surviving patient, appointment/encounter FKs
unchanged, payments/refunds follow their invoice, one
`invoice.repointed` audit event per invoice, never refuses the merge.

## API groups (flat routes, converged M8-T02; contract in docs/api-contract.md §12)

| Group | Operations |
|---|---|
| `GET /api/invoices/lookup/?mrn=` | Narrow billing-context lookup (Billing/Admin, B-12): exact MRN only, returns patient id/MRN/name plus linked appointment/encounter ids, dates, statuses. No CNIC, no clinical content, no free-text search. Unknown MRN → generic 404. Audited (`invoice.lookup`). |
| `POST /api/invoices/` | Create an invoice from approved services (Billing/Admin). At least one of appointment/encounter required (B-09); prices snapshotted (B-12); discount authorisation B-05; 201 with `INV-YYYY-NNNNNN` (B-01), state Unpaid (Paid if zero total, B-11). |
| `GET /api/invoices/?status=&patient=&page=` | List invoices, paginated, newest first; Billing/Admin only. |
| `GET /api/invoices/{id}/` | Invoice detail: line items, payments, refund if any, balance, state-change history (from audit events). |
| `POST /api/invoices/{id}/void/` | Void an Unpaid invoice with a written reason (Billing/Admin). |
| `POST /api/invoices/{id}/refund/` | Refund a Paid invoice in full: method, date, reference, reason (Admin only, B-07). Partial amounts refused. |
| `POST /api/payments/` | Record a payment `{ invoice, amount, method, reference?, date, backdate_reason? }` (Billing/Admin). 201 with `RCPT-YYYY-NNNNNN` (B-02); overpayment, non-cash without reference, future/>7-day-backdated dates rejected (B-04/B-10). Balance + status update in the same transaction. |
| `GET /api/payments/?invoice=&method=&page=` | List payments, paginated; Billing/Admin only. |
| `GET /api/payments/{id}/` | Payment detail. Receipt (B-02) is a frontend view over invoice detail + payment; no receipt endpoint. |

No `PUT`/`PATCH`/`DELETE` on any billing endpoint (405): invoices,
line items, payments, and refunds are never edited or hard-deleted
(FR-009/FR-010). There is deliberately no payment-void endpoint —
Spec 008 corrections are invoice void (Unpaid) and Admin refund
(Paid) only. All endpoints require authentication; denied roles get
a generic 403 revealing nothing about the record; validation errors
return structured field-level errors. Money is serialised as decimal
strings in JSON, never as binary floats. Currency is fixed PKR
(B-03); responses may carry a constant `"currency": "PKR"` for
display, with no currency field stored.

## Security approach

- Django session authentication (decided, ADR-001 / Spec 001 D-09):
  secure HttpOnly cookie, CSRF protection, server-side session
  revocation. No JWT in v1.
- Permission classes per endpoint + object-level checks; deny by default.
  Billing sees name + MRN only for the linked patient; CNIC / B-Form is
  never returned to Billing (encrypted, Receptionist/Admin only — Spec
  001 D-07/D-12), clinical notes are never returned to Billing, and
  Billing has no patient free-text search in v1.
- Invoice numbers and receipt references are generated/validated
  server-side; never trust a client-supplied invoice number.
- All money as `Decimal` end to end: Django `DecimalField`, PostgreSQL
  `NUMERIC`, JSON decimal strings. No `float` anywhere in the money path
  (Master Plan §9.1). A lint/test guard should fail the build if a float
  enters the billing calculation path.
- Discount authorisation is enforced in the service layer on the
  computed discount total: Billing ≤10% of subtotal, above Admin-only,
  reason + authorising user always recorded (B-05). The 10% comparison
  uses exact Decimal arithmetic, so a fixed discount is capped
  identically to a percentage one.
- Audit events `invoice.create`, `invoice.void`, `invoice.refund`,
  `payment.create`, `invoice.lookup`, `invoice.repointed`, written in
  the same transaction as each mutation. Metadata: ids,
  invoice/receipt numbers, MRN, status, amounts as decimal strings —
  never reason text, transaction references, or clinical content.
- No patient or financial data in logs, URLs (beyond the invoice number
  in a path), or error messages beyond what the caller's role may see.
- Rate-limit login; throttle payment endpoints against abuse.

## Test strategy

- **Unit**: decimal arithmetic (sums that expose binary-float error, e.g.
  0.1 + 0.2 cases, must be exact); line-total and subtotal computation;
  balance derivation; state-transition table (allowed vs. refused
  transitions); validation rules (positive amount, 2dp, payment date not
  in the future, receipt reference present).
- **Model/DB**: unique constraints (invoice number, receipt reference),
  check constraints (`balance >= 0`, `balance <= total`), no hard delete,
  migration applies cleanly from fresh setup.
- **API**: auth required (401 unauthenticated), permission allow/deny per
  role (Doctor/Receptionist create or pay → 403), validation errors (400
  with field errors), overpayment rejected with no Payment row created,
  concurrent-payment test (two payments that together exceed the balance
  — only the first succeeds), void/refund flows (void of a Paid invoice
  refused; payment against a Voided invoice refused; line-item edit
  refused).
- **Component**: invoice form, payment form validation feedback, balance
  display, void/refund confirmation dialogs with mandatory reason.
- **E2E (Playwright)**: create invoice → record partial payment →
  Partially paid → record remainder → Paid, with balance shown correctly
  at each step.
- **Security**: object-level access (a Billing user cannot fetch another
  role's forbidden record by changing an ID; CNIC never appears in any
  billing response), audit events recorded.

Tests are written first (Constitution Principle V) and must fail before
implementation. The spec is approved (B-01–B-12), so the rules under test
are decided; M8-T02 sequences the work in tasks.md.

## Risks for this feature

- **Financial rules** — resolved 2026-12-16 as B-01–B-12 (PKR, methods,
  discounts, no tax, Admin-only full refunds, generated references).
  Mitigation: tests encode each decision; changes need a spec amendment.
- **Money arithmetic** — a float anywhere in the path silently corrupts
  totals. Mitigation: `Decimal`/`NUMERIC` end to end, decimal strings in
  JSON, and a dedicated test with float-exposing amounts.
- **Concurrent overpayment** — two payments recorded at once could
  together exceed the balance. Mitigation: balance check + update inside
  one transaction with row locking on the invoice; covered by an API test.
- **Scope creep into real settlement / insurance** — Master Plan §4.3
  excludes both. Mitigation: the spec's out-of-scope list is enforced at
  review; any settlement or insurance work needs a new approved spec.
- **Dependency on the service catalog (M02)** — without approved services
  and prices, invoices cannot be created from approved items (spec
  FR-001). Mitigation: M02 lands before or alongside billing.

## Complexity Tracking

> Fill ONLY if Constitution Check has violations that must be justified.

| Violation | Why Needed | Simpler Alternative Rejected Because |
|-----------|------------|-------------------------------------|
| None | — | — |
