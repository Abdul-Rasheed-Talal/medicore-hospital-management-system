# Implementation Plan: Online Payments (010) — Module M9

**Branch**: `m9-t02-plan` | **Date**: 2026-12-21 | **Spec**: [spec.md](./spec.md)

**Input**: Feature specification from `./spec.md`

**Status**: Implemented M9-T03–T06; T06 review/converge 2026-12-24,
module complete, tagged M9-v1.0.0 on the T06 merge commit. Converged
in M9-T02 with the implemented codebase (upstream
main `eb561d0`, M8 complete/tagged M8-v1.0.0). Spec 010 was **APPROVED
2026-12-21** (OP-01–OP-11 as proposed, resolving OQ-010-2–OQ-010-10;
gateways OQ-010-1 resolved 2026-11-22). This plan is the implementation
instruction for M9-T03–T06; no coding before this plan merges.

## Summary

Build online payment collection against Spec 008 invoices: Billing/Admin
initiates an online payment (gateway picked at initiation — Easypaisa,
JazzCash, Bank Transfer, or Card via Stripe adapter, OP-07) for an amount
up to the outstanding balance (partial allowed, OP-11); the patient pays
on the gateway's page via a 24-hour link (OP-04); the gateway's verified
callback/webhook reconciles the result — success creates a Spec 008
Payment record (method = chosen gateway method, receipt from the RCPT
series showing gateway name + reference, OP-06) and updates invoice
balance/state in one transaction; failure/expiry leaves the invoice
unchanged. Duplicate callbacks are idempotent no-op successes (OP-05);
unverified callbacks are rejected; no human may mark an online payment
Paid; no fee is added or shown (OP-01); no settlement tracking or date
is claimed (OP-02); currency PKR constant (OP-08); refunds Admin-only,
full only, reason required (OP-03); disputes never change the invoice
automatically (OP-09); v1 runs sandbox/test mode with a **fake gateway
adapter by default**, real credentials from environment only (OP-10).

Technical approach: modular monolith as implemented in M1–M8 — React +
TypeScript + Vite + Tailwind + shadcn/ui frontend, Django + DRF backend
(flat apps, no `apps/` package), PostgreSQL production / SQLite dev+E2E.
M9 adds a flat `backend/payments/` app (separate from `billing`, which
owns invoices and offline payment recording), a gateway adapter
interface with the fake adapter as the v1 default, REST API under
`/api/online-payments/` plus a signature-verified public webhook
endpoint, money as `Decimal`/`NUMERIC`, online-payment state as an
explicit enum with enforced transitions, audit events for
initiation/callback/reconciliation/failure/expiry/refund/dispute.

## Technical Context

**Language/Version**: Python 3.12, TypeScript 5.x, Node 22 (CI) — as
implemented; ADR-001 accepted.

**Primary Dependencies**: Django + DRF, React + Vite, Tailwind +
shadcn/ui (existing). No gateway SDK in v1: the fake adapter is
in-repo; real Easypaisa/JazzCash/Stripe adapters are added behind the
same interface only when a hospital supplies merchant credentials
(OP-10, deferred in spec).

**Storage**: PostgreSQL (production), SQLite (dev/E2E) — existing setup.

**Testing**: pytest + Django test client (backend, run from `backend/`),
Vitest + React Testing Library (frontend), Playwright (E2E: initiate →
sandbox-simulated success → Paid). Baselines at M9-T02: backend 536,
frontend 426, E2E 11 — later tasks must not regress these.

**Target Platform**: Modern desktop browsers; usable on smaller screens.

**Performance Goals**: List/detail API < 2s on demo data (Master Plan
NFR-05); webhook answers quickly, reconciliation inside the request.

**Constraints**: Synthetic data only; sandbox/fake mode only outside a
real merchant deployment; credentials via environment only; no card
data stored/logged/displayed; backend validation authoritative; no hard
deletion; no floats for money; no fee/settlement claims (OP-01/OP-02).

**Scale/Scope**: Single hospital; tens of staff; online payments a small
fraction of invoice volume in demo data.

