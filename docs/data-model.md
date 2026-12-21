# MediCore Data Model

**Status**: Draft for approval (Master Plan deliverable D-05).
**Date**: 2026-11-22
**Sources**: Master Plan v1.0 §11; Constitution Principle IV; Spec 001
(patient data model, decisions D-01–D-13); ADR-001.

This is the complete data model for the MVP scope (P0 modules plus the P1
candidates, marked as such). Entities belonging to P1-candidate modules are
defined here so their relationships are fixed early, but they are **not**
committed scope until their feature specs are approved (Master Plan §4.4).
Patient fields match Spec 001 exactly.

## 1. Conventions

- **Primary keys**: UUID (`id`) for every entity — stable internal key, never
  the human-facing identifier. Human identifiers (MRN, invoice number) are
  separate unique fields.
- **Timestamps**: stored in UTC (`created_at`, `updated_at`); displayed in
  Asia/Karachi. `date_of_birth` and similar calendar dates are `Date`
  (no time component).
- **Money**: `Decimal` with fixed precision (see §3, Invoice/InvoiceLine/
  Payment). Never floating-point for money.
- **Enums**: explicit status/type enumerations, never free-form status
  strings (Master Plan §9.1).
- **No hard delete**: patient, clinical, and financial records are never
  hard-deleted. Retirement is by status change (with a recorded reason) or
  by an audited correction/void. Reference data (departments, services) in
  use by historical transactions cannot be deleted — deactivate instead.
- **Audit fields**: every business entity carries `created_by` (FK → User)
  and `created_at` / `updated_at` unless noted. Correction/status history
  lives in dedicated history rows, never by overwriting silently.
- **Validation**: enforced on the backend (Constitution IV). Frontend
  validation is usability only.
- **Synthetic data only** in development, tests, and demos (Constitution III).

## 2. ERD (text form)

```text
User 1───* StaffProfile *───1 Department
  |                |                    |
  |                |                    *───* Appointment (via provider/department)
  |                |                    *───* Encounter (via clinician)
  |                *─── AuditEvent (actor)
  |
  *───* Patient (created_by)
  *───* Appointment (created_by)      *───* Encounter (created_by / clinician)
  *───* Prescription (prescriber)     *───* LabRequest (requester)
  *───* LabResult (author)            *───* Invoice (created_by)
  *───* Payment (recorded_by)         *───* AuditEvent (actor)

Patient 1───* Appointment
Patient 1───* Encounter
Patient 1───* LabRequest
Patient 1───* Invoice
Patient 1───* DuplicateCandidate (as candidate)
Patient 1───* PatientCorrection
Patient 1───* AuditEvent (as target)

Appointment 1───0..1 Encounter        (an encounter may also be a walk-in: no appointment)
Encounter 1───1 EncounterNote
Encounter 1───* DiagnosisEntry
Encounter 1───* EncounterCorrection
Encounter 1───* Prescription  [P1]
Encounter 1───* LabRequest    [P1]
Encounter 1───* Invoice       [P1]

LabRequest 1───* LabResult    [P1]

Invoice 1───* InvoiceLine     [P1]
Invoice 1───* Payment         [P1]

Department 1───* StaffProfile
Department 1───* Appointment (department)
```

Cardinality notes (Master Plan §11.2): one patient has many appointments and
encounters; an appointment may lead to an encounter, but a walk-in encounter
may exist without one; one encounter may have many diagnoses, prescriptions,
and lab requests; one lab request may have one or more results; one invoice
has many lines and may receive many payments; a user may hold one or more
roles only if the approved access model permits it (see OQ-3).

## 3. Data dictionary

Field types are given as Django/PostgreSQL types. "Req." = required at
creation unless noted. Lengths are maxima; exact lengths are an
implementation detail unless stated.

### 3.1 User (`accounts`)

Staff login identity. Distinct from Patient (Master Plan §7.1).

| Field | Type | Req. | Notes |
|---|---|---|---|
| id | UUID PK | — | |
| username | varchar(150), unique, indexed | Yes | Login name; unique |
| email | varchar(254), unique | Yes | Used for account contact / optional password reset |
| password | varchar (hashed) | Yes | Django framework hashing; never plaintext, never exposed |
| first_name | varchar(150) | Yes | |
| last_name | varchar(150) | Yes | |
| is_active | boolean | — | Default true; disabling revokes access (WF-05) |
| is_staff / is_superuser | boolean | — | Django admin flags; superuser only for system administration, not routine work |
| roles | M2M → Role | Yes | At least one role; see §3.2 |
| last_login | datetime (UTC), nullable | — | |
| created_at / updated_at | datetime (UTC) | — | |

Constraints: `username` unique; `email` unique. No role is granted by
default; a user with no role can sign in but can do nothing protected.

### 3.2 Role and Permission (`accounts`)

Named roles mapped to explicit permissions (Master Plan §5.1).

