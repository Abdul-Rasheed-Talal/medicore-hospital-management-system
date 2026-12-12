# Implementation Plan: Prescriptions (006)

**Branch**: `docs/m7-prescription-plan` | **Date**: 2026-11-22 | **Spec**: [spec.md](./spec.md)

**Input**: Feature specification from `./spec.md`

**Status**: APPROVED 2026-12-11 by the owner (Q-001–Q-006 resolved as
P-06–P-11, plus P-12 on Doctor view scope); creation ownership P-13
approved 2026-12-12 in the M7-T02 plan round. **Committed module M7**
(owner decision 2026-11-22: Prescription is its own separate module).
M7 history: M1–M6 are complete and tagged (M6 Laboratory tagged
M6-v1.0.0 on `3e5012b`); Spec 006 approval (M7-T01) merged as upstream
PR #35, main `e1ac115`. This plan was converged with the implemented
codebase in M7-T02. The spec is authoritative where they differ.

## Summary

Build prescriptions (Master Plan §6 M06, §8 FR-013): a Doctor records a
structured prescription (medication name, strength, dosage, route,
frequency, duration, instructions) on their **own finalised encounter**
(P-02, P-13), as prescriber, and moves it through Draft → Finalized /
Cancelled states. A finalised prescription is never edited in place —
change means cancel with a reason and reissue (P-03). One record covers
exactly one medication (P-11); medication fields are free text, no
catalog in v1 (P-06); only the prescriber may edit a draft, finalise, or
cancel (P-04, P-07), and a Doctor sees only their own prescriptions
(P-12). The Pharmacist has no access in v1 (P-09) and there is no print
step (P-10). The feature contains no treatment recommendations, no
automated dosing decisions, and no safety checking (interaction /
allergy / duplicate) of any kind (P-08, FR-013d).

Technical approach: modular monolith, mirroring the implemented M6
Laboratory shape — React + TypeScript + Vite + Tailwind + shadcn/ui
frontend, Django + DRF + PostgreSQL backend, flat `prescriptions`
Django app under `backend/prescriptions/`, REST API under
`/api/prescriptions/`, business rules in `services.py`, status values
enforced by a database check constraint plus service-layer transition
rules, and audit events for create / finalise / cancel / patient-merge
re-pointing. Stack is ACCEPTED (ADR-001, owner approval 2026-11-22);
session auth is the decided auth strategy (Spec 001 D-09).

## Technical Context

**Language/Version**: Python 3.12, TypeScript 5.x, Node 22 in CI
(ADR-001 stack; the implemented frontend/backend already run on these)

**Primary Dependencies**: Django 5.x + Django REST Framework, React +
Vite, Tailwind CSS + shadcn/ui (all decided, ADR-001 ACCEPTED)

**Storage**: PostgreSQL in production; the existing dev/E2E SQLite setup
is unchanged by this module

**Testing**: pytest + Django/DRF test client (backend), Vitest + React
Testing Library (frontend), Playwright (E2E: own finalised encounter →
create draft → edit → finalise → history, plus cancel-with-reason and
no-access role probes)

**Target Platform**: Modern desktop browsers (primary); usable on
smaller screens

**Project Type**: Web application (frontend + backend, modular monolith)

**Performance Goals**: Common list/detail API operations respond within
2 seconds under a small demo dataset and local test conditions
(Master Plan NFR-05, provisional)

**Constraints**: Synthetic data only; no real patient records; secrets
via environment only; backend validation is authoritative (frontend
validation is usability only); no hard deletion of prescriptions; no
treatment recommendations, automated dosing, safety checking, catalog,
dispensing, or print step; no medication/instruction/cancellation text
in logs, audit metadata, or error messages beyond what the prescriber
may see; no `national_id` in any prescription representation

**Scale/Scope**: Single hospital, single deployment; tens of staff
users; thousands of patient records, encounters, and prescriptions in
demo data

## Constitution Check

*GATE: Must pass before Phase 0 research. Re-check after Phase 1 design.*