## Constitution Check

| Principle | Check for this feature |
|---|---|
| I. Requirements-first | Spec approved 2026-12-21 (OP-01–OP-11); this plan + tasks.md precede coding. PASS. |
| II. Modular architecture | Separate flat `payments` app; gateway behind one adapter interface; billing rules reused, not duplicated. PASS. |
| III. Security/privacy | Billing/Admin only; webhook HMAC-verified before payload trusted; no card data; secrets env-only; name+MRN only via invoice. PASS. |
| IV. Data integrity | Decimal/NUMERIC; unique gateway reference + event id; one-active partial unique constraint; reconciliation in one transaction with row locking. PASS. |
| V. Test-first | Duplicate/unverified/over-balance/late-success/state-transition tests specified in tasks.md before implementation. PASS. |
| VI. Consistent/accessible UX | Existing invoice pages extended; status not by colour alone; labelled forms; 44px targets. PASS. |
| VII. Documentation/traceability | Spec → plan → tasks → tests; api-contract §12a + data-model §3.16c converged in M9-T02. PASS. |
| VIII. Scope discipline | Initiate / callback / reconcile / refund / dispute-flag only. No portal, fees, settlement, card handling, live onboarding. PASS. |

## Project Structure

### Documentation (this feature)

```text
specs/010-online-payments/
├── spec.md    # APPROVED 2026-12-21 (OP-01–OP-11)
├── plan.md    # This file (converged M9-T02)
└── tasks.md   # M9-T03 backend, T04 frontend, T05 tests, T06 review+tag
```

### Source Code (repository root)

```text
backend/
├── accounts/ organization/ patients/ appointments/ encounters/
├── laboratory/ prescriptions/ billing/ audit/ reporting/   # existing
├── payments/               # NEW in M9-T03 (flat app, M8 pattern)
│   ├── apps.py models.py permissions.py serializers.py
│   ├── services.py         # initiate, expire, reconcile, refund, dispute
│   ├── gateway.py          # adapter interface + FakeGatewayAdapter (default)
│   ├── views.py urls.py    # staff viewset + webhook + sandbox simulate
│   ├── migrations/ tests/
└── medicore/               # settings (env gateway config), urls

frontend/src/
├── lib/onlinePayments.ts   # typed client (M9-T04)
├── pages/OnlinePaymentsPage.tsx        # /online-payments list
├── pages/InvoiceDetailPage.tsx         # initiate/link/status/refund section
└── App.tsx / components/Layout.tsx     # route + Billing/Admin nav
```

**Structure Decision**: Flat `backend/payments/` mirroring
`backend/billing/`. All prerequisites exist on main `eb561d0`, including
M8 billing (`Invoice`, `Payment`, `Refund`, `BillingSequence`,
`record_payment`/`refund_invoice` services, RCPT numbering). M9 reuses
billing's balance/state/numbering rules inside its own transaction; it
does not fork them.

## Data model sketch

No separate `data-model.md` section is written beyond §3.16c (converged
in M9-T02): the entity below is the full sketch. Amounts PKR (OP-08,
serialised as constant, not stored — same as Spec 008 B-03).

### OnlinePayment

| Field | Type | Notes |
|---|---|---|
| id | UUID (PK) | Internal key |
| gateway_reference | String, unique, indexed | System-generated unique reference (exact format an adapter detail; fake adapter generates it server-side, never client-supplied) |
| invoice | FK → billing.Invoice | Unpaid/Partially paid at initiation |
| payment | OneToOne → billing.Payment, nullable | Set on reconciliation; the money record (OP-06 receipt) |
| amount | Decimal(12, 2) | Positive, ≤ balance at initiation, locked (OP-04); partial allowed (OP-11) |
| gateway | Enum: Easypaisa / JazzCash / Bank Transfer / Card | Picked at initiation (OP-07); maps 1:1 to Spec 008 Payment method |
| status | Enum: Initiated / Paid / Failed / Refunded / Expired | Transitions: Initiated→Paid/Failed/Expired; Paid→Refunded; plus the single FR-018 exception Expired→Paid on a late verified success while the invoice is still unpaid |
| gateway_event_id | String, unique, nullable | Idempotency key; duplicate delivery is a no-op success (OP-05) |
| payment_link | String | Link/reference returned at initiation (fake adapter: clearly-sandbox link) |
| expires_at | DateTime (UTC) | initiated_at + 24h (OP-04) |
| failure_reason | Text, nullable | When Failed; never card data; never in audit metadata |
| dispute_reported_at | DateTime, nullable | OP-09: dispute audited + Admin-visible; status/invoice unchanged |
| initiated_by | FK → User | Billing/Admin |
| initiated_at / paid_at | DateTime (UTC), paid_at nullable | Displayed Asia/Karachi |
| created_at / updated_at | DateTime (UTC) | — |