| Field | Type | Req. | Notes |
|---|---|---|---|
| Role.id | UUID PK | — | |
| Role.name | varchar(100), unique | Yes | e.g. `Admin`, `Receptionist`, `Doctor`, `Nurse`, `Lab Technician`, `Pharmacist`, `Billing`, `Department Manager`, `Auditor` |
| Role.description | text, optional | No | |
| Role.permissions | M2M → Permission | Yes | Explicit permission codes, e.g. `patients.add_patient` |
| Role.is_active | boolean | — | Default true; deactivating a role removes its access |
| Permission.code | varchar(100), unique | Yes | e.g. `patients.view_patient`, `billing.add_payment` |
| Permission.description | text | Yes | |

Roles in v1 are the Master Plan §5 starting set. Whether a user may hold
more than one role is OQ-3. Permission checks use permission codes, not
role-name string checks scattered through the code.

### 3.3 StaffProfile (`organization`)

Work identity and organisational details for a staff member.

| Field | Type | Req. | Notes |
|---|---|---|---|
| id | UUID PK | — | |
| user | FK → User, unique (OneToOne) | Yes | The login identity; a staff profile belongs to one user |
| staff_code | varchar(50), unique, indexed | Yes | Human staff identifier (format: see OQ-5) |
| department | FK → Department, nullable | No | Null until assigned; required for clinical staff in practice (see OQ-4) |
| job_title | varchar(150) | Yes | e.g. "Medical Officer", "Lab Technologist" |
| blood_group | enum, nullable | No | Optional, A+ to O- (Spec 001 D-13: same optional field as patients) |
| phone | varchar(20), nullable | No | 9–15 digits, optional leading `+` |
| status | enum: Active / Inactive | — | Default Active; Inactive instead of delete |
| created_by | FK → User | Yes | |
| created_at / updated_at | datetime (UTC) | — | |

Constraints: `user` one-to-one; `staff_code` unique. A StaffProfile is not a
Patient and never links to patient records as a patient.

### 3.4 Department (`organization`)

Hospital organisational unit.

| Field | Type | Req. | Notes |
|---|---|---|---|
| id | UUID PK | — | |
| name | varchar(200), unique | Yes | e.g. "Outpatient", "Laboratory", "Radiology" |
| code | varchar(20), unique, indexed | Yes | Short code, e.g. `OPD`, `LAB` |
| description | text, optional | No | |
| is_active | boolean | — | Default true; a department in use by historical records cannot be deleted — deactivate instead |
| created_by | FK → User | Yes | |
| created_at / updated_at | datetime (UTC) | — | |

Constraints: `name` unique; `code` unique. Deleting a department that has
staff, appointments, or encounters is forbidden (Master Plan M02).

### 3.5 Patient (`patients`) — matches Spec 001 exactly

| Field | Type | Req. | Notes |
|---|---|---|---|
| id | UUID PK | — | Stable internal key; never exposed as the patient identifier |
| mrn | varchar(20), unique, indexed | System | Auto-generated server-side only; format `MC-YYYY-NNNNNN`; 6-digit sequence resets to `000001` each 1 January (Spec 001 D-01). Staff never type it. |
| full_name | varchar(255) | Yes | As given; preserve original spelling |
| date_of_birth | date | Yes | Validation: not in the future |
| sex | enum: Male / Female / Other | Yes | Required (Spec 001 D-11). Field name `sex` in the model; API exposes `sex` (see api-contract.md). No "Prefer not to say" option. |
| phone | varchar(20) | Yes | 9–15 digits, optional leading `+`; regex `^\+?[0-9]{9,15}$` |
| blood_group | enum: A+ / A- / B+ / B- / AB+ / AB- / O+ / O-, nullable | No | Optional (Spec 001 D-13) |
| address | text, nullable | No | Optional |
| emergency_contact_name | varchar(255), nullable | No | Optional |
| emergency_contact_phone | varchar(20), nullable | No | Optional; same phone format when given |
| national_id | text (encrypted at rest) | Yes | CNIC for adults, B-Form for children; exactly 13 digits (`xxxxx-xxxxxxx-x`, dashes optional on input, digits only stored). Encrypted at rest; full view only Receptionist/Admin; masked (last 4 digits) for all other roles; never in logs, list views, or URLs; never searchable (D-06/D-07/D-12). |
| national_id_hash | varchar(128), unique, indexed | System | Deterministic HMAC-SHA256 of the 13 digits with a server-side secret from the environment (never a per-record salt, never committed). Uniqueness and the CNIC duplicate check are enforced on this hash, since the encrypted value cannot be queried. Never exposed via the API. |
| status | enum: Active / Inactive / Merged / Archived | — | Default Active (D-05). No Deceased status in v1. Status changes recorded with a reason; never hard-deleted. |
| merged_into | FK → Patient (self), nullable | — | Set only by an Admin merge: points at the surviving record. Null otherwise. |
| status_reason | text, nullable | — | Reason for the latest status change |
| created_by | FK → User | Yes | Who registered the patient |
| created_at / updated_at | datetime (UTC) | — | Displayed in Asia/Karachi |