| Principle | Check for this feature |
|---|---|
| I. Requirements-first | Spec 006 APPROVED 2026-12-11 (P-06–P-12); P-13 approved 2026-12-12; committed module M7. PASS. |
| II. Modular architecture | Flat `backend/prescriptions/` app mirroring `backend/laboratory/`; typed client in `frontend/src/lib/prescriptions.ts`; pages under `frontend/src/pages/`; business rules in services — not duplicated in views/serializers. PASS by design. |
| III. Security/privacy by design | Auth required; RBAC backend-enforced; Doctor-only and prescriber-only object checks; creation only on the Doctor's own finalised encounter (P-13); Admin/Receptionist/Nurse/Lab/Pharmacist/Billing denied; synthetic data only. PASS by design. |
| IV. Data integrity | Status check constraint, transactions for mutation + audit, migrations version-controlled, no hard delete, cancel-and-reissue preserves history, patient-merge re-pointing in the merge transaction. PASS by design. |
| V. Test-first | Permission allow/deny tests, P-13 ownership tests, status-transition tests, validation tests, merge re-pointing tests, component tests, and the E2E journey are specified in [tasks.md](./tasks.md) before implementation. PASS by design. |
| VI. Consistent/accessible UX | Existing shadcn/ui components, labelled forms, field-level backend errors, keyboard-operable controls, visible focus, status shown as text and never by colour alone. PASS by design. |
| VII. Documentation/traceability | Spec → plan → tasks → tests traceable; API contract, data model, architecture, UX flows, and schedule updated with the implementation. PASS by design. |
| VIII. Scope discipline | Prescription records only. No recommendations, dosing logic, dispensing, interaction/allergy/duplicate checks (P-08), catalog (P-06), Pharmacist view (P-09), or print step (P-10). PASS — the forbidden behaviours are named in the spec (FR-013d). |

## Project Structure

### Documentation (this feature)

```text
specs/006-prescriptions/
├── spec.md              # Feature specification (APPROVED 2026-12-11; P-13 added in M7-T02)
├── plan.md              # This file, converged with the codebase in M7-T02
└── tasks.md             # M7-T03–T06 implementation tasks and verification
```

### Source Code (repository root)

The layout below is the implemented flat-app layout used by M1–M6,
not the superseded nested-app sketch from the original draft plan.

```text
backend/
├── medicore/
│   ├── settings/        # Existing env-based settings; register `prescriptions`
│   └── urls.py          # Existing root URLs; include `prescriptions.urls` under /api/
├── accounts/            # Users, roles, permissions (M1, complete)
├── patients/            # Patient identity and merge service (M3, complete)
│   └── services.py      # T03 adds the prescription re-pointing call to merge_patients
├── encounters/          # Finalised encounters prescriptions link to (M5, complete)
├── laboratory/          # Implemented shape this module mirrors (M6, complete)
├── prescriptions/       # New in M7-T03
│   ├── __init__.py
│   ├── apps.py
│   ├── models.py        # Prescription model and status constraint
│   ├── permissions.py   # Doctor-only + prescriber object checks
│   ├── serializers.py   # Read/write representations; no national_id
│   ├── services.py      # Create, edit draft, finalise, cancel, merge re-pointing
│   ├── views.py         # DRF viewset; no PUT/DELETE
│   ├── urls.py          # DefaultRouter registration for prescriptions
│   ├── migrations/
│   │   ├── __init__.py
│   │   └── 0001_initial.py
│   └── tests/
│       ├── __init__.py
│       └── test_m7_t03_prescriptions.py
└── audit/               # Shared append-only audit events (complete)

frontend/
├── src/
│   ├── App.tsx          # T04 adds /prescriptions and /prescriptions/:id routes
│   ├── components/
│   │   ├── Layout.tsx   # T04 adds Doctor-only Prescriptions nav entry
│   │   └── ui/          # Existing shadcn/ui primitives; reuse, do not duplicate
│   ├── lib/
│   │   ├── prescriptions.ts       # Typed API client and role gates (T04)
│   │   └── prescriptions.test.ts  # Client tests (T04)
│   └── pages/
│       ├── PrescriptionsPage.tsx          # Own list + create form (T04)
│       ├── PrescriptionsPage.test.tsx
│       ├── PrescriptionDetailPage.tsx     # Detail, draft edit, finalise, cancel (T04)
│       ├── PrescriptionDetailPage.test.tsx
│       └── EncounterDetailPage.tsx        # T04 adds own prescription history/link
└── e2e/
    └── prescriptions.spec.ts              # Full journey + role probes (T05)
```

