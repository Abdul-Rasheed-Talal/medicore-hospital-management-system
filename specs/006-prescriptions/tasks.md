# Tasks: Prescriptions (006) — Module M7

**Spec**: [spec.md](./spec.md) (APPROVED 2026-12-11, P-06–P-12; P-13
creation ownership approved 2026-12-12)

**Plan**: [plan.md](./plan.md) (converged with the implemented codebase
in M7-T02)

No `tasks.md` precedent exists in earlier spec folders, so this file
follows the per-module task definitions in
`docs/modules-and-schedule.md`: T03 backend, T04 frontend, T05 tests,
T06 review + converge. Each task is worked test-first, committed in the
`M7-T0<m> (feat/fix/docs/test): ...` format, pushed to the fork, opened
as a cross-fork PR, and merged only when all CI checks are green. The
post-merge main CI run and fork sync are verified before a task is
reported done.

Starting baselines at M7-T02 (main `e1ac115`): backend 404 passed,
frontend 284 passed, frontend build clean, E2E 7 passed. Later tasks
must not regress these suites; new tests increase the counts.

## M7-T03 — Backend: prescriptions app, API, merge re-pointing

**Type**: feat

**Depends on**: M7-T01 (Spec 006 approval, merged PR #35) and M7-T02
(this plan and task list).

### Scope

- Create the flat `backend/prescriptions/` app mirroring
  `backend/laboratory/`: `apps.py`, `models.py`, `permissions.py`,
  `serializers.py`, `services.py`, `views.py`, `urls.py`, migrations,
  and tests. Register the app in settings and include its URLs under
  `/api/` in `backend/medicore/urls.py`.
- Add the `Prescription` model exactly as specified in plan.md:
  encounter/patient/prescriber FKs, six required structured medication
  fields, optional instructions, Draft / Finalized / Cancelled status
  with a database check constraint, created/finalised/cancelled actor
  and timestamp fields, cancellation reason, indexes, and newest-first
  ordering. One record is one medication (P-11); no catalog, safety,
  dispensing, or print fields (P-06, P-08, P-09, P-10).
- Implement services for create, edit draft, finalise, and cancel.
  Business rules live in services, not views/serializers:
  - create only for a Doctor, only on a Finalized encounter (P-02),
    and only when that encounter belongs to the signed-in Doctor
    (P-13; another Doctor's encounter returns 403 with a generic
    message and no identity or encounter-detail leak);
  - patient and prescriber are server-derived; client-supplied
    patient, prescriber, status, actor, and timestamp values are never
    trusted;
  - all six structured fields are required and non-blank;
    instructions are optional (P-01);
  - only the prescriber may edit a Draft, finalise, or cancel
    (P-04, P-07); Finalized/Cancelled records cannot be edited;
    Cancelled is terminal; cancellation requires a non-blank reason
    (P-03);
  - duplicate medication records for one encounter are allowed with
    no block or warning (P-08, P-11).
- Implement `PrescriptionAccess`: Doctor-only for every action,
  own-only list scope (P-12), prescriber-only object access, and
  denial for Admin, Receptionist, Nurse, Lab Technician, Pharmacist,
  Billing, and unauthenticated callers.
- Implement serializers and the viewset for the plan.md API contract:
  create, paginated/filterable own list, detail, PATCH own Draft,
  `finalize/`, and `cancel/`. No `PUT` and no `DELETE`. Responses
  carry patient id/MRN/name and encounter id/status/datetime only —
  never `national_id`, encounter notes, or diagnoses.
- Write audit events through `audit.services.record_event` for
  `prescription.create`, `prescription.finalize`, and
  `prescription.cancel`, in the same transaction as each mutation,
  with metadata limited to ids/MRN/status context and no medication,
  instruction, or cancellation-reason text.
- Implement `repoint_prescriptions_for_merge(*, user, kept, losing)`
  in `backend/prescriptions/services.py` and call it from
  `backend/patients/services.py::merge_patients` inside the existing
  merge transaction, per the plan.md contract: all statuses re-point,
  encounter FK unchanged, one `prescription.repointed` audit event per
  prescription, and re-pointing never refuses the merge because Spec
  006 has no per-patient uniqueness rule for prescriptions.
- Record every implementation judgement call in code comments for the
  M7-T06 review, following the laboratory precedent.
- Update `docs/api-contract.md` §10, `docs/data-model.md` §3.11,
  `docs/architecture.md`, and `docs/modules-and-schedule.md` to the
  implemented backend state (M7-T02 done, M7-T03 in progress, then
  merged details in the following task's schedule update).

### Verification

- Backend tests are written first and fail before implementation,
  covering: model/status constraint; create happy path; each required
  field missing/blank; optional instructions; no-encounter and Draft
  encounter refusal; P-13 another-Doctor 403 with no leak; untrusted
  client-supplied patient/prescriber/status/timestamps; own-only list
  with encounter/patient/status filters, ordering, and pagination;
  detail/edit/finalise/cancel object denial for another Doctor;
  denial for every non-Doctor role and unauthenticated callers; Draft
  edit; Finalized/Cancelled edit refusal; finalise metadata and
  invalid transitions; cancel from Draft/Finalized, missing-reason
  refusal, and terminal Cancelled; duplicate medication allowed;
  audit events and metadata limits; no `national_id` or encounter
  clinical content in any response; no PUT/DELETE.
- Patient-merge tests prove Draft, Finalized, and Cancelled
  prescriptions re-point to the surviving patient in the merge
  transaction, keep their encounter/status/fields/history, emit one
  `prescription.repointed` event each, remain readable under the
  surviving MRN, and never refuse the merge.
- Full backend pytest suite passes from `backend/` with no regression
  from the 404-test baseline; frontend tests/build and E2E still pass;
  all 4 CI jobs green on the PR and on post-merge main.

### Out of scope

Frontend pages/client (T04), E2E journey (T05), catalog, safety
checking, Pharmacist access, dispensing, print step, and any change to
Specs 007–010.

## M7-T04 — Frontend: prescription list, form, detail, encounter history

**Type**: feat

**Depends on**: M7-T03 merged (the API contract above is live on main).

### Scope

- Add `frontend/src/lib/prescriptions.ts`, mirroring
  `frontend/src/lib/laboratory.ts`: status type/list, reference and
  prescription types, create/update/cancel inputs, Doctor-only role
  gate, Asia/Karachi datetime formatting, and typed
  list/get/create/update/finalize/cancel calls over the existing `api`
  helper. Backend field errors are surfaced verbatim.
- Add `PrescriptionsPage` at `/prescriptions`: the Doctor's own
  prescriptions, status filter, and create form with a picker over the
  Doctor's own Finalized encounters (existing encounters client,
  server-scoped; client-side name/MRN filter as in the laboratory
  create form). Labelled free-text inputs for medication name,
  strength, dosage, route, frequency, duration, and optional
  instructions. No catalog, autocomplete, suggested/default dose or
  duration, safety warning, or print action.
- Add `PrescriptionDetailPage` at `/prescriptions/:id`: patient MRN +
  name, encounter context, prescriber, structured fields, status as
  text, and created/finalised/cancelled actors, timestamps, and
  cancellation reason. Draft: edit, finalise, cancel with reason.
  Finalized: read-only except cancel with reason. Cancelled:
  read-only with reason shown. Typed edits must survive a same-record
  refetch (form-sync discipline from M5/M6).
- Add a prescription-history section to `EncounterDetailPage` for the
  authoring Doctor on a Finalized encounter: own prescriptions for the
  encounter in all states, detail links, and a create entry point to
  `/prescriptions?encounter=<encounter-id>` with that encounter
  preselected.
  Receptionist schedule-context viewers and all non-Doctor roles see
  no prescription content or controls.
- Wire routes in `App.tsx` and a Doctor-only Prescriptions nav entry
  in `Layout.tsx`. A non-Doctor opening a prescription route directly
  sees a no-access message and the page makes no prescription API
  call, mirroring the laboratory pages.
- Record frontend judgement calls in code comments for M7-T06.
- Update `docs/ux-flows.md` and `docs/modules-and-schedule.md` to the
  implemented frontend state.

### Verification

- Client tests cover URLs, methods, bodies, query parameters, role
  gate, and backend error propagation.
- Component tests cover: Doctor-only nav/route behaviour with no API
  call for non-Doctors; own list and status filter; finalised-encounter
  picker; required-field and backend field-error display; create,
  edit, finalise, and cancel flows; Finalized/Cancelled read-only
  states; cancellation reason display; encounter prescription
  history; absence of catalog/suggestion/safety/print UI; typed edits
  surviving a same-record refetch.
- Full frontend Vitest suite passes with no regression from the
  284-test baseline, `npm run build` is clean, backend suite still
  passes, E2E still passes, and all 4 CI jobs are green on the PR and
  on post-merge main.

### Out of scope

Backend behaviour changes (report any genuine API gap instead of
working around it silently), E2E journey (T05), catalog, safety
checking, Pharmacist access, dispensing, and print step.

## M7-T05 — Tests: gap analysis, permission/coverage probes, E2E journey

**Type**: test

**Depends on**: M7-T03 and M7-T04 merged.

### Scope

- Gap-analyse T03 backend and T04 frontend against Spec 006 US1–US3,
  FR-013–FR-013d, FR-020–FR-024, SC-001–SC-007, the permissions
  table, and P-01–P-13. Hunt permission and coverage gaps the way the
  M5/M6 tests rounds did; fix real production gaps test-first in the
  same branch and report anything deliberately left for T06.
- Add backend gap tests for any uncovered combinations, including
  every role × create/list/detail/edit/finalise/cancel, P-13 creation
  on another Doctor's encounter (403, no leak, no record created),
  filters that attempt to widen own-only scope, invalid transitions
  from every state, audit metadata limits, and patient-merge
  re-pointing across statuses with results readable under the
  surviving MRN.
- Add frontend gap tests for role gates, filters, form error paths,
  read-only states, encounter history, and form-sync no-wipe
  behaviour.
- Add `frontend/e2e/prescriptions.spec.ts`: a Doctor finalises an
  encounter, creates a prescription draft from it, edits it,
  finalises it, sees it in the encounter prescription history, creates
  and cancels another prescription with a reason, and sees the
  Cancelled record retained. Add no-access role probes for
  Receptionist, Nurse, Lab Technician, Pharmacist, Billing, and
  Admin, seeding E2E users only if the existing seed does not already
  cover a role. Derive all dates/data at run time; no hard-coded
  calendar dates.
- Clean only E2E-named dev-database residue if the known page-1-only
  setup-list fragility is hit, following the M5/M6 precedent; never
  delete audit events or seed users.
- Update `docs/modules-and-schedule.md` (M7-T04 done, M7-T05 in
  progress).

### Verification

- Every Spec 006 scenario, FR, SC, permission cell, and decision
  P-01–P-13 is checked with a recorded verdict.
- Full backend pytest, frontend Vitest, frontend build, and Playwright
  E2E suites pass with no regression from the T03/T04 totals; E2E is
  run twice if shared code changed.
- All 4 CI jobs green on the PR and on post-merge main.

### Out of scope

New features, spec wording changes (T06), catalog, safety checking,
Pharmacist access, dispensing, print step, and the setup-list
pagination product change.

## M7-T06 — Review + converge, then tag M7-v1.0.0

**Type**: fix/chore (docs/test as needed)

**Depends on**: M7-T03, M7-T04, and M7-T05 merged.

### Scope

- Verify every Spec 006 acceptance scenario (US1–US3), FR-013–FR-013d,
  FR-020–FR-024, SC-001–SC-007, the permissions table, and decisions
  P-01–P-13 against the T03 backend, T04 frontend, and T05 tests.
- Confirm or dispute every judgement call recorded in T03/T04 code
  comments, with evidence. Fix any real gap test-first; amend spec or
  docs wording only where implementation and approved decisions show
  the wording is wrong, and record any new owner decision explicitly.
- Re-check the forbidden behaviours by review and test evidence: no
  treatment recommendation, automated dosing, safety checking,
  catalog, Pharmacist access, dispensing, or print step anywhere in
  the module (FR-013d, P-06, P-08, P-09, P-10).
- Converge stale documentation: spec/plan/tasks status, API contract,
  data model, architecture, UX flows, and `docs/modules-and-schedule.md`
  (M7-T05 done, M7-T06 in progress; module-complete wording lands with
  the tag). Flag pre-existing staleness outside M7 scope rather than
  silently expanding the review.
- Watch for flaky tests across repeated full-suite runs; root-cause
  and fix test-only flakes without weakening assertions.

### Verification

- Full backend pytest, frontend Vitest (run twice), frontend build,
  and Playwright E2E (run twice) all pass.
- Cross-fork PR merged only on all-green CI; post-merge main CI run
  verified green; fork synced and local clone fast-forwarded.
- Only then tag `M7-v1.0.0` on the merge commit with release notes
  listing M7-T01–T06 and the verification evidence, per
  `docs/modules-and-schedule.md`. M7 is not formally complete before
  the tag exists.

### Out of scope

M8 Billing work, catalog/safety/dispensing/print features, and any
behaviour change without a spec basis and a test.