Constraints: `mrn` unique (DB); `national_id_hash` unique (DB — this is what
enforces CNIC/B-Form uniqueness); `date_of_birth <= today` (backend);
`phone` regex (backend); `national_id` 13 digits after stripping dashes
(backend); `sex` in {Male, Female, Other}; `blood_group` in the eight values
when given. Duplicate rule (D-03/D-12): exact full name + date of birth
blocks pending a recorded human decision; exact `national_id_hash` match
blocks the same way; exact phone match alone is a non-blocking warning. No
fuzzy matching in v1.

Indexes: `mrn` (unique); `national_id_hash` (unique); `(full_name,
date_of_birth)` (duplicate search); `phone` (search + secondary duplicate
signal); `status`; `created_at`. **No index on the encrypted `national_id`
itself** — it is encrypted at rest and not searchable by design.

### 3.6 DuplicateCandidate (`patients`)

A flagged possible match between a new registration and an existing patient.
Never an automatic merge.

| Field | Type | Req. | Notes |
|---|---|---|---|
| id | UUID PK | — | |
| candidate_patient | FK → Patient | Yes | The existing record it may duplicate |
| new_registration_data | JSON, nullable | — | Submitted fields that triggered the warning, stored for review, not as a patient. Must not contain the full national_id in plaintext — store the hash/masked form only (see OQ-6). |
| matched_on | varchar(100) | Yes | Which fields matched: `name_dob`, `national_id`, or `phone` (weak signal) |
| is_blocking | boolean | — | True for name+DOB and national_id matches; false for phone-only |
| decision | enum: Pending / Different person / Same person | — | Default Pending |
| decided_by | FK → User, nullable | — | Null until decided |
| decided_at | datetime (UTC), nullable | — | Null until decided |
| reason | text, nullable | — | Required when deciding (mandatory written reason) |
| created_by | FK → User | Yes | The registering Receptionist |
| created_at / updated_at | datetime (UTC) | — | |

Rules: "Different person" (with reason) allows registration to proceed;
"Same person" blocks creation and links to the existing patient. Merging two
records is a separate Admin-only action (losing record → status Merged).

### 3.7 PatientCorrection (`patients`)

One row per demographic change; append-only history.

| Field | Type | Req. | Notes |
|---|---|---|---|
| id | UUID PK | — | |
| patient | FK → Patient | Yes | |
| field | varchar(100) | Yes | Which demographic field changed, e.g. `phone` |
| old_value | text, nullable | — | Previous value (may be empty). For national_id, store masked form only — never the full value (see OQ-6). |
| new_value | text, nullable | — | New value (same masking rule for national_id) |
| author | FK → User | Yes | |
| created_at | datetime (UTC) | — | |

Rule: the current value lives on Patient; history lives here, never
overwritten.

### 3.8 Appointment (`appointments`) — P0, Spec 004 APPROVED 2026-11-29

| Field | Type | Req. | Notes |
|---|---|---|---|
| id | UUID PK | — | |
| patient | FK → Patient | Yes | Registered patient only (D-06); must be Active to book |
| provider | FK → StaffProfile (Doctor) | Yes | Named provider always required (D-13); no department-only appointments in v1 |
| department | FK → Department | Yes | Derived from the provider's department |
| visit_type | FK → VisitType | Yes | From the organization app; carries no duration in v1 (D-09) |
| scheduled_start | datetime (UTC) | Yes | Displayed in Asia/Karachi; fixed 30-minute slots :00/:30 (D-14); not in the past |
| scheduled_end | datetime (UTC) | — | Stored: start + duration; used by the overlap check |
| duration_minutes | int | — | Default 30, editable per appointment (D-09); a positive multiple of 30 |
| status | enum: Scheduled / Arrived / Completed / Cancelled / No-show | — | Default Scheduled. "Arrived" is the check-in state (D-02); no "Checked-in" or "In-progress" state in v1 |
| status_reason | text, nullable | — | Reason for cancellation / no-show (mandatory then) |
| notes | text, optional | No | Front-desk notes only — no clinical content |
| arrived_at | datetime (UTC), nullable | — | Check-in timestamp (FR-008) |
| created_by | FK → User | Yes | |
| created_at / updated_at | datetime (UTC) | — | |

Constraints: required fields + conflict rules (Spec 004 D-03: no
overlapping appointment for the same provider, and none for the same
patient; only Scheduled / Arrived block a slot; back-to-back
appointments do not overlap) + transition table (D-01). No hard
delete; cancellation is the end state (D-04).

Indexes: `(provider, scheduled_start)`; `(department, scheduled_start)`;
`(patient, scheduled_start)`; `status`.

### 3.9 Encounter (`encounters`) — P0, Spec 005 APPROVED 2026-12-03 (implemented M5-T03)