**Structure Decision**: Modular monolith, monorepo `frontend/` +
`backend/` + `docs/`. The `prescriptions` app is created in M7-T03
because its scope is approved; no future-module app is created early.
Cross-app reads use the owning app's models/services. The only planned
cross-app write hook is `patients.services.merge_patients` calling
`prescriptions.services.repoint_prescriptions_for_merge` inside the
existing patient-merge transaction, following the appointments,
encounters, and laboratory precedents.

## Data model

**Prescription**: id (UUID PK); encounter (FK → Encounter, required,
`PROTECT`, related name `prescriptions`); patient (FK → Patient,
required, `PROTECT`, related name `prescriptions`, derived server-side
from the encounter at creation and thereafter kept in agreement by the
merge re-pointing contract below); prescriber (FK → User, Doctor role,
required, `PROTECT`, related name `prescriptions_as_prescriber`);
medication_name (varchar 255, required); strength (varchar 100,
required); dosage (varchar 100, required); route (varchar 50,
required); frequency (varchar 100, required); duration (varchar 100,
required); instructions (text, optional, blank default); status (enum:
Draft / Finalized / Cancelled, default Draft); created_by (FK → User,
nullable, `SET_NULL`); created_at; updated_at; finalised_by (FK → User,
nullable, `SET_NULL`); finalised_at (nullable); cancelled_by (FK →
User, nullable, `SET_NULL`); cancelled_at (nullable);
cancellation_reason (text, blank default, required by the service when
cancelling).

Constraints and indexes:

- Database check constraint `prescription_status_valid` allows only
  Draft, Finalized, and Cancelled.
- Service-layer transitions only: Draft → Finalized, Draft →
  Cancelled, and Finalized → Cancelled. Cancelled is terminal (P-03).
- The encounter must be Finalized at creation (P-02) and must belong to
  the signed-in Doctor (P-13). The patient is never client-supplied;
  it is copied from that encounter.
- No uniqueness constraint on patient, encounter, prescriber,
  medication, or status. Spec 006 expressly allows the same medication
  to be prescribed twice for one encounter as separate records, and one
  encounter/patient may have many prescriptions (P-11). This absence of
  a per-patient uniqueness rule is what makes merge re-pointing
  non-refusing (see below).
- Indexes: `(patient, created_at)`, `(encounter, created_at)`,
  `(prescriber, created_at)`, and `(status, created_at)`, mirroring the
  laboratory request indexes.
- Default ordering is newest first (`-created_at`, with `-id` as a
  deterministic tie-breaker) for prescription history; the API may
  expose `created_at` and `status` ordering only.
- No medication catalog table, coded value table, safety-check table,
  dispensing fields, or print fields in v1 (P-06, P-08, P-09, P-10).
- No hard delete and no delete endpoint (FR-022).

**AuditEvent** (shared, from the `audit` app, written only through
`audit.services.record_event`): actor, action, target type/id,
timestamp, outcome, and limited non-sensitive metadata. Prescription
actions are `prescription.create`, `prescription.finalize`,
`prescription.cancel`, and `prescription.repointed`. Metadata carries
ids, patient MRN, and status/MRN context only — never medication name,
strength, dosage, route, frequency, duration, instructions,
cancellation reason, encounter notes/diagnoses, or `national_id`.

Relationships: one Encounter → many Prescriptions; one Patient → many
Prescriptions; one User (Doctor) → many Prescriptions as prescriber.
Patient is distinct from User (Master Plan §7.1). One diagnosis does
not automatically imply a prescription, and a prescription does not
imply a diagnosis beyond the encounter it links to (Master Plan §7.1).

## Patient-merge re-pointing contract

