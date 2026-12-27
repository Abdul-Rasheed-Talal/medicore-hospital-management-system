# Feature Specification: Verification and Release

**Feature Branch**: `m11-t01-spec` (spec; implementation branches to
follow per task)

**Created**: 2026-12-27

**Status**: APPROVED 2026-12-27 — owner approved decisions VR-01–VR-12
as proposed ("All yes — start M11-T01 spec"), resolving the M11
decision pack (`workspace/proactivity/medicore-m11-decisions/`, outside
the repo). **Committed module M11**, the final module. M1–M10 are built
and tagged (M10-v1.0.0 on merge `43db924`, 2026-12-26; backend 699,
frontend 510, E2E 15; upstream main CI #125 all 4 green, fork synced,
fork E2E flake re-run green 2026-12-27). This spec is the
implementation instruction for M11 (Master Plan §4.4 Scope Control
Rule): plan and tasks first (M11-T02), then T03–T06 per the sequence
below. No code is written under this task (T01).

**Input**: Master Plan v1.0, §6 M11 (verification, security review,
deployment, submission), §16.3 release quality gate, §9 NFR-05;
`docs/test-strategy.md` §6 (security testing) and §7 (release quality
gate, 7 items); `docs/deployment-guide.md` (§6 seed promise, §7
backup/restore, OQ-1 hosting, OQ-2); Specs 001–010 (the system being
verified); MediCore Constitution Principles IV, V, VIII.

## Overview

### Problem

M1–M10 each proved their own feature. Nothing yet proves the whole
system as one product: a fresh install from the documented procedure,
a demo dataset every role can sign into, security posture under
production settings, performance against the stated target, behaviour
on a phone-width screen, a backup that actually restores, and
documentation (README, manual, final report) that matches the tagged
code. Today several of those are known gaps, verified 2026-12-27:
no production serving setup exists (docker-compose provides Postgres
only), the `seed_demo_data` command promised in deployment-guide §6
does not exist, the README still claims no feature code exists,
Playwright has zero CI retries and no failure artifacts (the
2026-12-26 fork E2E hang was undiagnosable from CI), and Master Plan
§§19–23 are missing from the document body.

M11 closes exactly those gaps and nothing else (VR-01): verify
M1–M10 as one system against the release quality gate
(test-strategy §7), package it for demo/submission, disclose its
limits honestly, and tag the result. It adds no product features.

### Scope

**In scope**

- Release-gate verification: every test-strategy §7 item mapped to a
  concrete check with recorded evidence (VR-01)
- `seed_demo_data`: idempotent synthetic demo dataset, one user per
  role, full patient journey (VR-03)
- Fresh-install drill from the documented procedure on a clean
  environment, and Postgres backup/restore drill (VR-10)
- Security pass: Django deploy checks, secrets scan, dependency
  audit, login throttle/lockout re-verify, error-response check
  (VR-05)
- Light performance check against NFR-05's provisional 2-second
  target on a larger synthetic set (VR-06)
- Accessibility + mobile-width screenshot pass of main flows (VR-07)
- Playwright CI retries (2) + trace/report artifact on failure
  (VR-04)
- README rewrite, per-role user manual (admin guide folded in),
  known-limits disclosure, final-report alignment checklist
  (VR-08, VR-09, VR-12)
- Release tags `M11-v1.0.0` + `v1.0.0` on the same merge commit,
  after main CI green and fork synced (VR-11)

**Out of scope**

- Any new product feature, role, report, or workflow (VR-01). Gaps
  found during verification are fixed only if Critical/High per
  test-strategy §7 severity; Medium/Low go to known limits (VR-12)
- Hosted public demo (VR-02): local/lab demo only, unless the
  college/supervisor requires a live URL — that answer is still
  owed by the owner and, if yes, becomes a scoped addendum, not a
  silent expansion
- Production hosting engineering: gunicorn/static serving, HTTPS
  termination, managed Postgres, uptime/patching (deployment-guide
  OQ-1/OQ-2 stay open)
- Full load/concurrency testing (k6/locust suites) — VR-06 is a
  measured light check only