| Field | Type | Req. | Notes |
|---|---|---|---|
| id | UUID PK | — | |
| patient | FK → Patient | Yes | |
| appointment | FK → Appointment, nullable | — | Null for an approved walk-in encounter (E-09). One encounter per appointment. |
| clinician | FK → User (Doctor) | Yes | Responsible clinician — the authoring Doctor (E-07) |
| encounter_datetime | datetime (UTC) | Yes | When the visit happened; displayed in Asia/Karachi. Defaults to now; never in the future (FR-021). |
| reason_for_visit | text | Yes | Required to save a draft (FR-021, E-04) |
| status | enum: Draft / Finalized | — | Default Draft. Finalized is terminal; changes only via traceable correction (E-11). |
| created_by | FK → User | Yes | The clinician who started the encounter |
| created_at / updated_at | datetime (UTC) | — | |
| finalised_by | FK → User, nullable | — | Doctor who finalised the encounter |
| finalised_at | datetime (UTC), nullable | — | Finalisation timestamp (FR-012) |

Rules: authorship and timestamps preserved; one open (Draft) encounter per
patient at a time (E-05, partial unique index + service check); finalising
does NOT change the linked appointment's status (E-15). Clinical content
stays out of general-purpose logs and unnecessary reports (Master Plan
M05) — audit metadata carries ids and status only, never notes, diagnosis,
or reason-for-visit text (E-06). No encounter delete (E-08).

Indexes: `(patient, encounter_datetime)`; `(clinician, encounter_datetime)`; `status`.

### 3.9a EncounterNote (`encounters`) — P0, Spec 005 APPROVED 2026-12-03

| Field | Type | Req. | Notes |
|---|---|---|---|
| id | UUID PK | — | |
| encounter | OneToOne → Encounter | Yes | One note row per encounter (E-10: a single "Clinical notes" text area) |
| content | text | Yes | Clinical notes; never copied into logs or audit metadata |
| author | FK → User | Yes | |
| created_at / updated_at | datetime (UTC) | — | |

A draft's notes are editable by the author; a finalised encounter's notes
change only via EncounterCorrection.

### 3.10 DiagnosisEntry (`encounters`) — P0, Spec 005 APPROVED 2026-12-03

| Field | Type | Req. | Notes |
|---|---|---|---|
| id | UUID PK | — | |
| encounter | FK → Encounter | Yes | |
| diagnosis_text | text | Yes | Clinician's assessment, free text in v1 — no coding system (E-03) |
| author | FK → User | Yes | |
| created_at | datetime (UTC) | — | |

One encounter may have many diagnoses. A diagnosis records an assessment;
it does not imply a prescription (Master Plan §7.1). At least one entry is
required at finalisation (E-04). Entries are separate rows with their own
author and timestamp; they are never merged into one text block.

### 3.10a EncounterCorrection (`encounters`) — P0, Spec 005 APPROVED 2026-12-03

| Field | Type | Req. | Notes |
|---|---|---|---|
| id | UUID PK | — | |
| encounter | FK → Encounter | Yes | |
| field | enum: reason_for_visit / notes / diagnosis | Yes | Which field was corrected |
| diagnosis_entry | FK → DiagnosisEntry, nullable | — | The corrected entry, for field=diagnosis |
| old_value | text | Yes | Preserved — the original stays visible in the history |
| new_value | text | Yes | The corrected value, also applied to the record |
| author | FK → User | Yes | Only the authoring Doctor corrects (E-13) |
| reason | text | Yes | Required |
| created_at | datetime (UTC) | — | |

Append-only (FR-012d): corrections are never overwritten, and a finalised
encounter changes only through these rows. History is shown in
chronological order.

### 3.11 Prescription (`prescriptions`) — M7 (Spec 006, approved 2026-12-11; P-13 added 2026-12-12; backend implemented in M7-T03, 2026-12-13)

| Field | Type | Req. | Notes |
|---|---|---|---|
| id | UUID PK | — | |
| encounter | FK → Encounter | Yes | Must be Finalized at creation (P-02) and authored by the prescriber (P-13); no standalone prescriptions |
| patient | FK → Patient | Yes | Derived server-side from the encounter at creation; must always agree with the encounter's patient; re-pointed on patient merge (below) |
| prescriber | FK → User (Doctor) | Yes | The authoring Doctor and encounter clinician (P-13); only the prescriber edits/finalises/cancels (P-04, P-07) and sees the record (P-12) |
| medication_name | varchar(255) | Yes | Free text in v1; no medication catalog (P-06). One record is exactly one medication (P-11) |
| strength | varchar(100) | Yes | e.g. "500 mg" (required, P-01) |
| dosage | varchar(100) | Yes | e.g. "1 tablet" (required, P-01); prescriber-entered free text, never calculated (P-06, FR-013d) |
| route | varchar(50) | Yes | e.g. Oral, IV — free text in v1, no coded value list (P-06; required, P-01) |
| frequency | varchar(100) | Yes | e.g. "twice daily" (required, P-01) |
| duration | varchar(100) | Yes | e.g. "7 days" (required, P-01) |
| instructions | text, optional | No | |
| status | enum: Draft / Finalized / Cancelled | — | Default Draft; DB check constraint on the three values; Cancelled is terminal |
| created_by | FK → User | Yes | |
| created_at / updated_at | datetime (UTC) | — | |
| finalised_by | FK → User, nullable | No | The prescriber |
| finalised_at | datetime, nullable | No | |
| cancelled_by | FK → User, nullable | No | The prescriber only (P-07) |
| cancelled_at | datetime, nullable | No | |
| cancellation_reason | text | No | Required when cancelling |