T03 implements `repoint_prescriptions_for_merge(*, user, kept, losing)`
in `backend/prescriptions/services.py` and calls it from
`backend/patients/services.py::merge_patients`, following
`repoint_lab_requests_for_merge` and its `lab.request_repointed` audit
event. The contract is:

1. It runs inside the existing `merge_patients` `transaction.atomic()`
   block, after the encounter re-pointing and alongside the other
   record re-pointing calls. If saving a prescription or writing its
   audit event fails, the whole patient merge rolls back.
2. Every prescription whose `patient` is the losing record — Draft,
   Finalized, and Cancelled alike — is updated to the surviving
   (`kept`) patient. The encounter FK does not change: the encounter
   itself is re-pointed by the encounters precedent, so the
   prescription, encounter, and surviving MRN agree after the merge.
3. Exactly one `prescription.repointed` audit event is written per
   re-pointed prescription, targeted at that prescription, with
   metadata limited to `kept_mrn` and `archived_mrn`.
4. Re-pointing never refuses the merge on prescription grounds. Spec
   006 has no per-patient, per-encounter, per-medication, or
   one-open-record uniqueness rule for prescriptions; duplicate
   medication records are expressly allowed. There is therefore no
   prescription equivalent of the encounters one-open-draft collision.
5. Status, structured fields, prescriber, timestamps, and cancellation
   history are unchanged. Archived patients' prescriptions are not
   moved or deleted; they remain readable history to the prescriber.

## API contract

All endpoints require authentication. Only a Doctor has any
prescription access in v1; object access is prescriber-only. List
queries are scoped to the signed-in prescriber before filters are
applied, so `patient` and `encounter` filters can never widen access.
Detail/mutation requests for another Doctor's prescription return 403
(not a silent success and not data-bearing), following the laboratory
object-permission shape. Validation errors return structured
field-level errors. There is no `PUT` and no `DELETE` endpoint (405).

The read representation is the same for list and detail:
`{ id, patient: { id, mrn, full_name }, encounter: { id, status,
encounter_datetime }, prescriber: { id, username, full_name },
medication_name, strength, dosage, route, frequency, duration,
instructions, status, created_by, created_at, updated_at,
finalised_by, finalised_at, cancelled_by, cancelled_at,
cancellation_reason }`. Actor fields other than `prescriber` follow the
laboratory convention (username or null). No representation contains
`national_id`, encounter notes, diagnoses, or any suggested medication,
dose, or duration.

| Group | Operations |
|---|---|
| `POST /api/prescriptions/` | Create a Draft prescription (Doctor only). Body: `{ encounter, medication_name, strength, dosage, route, frequency, duration, instructions? }`. The encounter must be Finalized (400 otherwise, P-02) and authored by the signed-in Doctor (403 otherwise, P-13, with a generic message naming neither the other Doctor nor encounter details). Patient and prescriber are server-derived; client-supplied patient, prescriber, status, and timestamps are never trusted. The six structured fields are required and non-blank; instructions are optional (P-01). Returns 201. |
| `GET /api/prescriptions/?encounter=&patient=&status=&ordering=&page=&page_size=` | Paginated list of the signed-in Doctor's own prescriptions only (P-12), using `MediCorePagination` (20/page, max 100). Default ordering newest first. Filters never widen the own-only scope. |
| `GET /api/prescriptions/{id}/` | Prescription detail (prescriber only, P-12). Another Doctor and every non-Doctor role are denied. |
| `PATCH /api/prescriptions/{id}/` | Edit the prescriber's own Draft. Only medication fields and instructions may change; encounter, patient, prescriber, and status cannot be changed through PATCH. Finalized/Cancelled edits return 400 (P-03). |
| `POST /api/prescriptions/{id}/finalize/` | Finalise the prescriber's own Draft. Sets status Finalized plus `finalised_by`/`finalised_at`. Already Finalized or Cancelled returns 400. |
| `POST /api/prescriptions/{id}/cancel/` | Cancel the prescriber's own Draft or Finalized prescription. Body: `{ "reason": "..." }`; a non-blank reason is required. No other Doctor and no Admin may cancel (P-07). Cancelled is terminal. |