- Automated accessibility in CI (axe) — VR-07 is manual + screenshots
- Real payment gateway onboarding; online payments stay sandbox
  (Spec 010 OP-10)
- PDF report export and chart library (Spec 009 DR-04/DR-09 deferred
  them to "M11 polish if wanted" — VR-01 declines: not wanted)

## User Scenarios & Testing *(mandatory)*

### User Story 1 — Fresh install to working demo (Priority: P1)

A person with the repo and the documented procedure — on a clean
environment, without the author's machine state — installs MediCore,
seeds demo data, signs in as each role, and walks the full journey:
registration → appointment → encounter → lab → prescription →
invoice → payment → dashboard.

**Why this priority**: Release gate items 4–5. If setup only works
on the author's machine, the submission fails before any feature is
seen.

**Independent Test**: Clean checkout + documented steps only; every
step succeeds without undocumented intervention; each of the 7 role
logins lands on non-empty, role-appropriate data.

**Acceptance Scenarios**:

1. **Given** a clean environment and the README/deployment guide,
   **When** the documented setup is followed exactly,
   **Then** migrations apply cleanly from scratch, the app starts,
   and no step requires knowledge not written down.
2. **Given** an empty database,
   **When** `seed_demo_data` runs,
   **Then** one user per role (7 roles) plus synthetic patients and a
   complete journey exist, and each role's dashboard/queues show
   data within its authorised scope.
3. **Given** a database that already contains data,
   **When** `seed_demo_data` runs again,
   **Then** it refuses or is a no-op (idempotent) — it never
   duplicates or overwrites existing records.
4. **Given** the seeded demo,
   **When** each role signs in,
   **Then** money figures appear for Billing/Admin only and no role
   sees another role's queue (Spec 009 DR-01/DR-02 still hold on
   seeded data).

### User Story 2 — Security posture is demonstrated, not claimed (Priority: P1)

The release evidence shows production settings engage, no secrets are
committed, dependencies have no known critical vulnerabilities,
login throttling works, and error responses leak nothing.

**Why this priority**: Release gate items 2–3; "security review" is
in the M11 schedule line; CNIC encryption is the headline claim to
defend in viva.

**Independent Test**: Each VR-05 check produces a recorded result
(command + outcome) in the verification report; any Critical/High
finding is fixed and re-checked before tag.

**Acceptance Scenarios**:

1. **Given** production settings with required env set,
   **When** `manage.py check --deploy` runs,
   **Then** it passes, or every warning is fixed or explicitly
   accepted in writing with reason.
2. **Given** the repo and its history,
   **When** a secrets scan runs,
   **Then** no credential, key, `.env`, or real patient data is found
   (demo passwords live in the run sheet only, never in repo, VR-03).
3. **Given** backend and frontend dependencies,
   **When** pip/npm audit runs,
   **Then** no known critical vulnerability remains unaddressed;
   others are recorded with disposition.
4. **Given** repeated failed sign-ins,
   **When** the Spec 002 threshold (5 failures) is crossed,
   **Then** lockout/throttling engages as specified, verified by
   test or recorded manual check.
5. **Given** an error in production mode,
   **When** the response is inspected,
   **Then** it contains no stack trace, secret, or unnecessary
   patient data (Master Plan FR-023).

### User Story 3 — Measured performance and usable on small screens (Priority: P2)

Dashboard, reports, patient search, and invoice list are timed on a
larger synthetic dataset against NFR-05's provisional 2-second
target, and main flows are walked at phone width with screenshots.

**Why this priority**: NFR-05 is a stated target with no measurement
behind it (test-strategy OQ-4); M10 mobile layout was
responsive-by-construction, never visually verified (OQ-5). A
measured number and screenshots beat claims in viva.

**Independent Test**: Verification report records dataset size,
operation, and observed time for each VR-06 operation; screenshot
set covers dashboard, reports, patient, and invoice pages at phone
width; Critical blockers found are fixed.

**Acceptance Scenarios**:

1. **Given** a synthetic set of 1–2k patients/appointments,
   **When** dashboard, a report, patient search, and invoice list
   are loaded locally,
   **Then** each observed time is recorded against the 2-second
   target, pass or fail stated plainly.
2. **Given** main flows at phone width,
   **When** keyboard/focus/labels/contrast are walked manually,
   **Then** no Critical blocker (unreachable action, unreadable
   text, status by colour alone) remains; Medium/Low findings are
   listed in known limits.

### User Story 4 — Backup restores, docs tell the truth (Priority: P1)

A Postgres backup is restored to a scratch database and the system
signs in against it; README, manual, known limits, and the
final-report alignment checklist all match the tagged code.

**Why this priority**: Release gate items 6–7. An untested backup is
not a backup; a README claiming no feature code exists is the first
thing an examiner reads.

**Independent Test**: Restore drill recorded with date/result;
README status, setup, screenshots, and limits verified against the
release commit; alignment checklist maps report claims to
specs/modules/test counts with contradictions listed.

**Acceptance Scenarios**:

1. **Given** a seeded Postgres database,
   **When** `pg_dump` is restored into a scratch database and
   migrations are checked,
   **Then** sign-in works and the seeded patient/appointment are
   visible; the national-id secret pairing requirement is stated
   (restore without the same keys = unreadable CNICs).
2. **Given** the rewritten README and manual,
   **When** they are read against the release commit,
   **Then** status (M1–M11), setup steps, per-role workflows, and
   test counts are accurate, and the academic-prototype /
   synthetic-data note is kept.
3. **Given** the known-limits page (VR-12),
   **When** an examiner reads it,
   **Then** every carried limit is listed with a why/future-work
   one-liner, including sandbox-only payments and CSV-only export.

### Edge Cases

- Seed run against a production-shaped or non-empty database: must
  refuse, never merge demo users into real data (VR-03).
- Demo passwords: generated/documented in the run sheet only; if a
  password appears in repo, docs, or screenshots, that is a
  Critical finding under VR-05.
- Restore with mismatched national-id keys: CNIC fields unreadable;
  drill must demonstrate the pairing note, not discover it live.
- Performance check on SQLite: not valid evidence for the Postgres
  target; VR-06 numbers are recorded with the database used, and
  SQLite concurrency stays a disclosed limit (VR-12).
- A verification check fails late (T06): Critical/High fixes get
  their own PR + CI; the tag waits for main CI green on the exact
  merge commit and fork sync (VR-11), never tags a red main.
- College requires a hosted URL after all (VR-02 open answer):
  scoped addendum with hosting/security decisions, not absorbed
  silently into T03–T06.
- Final-report draft unavailable (VR-09 open answer): alignment
  checklist is produced against Master Plan + specs, and the
  missing-draft gap is recorded rather than invented around.