Rules: no treatment recommendations, automated dosing decisions, or
safety checking (interaction / allergy / duplicate) (Master Plan M06,
P-08). No print step in v1 (P-10). No pharmacy dispensing/stock logic
and no Pharmacist access in v1 — dispensing is M12, out of scope (P-09).
A finalised prescription is never edited in place: cancel with a reason
and reissue (P-03). Never hard-deleted. There is no uniqueness
constraint on patient, encounter, prescriber, medication, or status:
the same medication may be prescribed twice for one encounter as
separate records (P-08, P-11).

Patient merge: `repoint_prescriptions_for_merge` (prescriptions
service, called from `patients.services.merge_patients` inside the
merge transaction, lab precedent) updates every Draft, Finalized, and
Cancelled prescription from the losing patient to the surviving
patient, leaves the encounter FK and all clinical/history fields
unchanged, and writes one `prescription.repointed` audit event per
prescription (metadata: kept/archived MRN only). Re-pointing never
refuses the merge, because prescriptions have no per-patient
uniqueness rule.

### 3.12 LabRequest (`laboratory`) — M6 (Spec 007, approved 2026-12-07)

| Field | Type | Req. | Notes |
|---|---|---|---|
| id | UUID PK | — | |
| patient | FK → Patient | Yes | Denormalised link for the lab queue; must always agree with the encounter's patient |
| encounter | FK → Encounter | Yes | Must be Finalized at creation (L-02); no standalone requests in v1 |
| requester | FK → User (Doctor) | Yes | The requesting Doctor (L-03) |
| test_name | varchar(255) | Yes | Free text in v1; no admin-managed test catalog (L-08) |
| specimen_type | varchar(255), nullable | No | Optional at creation; required at the Collected step (FR-014a) |
| collected_at | datetime, nullable | No | Defaults to now at collection; cannot be in the future |
| collected_by | FK → User, nullable | No | The signed-in Lab user at collection (server-side, never client-supplied) |
| status | enum: Requested / Collected / Received / In-progress / Completed / Cancelled | — | Default Requested; DB check constraint on the six values |
| created_by | FK → User | Yes | |
| created_at / updated_at | datetime (UTC) | — | |
| cancelled_by | FK → User, nullable | No | |
| cancelled_at | datetime, nullable | No | |
| cancellation_reason | text | No | Required when cancelling (L-05) |

Rules: state machine Requested → Collected → Received → In-progress → Completed, with Cancelled from any pre-Completed state (L-04); Completed is terminal and is reached only by entering a result; no hard delete (FR-022). On patient merge, requests re-point to the surviving record (Spec 007 edge case; `lab.request_repointed` audit per request); on archive they remain readable as history. No `priority` field and no `specimen_details` free-text field in v1 — neither is in the approved spec.

### 3.13 LabResult (`laboratory`) — M6 (Spec 007, approved 2026-12-07)

| Field | Type | Req. | Notes |
|---|---|---|---|
| id | UUID PK | — | |
| request | FK → LabRequest | Yes | One request may have one or more results (L-01 — a panel) |
| value | text | Yes | Value as recorded (L-07) |
| unit | text | Yes | e.g. "mg/dL" (L-07) |
| reference_range | text | Yes | Entered per result by Lab staff (L-09) |
| author | FK → User | Yes | Who entered the result |
| entered_at | datetime (UTC) | — | auto_now_add |
| approval_status | enum: Pending / Approved / Not required | — | Default "Not required"; no approval step in v1 (L-10), so every result is "Not required" |
| approved_by | FK → User, nullable | — | Unused in v1 |
| approved_at | datetime, nullable | — | Unused in v1 |
| created_at / updated_at | datetime (UTC) | — | |

Rules: entering a result completes the request (L-10); a further result on a Completed request adds a panel row and the request stays Completed. No out-of-range flagging in v1 — the requesting Doctor interprets the value (L-11). No turnaround-time / overdue rule in v1 (L-13). Corrections to a completed result are traceable, not silent overwrites (see §3.13a).

### 3.13a LabResultCorrection (`laboratory`) — M6 (Spec 007, approved 2026-12-07)

| Field | Type | Req. | Notes |
|---|---|---|---|
| id | UUID PK | — | |
| result | FK → LabResult | Yes | |
| field | enum: value / unit / reference_range | Yes | Only the three required result fields are correctable (FR-015a) |
| old_value | text | Yes | The value before the correction — the original stays visible in history |
| new_value | text | Yes | The corrected value |
| author | FK → User | Yes | Any Lab staff member may correct (L-12) |
| reason | text | Yes | Required |
| created_at | datetime (UTC) | — | |

Rules: append-only. A wrong test name is not correctable — a wrong test is handled by cancelling the request and creating a new one (L-08).