No endpoint suggests, recommends, defaults, or calculates any
medication, dose, or duration, and none performs safety checking
(P-08), dispensing (P-09), or printing (P-10).

## Frontend plan

- `frontend/src/lib/prescriptions.ts` is a typed client over the
  existing `api` helper, mirroring `lib/laboratory.ts`: status type and
  list, patient/encounter/prescriber reference types, full prescription
  type, create/update/cancel input types, Doctor-only role gate,
  Asia/Karachi datetime formatting, and list/get/create/update/
  finalize/cancel functions. Backend field errors are surfaced, never
  swallowed or replaced with invented clinical guidance.
- `PrescriptionsPage` at `/prescriptions` shows the Doctor's own
  prescriptions with a status filter and a create form. The encounter
  picker loads the Doctor's own Finalized encounters through the
  existing encounters client (server-scoped to the signed-in clinician,
  as in the laboratory create form) and filters them client-side by
  patient name/MRN. The form has labelled free-text inputs for the six
  required structured fields and optional instructions; it offers no
  catalog, autocomplete suggestion, default dose/duration, safety
  warning, or print action.
- `PrescriptionDetailPage` at `/prescriptions/:id` shows patient MRN +
  name, encounter context, prescriber, all structured fields, status as
  text, and created/finalised/cancelled timestamps and actors. A Draft
  offers edit, finalise, and cancel-with-reason controls. A Finalized
  prescription is read-only except cancel-with-reason (cancel and
  reissue, P-03). A Cancelled prescription is read-only and shows its
  cancellation reason. Form-sync effects must not wipe typed edits when
  the same record refetches (the M5/M6 form-sync lesson).
- `EncounterDetailPage` gains a prescription-history section for the
  authoring Doctor on a Finalized encounter: own prescriptions for that
  encounter in all states, links to detail, and a create entry point
  to `/prescriptions?encounter=<encounter-id>` with that encounter
  preselected in the create form.
  It must not expose prescriptions to Receptionist schedule-context
  viewers or any non-Doctor role.
- `App.tsx` adds the two routes inside the existing authenticated
  shell; `Layout.tsx` adds a Prescriptions nav entry only when the
  Doctor role gate passes. A non-Doctor who navigates directly to a
  prescription route sees a no-access message and the page makes no
  prescription API call, mirroring the laboratory pages. The backend
  remains authoritative if a request is made anyway.

## Security approach

- Django session authentication (decided, ADR-001 / Spec 001 D-09):
  secure HttpOnly cookie, CSRF protection, server-side session
  revocation. No JWT in v1.
- `PrescriptionAccess` permission class plus object-level checks:
  Doctor role required for every action; list scoped to
  `prescriber = request.user`; detail/edit/finalise/cancel require
  `prescriber_id = request.user.pk`. Admin, Receptionist, Nurse, Lab
  Technician, Pharmacist, and Billing are denied on every endpoint;
  unauthenticated requests are denied. Deny by default.
- Creation ownership is enforced in the service layer as well as by
  role: the encounter must be Finalized and
  `encounter.clinician_id` must equal the signed-in Doctor's id
  (P-13). Another Doctor's encounter returns 403 with a generic
  message such as “A prescription may only be created on an encounter
  you authored.” It must not name the encounter's clinician or include
  patient, notes, diagnosis, or other encounter details (FR-023).
- Patient, prescriber, status, actor fields, and timestamps are
  server-side only; never trust client-supplied values for them.
- Patient CNIC / B-Form is never exposed through prescription
  endpoints: it is encrypted at rest, visible in full only to
  Receptionist/Admin in patient workflows, masked otherwise, and never
  searchable (Spec 001 D-06, D-12). Prescription serializers carry
  patient id, MRN, and name only.
- Audit events for create, finalise, cancel, and merge re-pointing,
  with metadata limited as described above.
- Existing login rate limiting and session controls are reused; no
  prescription-specific throttle is invented in this plan.

## Test strategy