- Master Plan §§19–23 still missing: explicitly deferred in the
  alignment checklist (supply, reconstruct, or defer in writing —
  owner's call), not silently dropped.

## Requirements *(mandatory)*

### Functional Requirements

- **FR-001**: M11 MUST add no product feature (VR-01). The only new
  code permitted is verification/packaging: `seed_demo_data`,
  Playwright CI configuration, and fixes for Critical/High defects
  found by verification (test-strategy §7 severity definitions).
  Medium/Low findings MUST be recorded in known limits, not fixed
  opportunistically.
- **FR-002**: Every test-strategy §7 release-gate item (1–7) MUST map
  to at least one concrete check in the M11 plan, and the
  verification report MUST record command/procedure, date, and
  outcome for each — evidence, not assertion.
- **FR-003**: `seed_demo_data` MUST create one user per role (exactly
  the 7 Spec 002 roles) and synthetic data covering registration →
  appointment → encounter → lab → prescription → invoice → payment
  → dashboard, MUST be idempotent or refuse a non-empty database,
  MUST use synthetic data only, and MUST NOT commit demo passwords
  to the repo (VR-03). A volume option for the VR-06 dataset
  (1–2k patients/appointments) SHOULD be part of the same command
  or a documented flag.
- **FR-004**: The documented setup + demo procedure MUST be executed
  end-to-end on a clean environment (fresh-install drill) and any
  undocumented step found MUST be written into the docs before tag
  (gate items 4–5).
- **FR-005**: The security pass (VR-05) MUST include: Django
  `check --deploy` on production settings; secrets scan of repo
  and history; pip + npm dependency audit; login throttle/lockout
  re-verification (Spec 002); error-response inspection for stack
  traces/secrets; confirmation that prod.py hardening (DEBUG off,
  secure cookies, HSTS, SSL redirect, X-Frame DENY, refusal of
  insecure SECRET_KEY / missing national-id keys) engages with env
  set. Critical/High findings MUST be fixed and re-checked.
- **FR-006**: The performance check (VR-06) MUST time dashboard,
  reports, patient search, and invoice list on a 1–2k-record
  synthetic set under local conditions, record dataset size,
  database, and observed times against NFR-05's provisional
  2-second target, and state pass/fail plainly. No load-test suite
  is built.
- **FR-007**: The accessibility/mobile pass (VR-07) MUST walk main
  flows manually (keyboard, focus, labels, contrast, status not by
  colour alone) and capture phone-width screenshots of dashboard,
  reports, patient, and invoice pages. Critical blockers MUST be
  fixed; the rest are listed in known limits. No axe-in-CI.
- **FR-008**: Playwright CI MUST be configured with
  `retries: process.env.CI ? 2 : 0` and MUST upload trace + HTML
  report artifacts on failure (VR-04), so a flake self-heals and a
  real failure is diagnosable from CI alone. Workflow-file changes
  follow the established browser route.
- **FR-009**: Backup/restore MUST be demonstrated on Postgres
  (VR-10): `pg_dump` → restore to scratch DB → migration check →
  sign-in → seeded records visible, recorded with date/result,
  including the national-id secret pairing note.
- **FR-010**: README MUST be rewritten to current truth (VR-08):
  M1–M11 status, real setup (Postgres + seed), screenshots, known
  limits link, academic-prototype/synthetic-data note. The user
  manual MUST cover per-role workflows for all 7 roles with
  screenshots, with the admin guide (first admin, roles, backup)
  folded in.
- **FR-011**: A known-limits disclosure (VR-12) MUST be published in
  README and referenced from the report alignment: phone-search
  normalisation (spec-silent), setup lists page-1-only, SQLite
  dev-only/concurrency, sandbox-only online payments, no
  dispensing/pharmacy, CSV-only export (no PDF), single-hospital,
  synthetic data only, not a certified clinical system — each with
  a why/future-work one-liner. Findings from VR-05/06/07 rated
  Medium/Low MUST be added.
- **FR-012**: A final-report alignment checklist (VR-09) MUST map
  Master Plan/report chapters to specs/docs/modules, list
  contradictions, disposition Master Plan §§19–23 (supply,
  reconstruct, or defer in writing), and confirm report claims
  match tagged code and final test counts.
- **FR-013**: The demo MUST be local/lab only (VR-02). No hosted
  public demo, demo account, or patient-shaped dataset is exposed
  on the internet under this spec.
- **FR-014**: Release MUST tag both `M11-v1.0.0` and `v1.0.0` on
  the same merge commit (VR-11), only after post-merge main CI is
  green for that exact commit and the fork is synced, with release
  notes summarising verification evidence. A tag MUST NOT be placed
  on a red or unverified main.

### Key Entities

- **VerificationReport**: Not a stored entity. The recorded evidence
  set for M11: per gate item, the check, command/procedure, date,
  environment, and outcome; defect list with severity and
  disposition; performance numbers; screenshot references.
- **DemoDataset**: Synthetic seed content created by
  `seed_demo_data`: 7 role users, patients, and one complete
  journey across M3–M10 records, plus optional volume data for
  VR-06. Synthetic only; passwords never in repo.
- **KnownLimits**: The published disclosure list (VR-12), carried in
  README and referenced by the alignment checklist.
- **ReleaseTag**: `M11-v1.0.0` (module pattern) and `v1.0.0` (whole
  system) on one merge commit, with evidence-summary release notes.

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: Fresh-install drill passes from documented steps only
  on a clean environment; migrations apply from scratch; all 7 role
  logins land on non-empty role-appropriate data (gate items 4–5).
- **SC-002**: `seed_demo_data` is idempotent/refuses non-empty DB,
  proven by test or recorded drill; no demo password exists in the
  repo (grep/scan clean).
- **SC-003**: Security pass evidence recorded for every VR-05 check;
  zero open Critical/High security, privacy, or data-integrity
  defects at tag (gate items 2–3).
- **SC-004**: All P0 acceptance scenarios of Specs 001–010 still
  pass: full backend, frontend, and E2E suites green on the
  release commit in CI (gate items 1, 3), counts recorded.
- **SC-005**: Performance numbers for the four VR-06 operations on
  the 1–2k set are recorded against the 2-second target, pass/fail
  stated; accessibility/mobile pass complete with screenshots and
  zero open Critical blockers.
- **SC-006**: Backup/restore drill demonstrated and recorded,
  including secret-pairing note (gate item 6).
- **SC-007**: README, manual, known limits, and alignment checklist
  published and accurate against the release commit (gate item 7);
  `M11-v1.0.0` + `v1.0.0` tagged on that commit after main CI
  green + fork sync.

## Permissions

M11 grants no new access. Verification uses existing roles exactly
as Specs 001–010 define them; the demo dataset's 7 users exercise
the built permission matrix, they do not extend it. Seed and
backup/restore are operator actions run from the command line by
whoever deploys the demo — they are not web endpoints and MUST NOT
be exposed as such.

## Data fields

No new stored product data. New artefacts are: the synthetic demo
dataset (existing models only), verification evidence, screenshots,
and documentation. Demo user passwords are run-sheet material, never
committed. Performance dataset volume (1–2k) is synthetic and
disposable.

## Assumptions

- M1–M10 are complete and tagged; M11 verifies, it does not extend
  (VR-01). Baselines at spec time: backend 699, frontend 510,
  E2E 15, main `43db924`.
- Demo is local/lab (VR-02); college hosted-URL requirement, final
  report draft location, Master Plan §§19–23 disposition, and viva
  date are owner answers still owed — they gate VR-09 depth and any
  hosting addendum, not T01–T02.
- Postgres is the real store; SQLite is dev/E2E only and its
  concurrency limit is disclosed, not fixed (VR-12).
- All data in seed, performance, and screenshot work is synthetic;
  no real patient records anywhere in M11.
- Display timezone Asia/Karachi, timestamps UTC (ADR-001) — seed
  journey dates must render sensibly in PKT on demo day (plan to
  pin relative-to-today seeding so dashboards are non-empty
  whenever the demo runs).
- Existing workflow holds: sync fork, branch from current upstream
  main, cross-fork PR, merge only on all 4 CI green, verify
  post-merge main CI for the exact merge commit, sync fork, then
  tag.

## Decisions

### Approved decisions VR-01–VR-12 (owner, 2026-12-27, as proposed)

- **VR-01 — Scope**: Verification + release packaging only, no new
  features. Gaps fixed only if Critical/High (test-strategy §7);
  Medium/Low → known limits.
- **VR-02 — Demo hosting**: Local/lab demo only; hosted demo only
  if college/supervisor requires a URL (owner to confirm). No
  public demo accounts or patient-shaped data on the internet.
- **VR-03 — Seed data**: Build `seed_demo_data` — one user per
  role, synthetic patients, full journey registration → dashboard;
  idempotent/refuses non-empty DB; demo passwords in run sheet
  only, never in repo.
- **VR-04 — Playwright resilience**: CI retries 2
  (`process.env.CI ? 2 : 0`) + trace/HTML report artifact upload
  on failure.
- **VR-05 — Security pass**: `check --deploy`, secrets scan,
  pip/npm audit, login throttle/lockout re-verify, error-response
  check, prod hardening engagement confirmed. Fixes Critical/High
  only.
- **VR-06 — Performance**: Light check only — 1–2k synthetic set,
  dashboard/reports/search/invoice timed vs NFR-05 2s target,
  numbers recorded. No load-test suite.
- **VR-07 — Accessibility/mobile**: Manual walkthrough +
  phone-width screenshots (dashboard, reports, patient, invoice),
  Critical blockers fixed. No axe-in-CI.
- **VR-08 — Docs**: README rewrite + short per-role user manual;
  admin guide folded into manual. Screenshots shared with VR-07.
- **VR-09 — Report alignment**: Checklist mapping report/Master
  Plan to specs/modules, contradictions listed, §§19–23
  dispositioned, claims matched to tagged code + final counts.
  Needs owner's report draft location.
- **VR-10 — Backup/restore**: Postgres pg_dump → scratch restore →
  migrate check → sign-in → seeded records visible; date/result
  recorded; national-id secret pairing note included.
- **VR-11 — Tags**: Both `M11-v1.0.0` and `v1.0.0` on the same
  merge commit, after main CI green + fork synced; release notes =
  verification evidence summary.
- **VR-12 — Known limits**: Publish honest list in README + report:
  phone-search normalisation, setup lists page-1-only, SQLite
  dev-only/concurrency, sandbox-only payments, no
  dispensing/pharmacy, CSV-only export, single-hospital, synthetic
  data only, not a certified clinical system — each with
  why/future-work one-liner.

### Task sequence (approved with VR-01–VR-12)

- **M11-T01** — This spec (docs). No code.
- **M11-T02** — Plan/tasks: gate §7 mapped to checks, seed design,
  evidence format, drill procedures.
- **M11-T03** — `seed_demo_data` + fresh-install drill +
  backup/restore drill (VR-03, VR-10).
- **M11-T04** — Security + performance + accessibility/mobile
  passes and Critical/High fixes (VR-05, VR-06, VR-07).
- **M11-T05** — README/manual/known-limits/report alignment +
  Playwright retries/artifacts (VR-04, VR-08, VR-09, VR-12).
- **M11-T06** — Review against this spec + gate §7, converge docs,
  tag `M11-v1.0.0` + `v1.0.0` (VR-11).

### Inherited rules (not re-decided)

- **Release gate (test-strategy §7 / Master Plan §16.3)**: all 7
  items must hold before release/demo acceptance; severity
  definitions there govern VR-01 fix scope.
- **Privacy/security baselines (Specs 001/002/009)**: CNIC encrypted
  at rest, Receptionist/Admin only, never searchable; 7 roles
  exactly; money Billing/Admin only; exports CSV, download-only,
  name+MRN ceiling. M11 verifies these, never relaxes them for
  demo convenience.
- **No committed secrets / no real patient data** (Master Plan
  §15.2, test-strategy §6) — applies to seed, screenshots, and
  evidence alike.
- **Merge/tag discipline**: PR + all 4 CI green, post-merge main
  CI verified for the exact merge commit, fork synced before any
  tag.

## Open Questions

Owner answers owed (gate depth, not T01–T02):

- **OQ-011-1** (VR-02): Does GCT/supervisor require a hosted demo
  URL? If yes, hosting becomes a scoped addendum with its own
  decisions.
- **OQ-011-2** (VR-09): Where is the current final-report draft?
- **OQ-011-3** (VR-09): Master Plan §§19–23 — supply originals,
  reconstruct, or defer in writing?
- **OQ-011-4**: Viva/demo date, if known — sets must vs nice
  within T03–T05.

## Deferred (not decided here)

- **Hosted deployment engineering** (gunicorn, static serving,
  HTTPS, managed Postgres): deployment-guide OQ-1/OQ-2, only if
  OQ-011-1 answers yes.
- **PDF report export, chart library**: declined for M11 under
  VR-01 (Spec 009 DR-04/DR-09); future work.
- **Real payment gateway, dispensing/pharmacy, patient portal,
  notifications, multi-hospital**: future modules, disclosed in
  known limits (VR-12).
- **Coverage percentage target, secret-scanning tool choice**
  (test-strategy OQ-1/OQ-3): M11 runs a scan and records results;
  adopting a permanent CI tool/target is a post-release decision.