### 3.14 Invoice (`billing`) — M8 (implemented M8-T03, Spec 008 B-01–B-12)

| Field | Type | Req. | Notes |
|---|---|---|---|
| id | UUID PK | — | |
| invoice_number | varchar(20), unique, indexed | System | `INV-YYYY-NNNNNN`, yearly-reset BillingSequence (B-01); never reused |
| patient | FK → Patient | Yes | Billing sees id/MRN/name only (FR-012); re-pointed on merge |
| appointment | FK → Appointment, nullable | — | At least one of appointment/encounter required (B-09, DB check) |
| encounter | FK → Encounter, nullable | — | At least one of appointment/encounter required (B-09, DB check) |
| subtotal | decimal(12,2) | System | Exact sum of line totals; Decimal only |
| discount_type / discount_value | enum fixed/percentage + decimal(12,2), nullable | — | Invoice-level discount as entered (B-05) |
| discount_total | decimal(12,2) | System | Computed; Billing ≤10% of subtotal, above Admin-only (B-05) |
| discount_reason / discount_authorised_by | text + FK → User, nullable | — | Required when a discount is applied (B-05); reason never in audit metadata |
| tax_total | decimal(12,2) | System | Always 0 in v1 (B-06) |
| total | decimal(12,2) | System | subtotal − discount_total |
| balance | decimal(12,2) | System | total − payments, maintained in the payment transaction; `0 <= balance <= total` (DB check) |
| amount_paid | decimal(12,2), derived | System | Sum of payments; serialised, never stored |
| status | enum: Unpaid / Partially paid / Paid / Voided / Refunded | — | Zero total starts Paid (B-11); transitions enforced in services |
| voided_by / voided_at / void_reason | FK → User + datetime + text, nullable | — | Void from Unpaid only, reason required |
| created_by | FK → User | Yes | |
| created_at / updated_at | datetime (UTC) | — | |

Currency is fixed PKR (B-03), serialised as a constant; no currency
field is stored. Constraints: `total >= 0`, `balance >= 0`,
`balance <= total`, appointment-or-encounter link. Void/refund is
audited — never a delete (FR-010).

### 3.15 InvoiceLineItem (`billing`) — M8 (implemented M8-T03)

| Field | Type | Req. | Notes |
|---|---|---|---|
| id | UUID PK | — | |
| invoice | FK → Invoice | Yes | |
| service | FK → Service (organization catalogue) | Yes | Approved catalog item only; no free-text charges (FR-001) |
| description | varchar(255) | Yes | Copied from the catalog name at creation |
| quantity | positive integer | Yes | DB check `quantity > 0` |
| unit_price | decimal(12,2) | Yes | Snapshot of `Service.price` at creation (B-12/FR-002) |
| line_total | decimal(12,2) | System | quantity × unit_price; computed server-side |

Line items are immutable after creation (FR-009).

### 3.16 Payment (`billing`) — M8 (implemented M8-T03)

| Field | Type | Req. | Notes |
|---|---|---|---|
| id | UUID PK | — | |
| invoice | FK → Invoice | Yes | |
| amount | decimal(12,2) | Yes | Positive (DB check); must not overpay the invoice (FR-007) |
| method | enum: Cash / Card / Bank Transfer / Easypaisa / JazzCash | Yes | Manual counter recording (B-04); online gateways are M9 |
| reference | varchar(100) | Non-cash | Transaction reference, required for non-cash (B-04); never in audit metadata |
| date | date | Yes | Not future; at most 7 days past with backdate_reason (B-10, Asia/Karachi) |
| backdate_reason | text, nullable | Backdated | Required when date is before today (B-10) |
| receipt_reference | varchar(20), unique, indexed | System | `RCPT-YYYY-NNNNNN`, yearly-reset BillingSequence (B-02) |
| recorded_by | FK → User | Yes | Billing/Admin |
| recorded_at | datetime (UTC) | — | |

Invoice and payment are separate records (Master Plan §7.1). There
is no payment status and no payment-void endpoint — corrections are
invoice void (Unpaid) and Admin refund (Paid) only. Offline payment
recording only — online collection is Spec 010 (M9) below.

### 3.16a Refund (`billing`) — M8 (implemented M8-T03)

| Field | Type | Req. | Notes |
|---|---|---|---|
| id | UUID PK | — | |
| invoice | OneToOne → Invoice | Yes | Must be Paid; one refund per invoice |
| amount | decimal(12,2) | System | Full paid amount only; partial refunds refused (B-07) |
| method | enum (B-04 values) | Yes | |
| date | date | Yes | Never in the future |
| reference | varchar(100), unique | Yes | Never in audit metadata |
| reason | text | Yes | Never in audit metadata |
| processed_by | FK → User | Yes | Admin only (B-07) |
| processed_at | datetime (UTC) | — | |

### 3.16b BillingSequence (`billing`) — M8 (implemented M8-T03)