- **Backend service/API tests (T03, then gap round T05)**: create on
  own Finalized encounter; missing/blank each required field;
  instructions optional; standalone/no-encounter refused; Draft
  encounter refused; another Doctor's Finalized encounter refused with
  403 and no identity/detail leak (P-13); client-supplied patient,
  prescriber, status, and timestamps not trusted; list own-only with
  encounter/patient/status filters and pagination; detail/edit/
  finalise/cancel by another Doctor denied; every non-Doctor role
  denied; unauthenticated denied; Draft edit succeeds; Finalized and
  Cancelled edits refused; finalise transitions and metadata; cancel
  from Draft and Finalized with reason; cancel without reason refused;
  Cancelled terminal; no PUT/DELETE; duplicate medication records
  allowed without warning; audit events and metadata limits; no
  `national_id` or encounter clinical content in responses.
- **Merge tests (T03, probed again in T05)**: prescriptions in Draft,
  Finalized, and Cancelled states re-point from losing to surviving
  patient in the merge transaction; encounter link unchanged; one
  `prescription.repointed` audit event per prescription; fields/status/
  history unchanged; readable under the surviving MRN afterwards;
  merge is not refused because of prescriptions.
- **Frontend client/component tests (T04, then gap round T05)**:
  typed client URLs/methods/bodies and error propagation; Doctor-only
  nav/route gates with no API call for non-Doctors; own list and status
  filter; finalised-encounter picker; required-field and backend
  field-error display; create/edit/finalise/cancel flows; read-only
  Finalized/Cancelled states; cancellation reason display; encounter
  prescription history; no catalog/suggestion/safety/print UI; typed
  edits survive a same-record refetch.
- **E2E (Playwright, T05)**: Doctor finalises an encounter, creates a
  prescription draft from it, edits it, finalises it, sees it in the
  encounter history, creates/cancels another prescription with a
  reason, and sees the Cancelled record retained. Role probes confirm
  Receptionist, Nurse, Lab Technician, Pharmacist, Billing, and Admin
  see no prescription access. E2E data and dates are derived at run
  time; no hard-coded calendar dates.
- **Review (T06)**: verify US1–US3, FR-013–FR-013d, FR-020–FR-024,
  SC-001–SC-007, and P-01–P-13 against T03–T05; confirm or dispute
  every judgement call recorded during implementation; fix gaps
  test-first; converge stale docs; tag M7-v1.0.0 only after the review
  merge and green post-merge main CI.

Tests are written first (Constitution Principle V) and must fail before
the implementation they cover.

## Risks for this feature

- **Approval** — RESOLVED: the owner approved Spec 006 on 2026-12-11
  (Q-001–Q-006 as P-06–P-11, plus P-12) and creation ownership P-13 on
  2026-12-12; implemented as M7.
- **Creation ownership** — RESOLVED as P-13: only the encounter's own
  Doctor may create a prescription on it, mirroring Spec 007 L-14.
  Cover/follow-up prescribing on another Doctor's encounter is not
  granted in v1.
- **No medication catalog (Q-001)** — RESOLVED as P-06: free-text
  medication fields risk inconsistent spelling. Mitigation: accepted
  for v1 (P-05, P-06); a catalog is a later spec decision, not an
  implementation improvisation.
- **No safety checking (Q-003)** — RESOLVED as P-08: interaction /
  allergy / duplicate checks are out of scope and must not be
  half-built. Mitigation: the spec forbids them explicitly (FR-013d,
  P-08); any future check needs its own spec and a clinical knowledge
  source.
- **Prerequisites not built yet** — RESOLVED: auth/RBAC, patients, and
  encounters were built and merged before M7 (M1, M3, M5 complete and
  tagged; M6 Laboratory also complete, tagged M6-v1.0.0).
- **Patient-merge behaviour** — specified above following the lab
  precedent; T03 must implement and test it rather than leaving the
  spec edge case as prose.
- **Scope creep into dispensing/pharmacy (M12)** — a future module.
  Mitigation: the spec's out-of-scope list is enforced at review; the
  Pharmacist receives no v1 access (P-09).

## Complexity Tracking

> Fill ONLY if Constitution Check has violations that must be justified.

| Violation | Why Needed | Simpler Alternative Rejected Because |
|-----------|------------|-------------------------------------|
| None | — | — |