Constraints: `gateway_reference` unique; `gateway_event_id` unique where
present; `amount > 0` check; **partial unique constraint: at most one
Initiated OnlinePayment per invoice** (OP-04 one active link). Expiry is
**lazy** (no scheduler in v1): an Initiated payment past `expires_at` is
marked Expired (audited) when next read, listed, re-initiated against,
or called back. Initiating while an active payment exists expires the
previous one in the same transaction (re-issue, OP-04) and creates the
new one. Adapter failure at initiation creates **no** record and returns
an understandable error (spec Edge Cases choice, pinned here).

### Reconciliation (webhook)

Canonical v1 callback payload (fake/sandbox adapter; real adapters
translate their gateway's format into this shape):
`{ event_id, gateway_reference, status: succeeded|failed|dispute,
amount, paid_at?, failure_reason? }`, HMAC-SHA256 signed over the raw
body with the environment webhook secret, header
`X-MediCore-Signature`. Verification happens **before** any field is
trusted; unverified → 401, nothing recorded, security audit event.
Verified success, in **one transaction** with `select_for_update` on
the OnlinePayment and invoice: re-check amount equals initiated amount
(mismatch → reject + audit, no Payment), re-check invoice still has
balance ≥ amount (already paid another way → no Payment, conflict
audited for Admin manual refund, OP-05), create billing `Payment`
(method = gateway, reference = gateway_reference, date = paid date
Asia/Karachi, receipt from RCPT series, `recorded_by` null = system/
gateway — M9-T03 migration makes `Payment.recorded_by` nullable),
update invoice balance/status, mark OnlinePayment Paid + link payment.
Duplicate `event_id` → 200 no-op. Failure → Failed + reason, invoice
untouched. Dispute → `dispute_reported_at` + audit, nothing else moves
(OP-09).

### Refund

Admin-only, full only, reason required (OP-03), via
`POST /api/online-payments/{id}/refund/` with `{ reason, reference? }`:
only a Paid online payment whose invoice is Paid (Spec 008 full-refund
rule) — creates the Spec 008 `Refund` (full paid amount, method =
gateway, reference = supplied manual reference or gateway reference),
invoice → Refunded, OnlinePayment → Refunded, all in one transaction.
Fake adapter has no refund API, so v1 always takes the manual-record
path; a real adapter may confirm first when it exists. Partial-invoice
online refunds are refused in v1 (full-only, OP-03) — judgement call
for M9-T06 review.

## API groups (flat routes; contract in docs/api-contract.md §12a)

| Group | Operations |
|---|---|
| `POST /api/online-payments/` | Initiate `{ invoice, amount, gateway }` (Billing/Admin). 201 Initiated + reference/link/`expires_at`. Expires any previous active payment for the invoice (re-issue). 400 if over balance, non-positive/3dp, or invoice Paid/Voided/Refunded. |
| `GET /api/online-payments/?invoice=&status=&gateway=&page=` | List, paginated, newest first; Billing/Admin only; lazy expiry applied. |
| `GET /api/online-payments/{id}/` | Detail: invoice summary (number, patient name/MRN), amount, gateway, status, reference, link, expiry, payment/receipt if reconciled, dispute flag, history from audit. |
| `POST /api/online-payments/webhook/` | Gateway callback (no session auth; HMAC-verified). Duplicate event → 200 no-op; unverified → 401; unknown reference → 404 logged; amount mismatch → 400 logged. |
| `POST /api/online-payments/{id}/simulate/` | **Sandbox only** (fake mode): Billing/Admin simulates gateway success/failure/dispute through the same signed reconciliation path, for demo/E2E. 404/disabled when not in fake mode. Clearly labelled in UI; never a human "mark Paid" in live mode. |
| `POST /api/online-payments/{id}/refund/` | Admin-only full refund `{ reason, reference? }` (OP-03). |

No `PUT`/`PATCH`/`DELETE` (405). Staff endpoints: unauthenticated 401,
denied roles generic 403 no-leak (M8 pattern). Money as decimal strings;
`"currency": "PKR"` constant in responses. No fee or settlement field
exists anywhere (OP-01/OP-02).

## Security approach

- Session auth for staff (ADR-001); webhook is the only public endpoint
  and trusts nothing before HMAC verification; constant-time compare;
  secret from environment (`MEDICORE_PAYMENTS_WEBHOOK_SECRET`), gateway
  mode from environment (`MEDICORE_PAYMENTS_GATEWAY_MODE`, default
  `fake`); no credentials in repo/tests beyond obvious fake test values.
- Permissions: Billing/Admin initiate/view/simulate(sandbox); Admin
  refund; Doctor/Nurse/Lab/Pharmacist/Receptionist denied generic 403;
  no patient access. Billing sees name + MRN only via invoice.
- No card data anywhere; audit metadata limited to ids, gateway
  reference, event id, amount, status — never failure/refund reason
  text, secrets, or full payloads.
- Decimal end to end; amount re-validated inside the reconciliation
  transaction; row locking + unique event id against double-counting
  (SQLite: sequential simulation + IntegrityError handling, M8
  precedent; PostgreSQL row locks in production).

## Test strategy

- **Backend unit/API**: initiation happy/partial/over-balance/Paid-
  Voided-Refunded/non-positive/3dp; one-active + re-issue expiry; 24h
  lazy expiry; each gateway enum → Payment method mapping; verified
  success partial→Paid invoice balances + RCPT receipt + recorded_by
  null; duplicate callback exactly one Payment (SC-002); unverified/
  missing signature 401 nothing recorded (SC-003); unknown reference;
  amount mismatch; failure leaves invoice unchanged + re-initiation
  (SC-005); late success after expiry reconciles; late success after
  cash-paid creates no Payment + conflict audit; dispute flag, invoice
  unchanged; refund Admin-only/full/reason, Billing 403; permissions
  per role + 401; no `national_id`/card fields; audit events/metadata;
  simulate disabled outside fake mode; no PUT/PATCH/DELETE.
- **Frontend component**: initiate form (amount/gateway validation,
  balance cap guidance), active link + expiry display, status badges,
  sandbox simulate controls labelled, Admin-only refund absent for
  Billing, dispute badge Admin-visible, no fee/settlement copy, denied
  roles make zero API calls.
- **E2E**: invoice → initiate online payment → simulate success →
  Paid with receipt; failure path leaves invoice unchanged.

Tests first (Principle V); rules are decided (OP-01–OP-11), tasks.md
sequences T03–T06.

## Risks for this feature

- **Money counted twice** — duplicate/concurrent callbacks. Mitigation:
  unique event id + one-transaction reconciliation + row locking +
  dedicated tests.
- **Forged callbacks** — HMAC before trust, no human mark-Paid,
  simulate endpoint fake-mode only.
- **Real gateway differences** — v1 fake adapter only (OP-10); real
  adapters/onboarding are a hospital decision, added behind the
  interface without touching billing rules.
- **Scope creep** — portal/fees/settlement/partial refunds excluded;
  enforced at T06 review.

## Complexity Tracking

| Violation | Why Needed | Simpler Alternative Rejected Because |
|---|---|---|
| None | — | — |