Yearly counter for invoice numbers and receipt references:
`kind` (invoice/receipt) + `year` (Asia/Karachi) unique together,
`last_value` allocated inside the creation/payment transaction
with `select_for_update` plus unique-constraint retry on SQLite.
Numbers are never reused, including for voided invoices.

### 3.16c OnlinePayment (`payments`) — M9 (Spec 010)

| Field | Type | Req. | Notes |
|---|---|---|---|
| id | UUID PK | — | |
| gateway_reference | varchar(100), unique, indexed | System | System-generated server-side; never client-supplied |
| invoice | FK → Invoice | Yes | Must be Unpaid / Partially paid at initiation |
| amount | decimal(12,2) | Yes | Positive; must not exceed the outstanding balance at initiation |
| currency | — (not stored) | — | PKR constant serialised for display (OP-08, same as B-03) |
| gateway | enum: Easypaisa / JazzCash / Bank Transfer / Card | Yes | Picked at initiation (OP-07); maps 1:1 to Payment method |
| payment | OneToOne → Payment, nullable | — | Set on reconciliation; receipt from RCPT series (OP-06) |
| payment_link | varchar, nullable | System | Link/reference for the patient; fake adapter link is clearly sandbox |
| expires_at | datetime (UTC) | System | initiated_at + 24h (OP-04); lazy expiry |
| failure_reason | text, nullable | — | When Failed; never card data, never in audit metadata |
| dispute_reported_at | datetime (UTC), nullable | — | OP-09 dispute flag; status/invoice unchanged |
| status | enum: Initiated / Paid / Failed / Refunded / Expired | — | Default Initiated; transitions enforced |
| gateway_event_id | varchar(100), unique, nullable | — | Idempotency key for callbacks; a duplicate event is ignored |
| failure_reason | text, nullable | — | Recorded when Failed; never card data |
| initiated_by | FK → User | Yes | Billing / Admin |
| initiated_at | datetime (UTC) | — | |
| paid_at | datetime (UTC), nullable | — | Set from the gateway's paid timestamp when Paid |
| created_at | datetime (UTC) | — | |

A verified success callback creates a Spec 008 Payment record (method =
chosen gateway, `recorded_by` null = system/gateway) and updates the
invoice balance/state in one transaction. Partial unique constraint: at
most one Initiated OnlinePayment per invoice (OP-04). No card data is
ever stored. v1 defaults to the fake gateway adapter (OP-10); no real
money moves in development or demonstration. Converged in M9-T02; implemented in M9-T03 (`backend/payments/`, migration `payments/0001_initial`; `Payment.recorded_by` already nullable since billing 0001, documented null = system/gateway in billing 0002).

### 3.17 AuditEvent (`audit`) — shared

| Field | Type | Req. | Notes |
|---|---|---|---|
| id | UUID PK | — | |
| actor | FK → User, nullable | — | Null only for unauthenticated attempts (e.g. failed sign-in) |
| action | varchar(100), indexed | Yes | e.g. `patient.create`, `patient.correct`, `patient.status_change`, `duplicate.review`, `auth.login_failed`, `invoice.void`, `payment.record` |
| target_type | varchar(100) | Yes | e.g. `Patient`, `Invoice` |
| target_id | UUID, nullable | — | The target record's id |
| timestamp | datetime (UTC), indexed | — | |
| outcome | enum: Success / Failure | — | |
| metadata | JSON, nullable | — | Limited, non-sensitive context only. Never passwords, tokens, full clinical content, or full national_id. |

Rule: append-only. No update/delete API for audit events. Audit records refer
to actors and targets without copying sensitive content into the log.

### 3.18 Service — chargeable service catalogue (`organization`, P1 support)

Reference data for billing line items (Master Plan M02 "service catalog
basics"). Defined here because InvoiceLine references it; its management UI
and exact fields are decided by the organization/billing specs.

| Field | Type | Req. | Notes |
|---|---|---|---|
| id | UUID PK | — | |
| name | varchar(255) | Yes | e.g. "General consultation" |
| code | varchar(50), unique | Yes | |
| category | varchar(100), nullable | No | Service category from the approved reference list |
| price | decimal(12,2) | — | Admin-set PKR price (Spec 008 B-12, added M8-T03; default 0.00). Admin-only write; Billing reads and snapshots it on invoices (FR-016) |
| is_active | boolean | — | Default true; a service used by historical invoices cannot be deleted |
| created_by | FK → User | Yes | |
| created_at / updated_at | datetime (UTC) | — | |

## 4. Status state machines (summary)

| Entity | States | Allowed transitions (enforced in services) |
|---|---|---|
| Patient | Active / Inactive / Merged / Archived | Active → Inactive / Archived (reason recorded); any → Merged only by Admin merge; Merged is terminal. No transition deletes the record. |
| Appointment | Scheduled / Arrived / Completed / Cancelled / No-show | Scheduled → Arrived / Cancelled / No-show; Arrived → Completed / Cancelled. Completed / Cancelled / No-show are terminal (Spec 004 D-01). No "Checked-in" or "In-progress" state in v1 (D-02). |
| Encounter | Draft / Finalized | Draft → Finalized. Finalized is terminal; changes only via EncounterCorrection (Spec 005 E-11). |
| Prescription [P1] | Draft / Finalized / Cancelled | Draft → Finalized / Cancelled. Finalized → Cancelled (audited, reason required). Cancelled is terminal (Spec 006 P-03). |
| LabRequest [P1] | Requested / Collected / Received / In-progress / Completed / Cancelled | Forward through the chain; Cancelled from any pre-Completed state. |
| LabResult [P1] | No states — a result is entered once and is complete on entry (L-10) | Entering a result completes its request; changes only via LabResultCorrection (Spec 007 L-12). No Draft / Finalised / Approved lifecycle in v1. |
| Invoice [P1] | Unpaid / Partially paid / Paid / Voided / Refunded | Unpaid → Partially paid → Paid as payments arrive; → Voided / Refunded only via the approved audited process. |
| Payment [P1] | No states — a payment is recorded once and retained | No payment voiding in Spec 008; corrections are invoice void/refund only. |

## 5. Indexes (summary)

- User: `username` (unique), `email` (unique).
- Patient: `mrn` (unique), `national_id_hash` (unique), `(full_name,
  date_of_birth)`, `phone`, `status`, `created_at`. No index on encrypted
  `national_id`.
- Appointment: `(provider, scheduled_start)`, `(department,
  scheduled_start)`, `(patient, scheduled_start)`, `status`.
- Encounter: `(patient, encounter_datetime)`, `(clinician, encounter_datetime)`,
  `status`.
- LabRequest: `(patient, created_at)`, `(encounter, created_at)`,
  `(requester, created_at)`, `(status, created_at)`; LabResult:
  `(request, entered_at, created_at)`; LabResultCorrection:
  `(result, created_at)`.
- Invoice: `invoice_number` (unique), `(patient, created_at)`, `status`;
  Payment: `(invoice, paid_at)`.
- AuditEvent: `(target_type, target_id)`, `action`, `timestamp`,
  `(actor, timestamp)`.
- Add further indexes only after observing real query patterns (Master Plan
  §11.1).

## 6. Migrations and evolution

- Migrations are version-controlled and reproducible (Constitution IV); they
  must apply cleanly from a fresh setup (Master Plan §16.3).
- Schema changes go through a new migration — never by editing an applied
  migration or by hand-editing the database.
- New entities/fields for P1 modules are added by their own feature specs;
  this document fixes the intended shape so those specs do not have to
  re-decide relationships.
- The parked scaffold code (if any) does not define this model; the model
  here is authoritative until a spec amends it.

## Open Questions

- **OQ-1 — Appointment provider optional?** RESOLVED (Spec 004 D-13,
  approved 2026-11-29): a named provider is always required; no
  department-only appointments in v1.
- **OQ-2 — Finalised-encounter corrections.** What is the correction path
  for a finalised encounter (amendment record? new version? Admin-only
  reopen)? Not decided; the encounters spec must define it. The model
  assumes corrections are traceable and never silent overwrites.
- **OQ-3 — Multiple roles per user.** Master Plan §11.2 allows a user one
  or more roles "only if the approved access model permits it". Not decided
  whether v1 permits multiple roles per user or exactly one.
- **OQ-4 — Department required for staff?** Whether `StaffProfile.
  department` is required (and for which job titles) is not decided.
- **OQ-5 — Staff code format.** No format is decided for `staff_code`
  (unlike MRN, which is fully specified). The organization spec must define
  it.
- **OQ-6 — National ID in history payloads. RESOLVED 2026-12-01
  (M3-T06 review):** `DuplicateCandidate.new_registration_data` stores
  the masked form (`national_id_masked`, last 4 digits) plus the
  deterministic hash (`national_id_hash`) — never the 13 digits in
  plaintext. `PatientCorrection.old_value/new_value` store the masked
  form only for national_id changes. Verified by
  `test_duplicate_candidate_snapshot_stores_no_plaintext_national_id`
  and the correction tests in `backend/patients/tests/`.
- **OQ-7 — Lab test catalogue.** RESOLVED (Spec 007 L-08, approved
  2026-12-07): the test name is free text in v1; there is no
  admin-managed test catalog yet. The model uses `test_name` text.
- **OQ-8 — Visit-type / service-category value lists.** The approved
  reference lists for `visit_type`, service categories, and payment methods
  are not decided; the organization spec (with appointments/billing input)
  must define them.
- **OQ-9 — Invoice number format.** No format is decided (unlike MRN).
  The billing spec must define it (e.g. yearly sequence like MRN, or a
  plain sequence).
- **OQ-10 — Currency.** The currency for invoices is not decided in any
  source. The working assumption is a single fixed currency for v1
  (hospital is in Pakistan); the billing spec must confirm it and the value.
- **OQ-11 — Patient age / DOB edge cases.** No rule is decided for
  implausibly old dates of birth (e.g. > 120 years) or for recording a
  guardian for child patients beyond the emergency-contact field. The
  patients spec amendment (if needed) must decide.
