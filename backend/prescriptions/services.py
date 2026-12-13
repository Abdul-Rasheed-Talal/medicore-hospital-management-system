"""Prescription create, edit, finalise, and cancel services
(Spec 006, M7).

Business rules live here, not in views/serializers:

- Create (US1, FR-013, P-02, P-13): Doctor only (enforced by the
  permission class); the encounter must be the signed-in Doctor's
  own (403 otherwise, no identity/detail leak) and Finalized (400
  otherwise). Patient and prescriber are server-derived. No
  standalone prescriptions.
- Edit draft (US2-2): prescriber only (object permission); only a
  Draft may be edited — Finalized/Cancelled edits are refused
  (P-03: cancel with a reason and reissue).
- Finalise (US2-1, FR-013b): prescriber only; Draft → Finalized.
  Already Finalized or Cancelled is refused.
- Cancel (US2-4, P-07): prescriber only — no other Doctor, no
  Admin; Draft or Finalized → Cancelled with a non-blank reason.
  Cancelled is terminal.
- Audit (FR-020): prescription.create / prescription.finalize /
  prescription.cancel / prescription.repointed — actor, action,
  target, timestamp, outcome only. Metadata carries ids, patient
  MRN, and status/MRN context, never medication fields,
  instructions, or the cancellation reason.

Judgement calls (for the M7-T06 review):
1. Patient, prescriber, status, actor fields, and timestamps are
   server-side only. The write serializers do not expose them, so
   client-supplied values are ignored rather than refused
   (laboratory judgement call #12 precedent: a client-supplied
   status on create is ignored; every prescription starts Draft).
2. Creation ownership (P-13) is checked BEFORE encounter status
   and patient status, so another Doctor's encounter always
   returns the same generic 403 whether it is Draft or Finalized —
   the error code cannot be used to probe another Doctor's
   encounter state (Spec 005 E-12; laboratory L-14 checks status
   first, this module is deliberately stricter).
3. Only Active patients can be given a new prescription
   (appointments / encounters / laboratory precedent — laboratory
   judgement call #4). A prescription on a Merged or Archived
   patient is refused at creation; existing prescriptions stay
   readable as history after merge/archive (spec edge case). The
   spec is silent on creation for non-Active patients; this keeps
   new clinical records consistent across modules.
4. Editing a Draft writes no audit event. FR-020 names creation,
   finalisation, and cancellation; a draft is not yet the
   instruction of record (US2-2: no correction record is needed),
   so draft edits are not audited. If the review wants an
   edit trail, it is a new event type, not a silent addition.
5. PATCH is partial and silent about non-medication fields:
   encounter/patient/prescriber/status supplied in the body are
   ignored (they are not serializer fields), per the plan's
   "cannot be changed through PATCH". Instructions may be cleared
   to empty or null; the six structured fields may not be blanked
   (P-01).
6. Audit metadata is minimal — patient MRN, encounter id, and
   from/to status only. No medication name, strength, dosage,
   route, frequency, duration, instructions, or cancellation
   reason in metadata (laboratory judgement call #6 precedent:
   never clinical content). The target id resolves the record.
7. Merge re-pointing is always safe — there is no per-patient
   uniqueness rule for prescriptions (no one-open-draft analogue;
   duplicate medication records are expressly allowed, P-11), so
   re-pointing never refuses the merge, unlike encounters. All
   statuses move to the survivor with one prescription.repointed
   audit event each (plan.md merge contract).
8. List ordering defaults to newest first (-created_at, -id
   tie-breaker) for prescription history (plan.md), the opposite
   of the laboratory FIFO queue. ?ordering= may use created_at or
   status only.
9. A malformed (non-UUID) patient/encounter list filter is a 400
   with a field error, not a 500 and not a silently empty list
   (FR-023). An unrecognised status filter value is ignored,
   following the laboratory list precedent.
"""

from django.db import transaction
from django.utils import timezone
from rest_framework.exceptions import (
    PermissionDenied,
    ValidationError as DRFValidationError,
)

from audit.services import record_event
from encounters.models import Encounter
from patients.models import Patient

from .models import Prescription
from .serializers import STRUCTURED_FIELDS


def _clean_fields(data):
    """Strip the structured fields and instructions; refuse any
    required field that is blank after stripping (P-01). Only keys
    present in ``data`` are returned (PATCH partial semantics)."""
    cleaned = {}
    for field in STRUCTURED_FIELDS:
        if field not in data:
            continue
        value = (data.get(field) or "").strip()
        if not value:
            raise DRFValidationError(
                {field: f"{field.replace('_', ' ').capitalize()} is required."}
            )
        cleaned[field] = value
    if "instructions" in data:
        cleaned["instructions"] = (data.get("instructions") or "").strip()
    return cleaned


def create_prescription(*, user, data):
    """Create a Draft prescription (US1, FR-013, P-02, P-13).
    ``data`` is the serializer-validated payload. Returns the Draft
    prescription."""
    encounter = data["encounter"]
    # P-13 (owner decision 2026-12-12): only the encounter's own
    # Doctor may create a prescription on it (Spec 005 E-12 — a
    # Doctor sees only their own encounters). Checked first
    # (judgement call #2) and refused with 403; the message names
    # no other Doctor and no encounter details (FR-023).
    if encounter.clinician_id != user.pk:
        raise PermissionDenied(
            "A prescription may only be created on an encounter "
            "you authored."
        )
    if encounter.status != Encounter.Status.FINALIZED:
        raise DRFValidationError(
            {
                "encounter": "A prescription may only be created on a "
                "finalised encounter."
            }
        )
    patient = encounter.patient
    if patient.status != Patient.Status.ACTIVE:
        raise DRFValidationError(
            {"encounter": "Only Active patients can be given a prescription."}
        )
    fields = _clean_fields(data)
    with transaction.atomic():
        prescription = Prescription(
            encounter=encounter,
            patient=patient,
            prescriber=user,
            created_by=user,
            **fields,
        )
        prescription.save()
        record_event(
            actor=user,
            action="prescription.create",
            target=prescription,
            metadata={
                "patient_mrn": patient.mrn,
                "encounter_id": str(encounter.pk),
                "status": Prescription.Status.DRAFT,
            },
        )
        return prescription


def update_draft(*, user, prescription, data):
    """Edit the prescriber's own Draft (US2-2). Finalized and
    Cancelled records cannot be edited in place (P-03)."""
    if prescription.status != Prescription.Status.DRAFT:
        raise DRFValidationError(
            f"A {prescription.status} prescription cannot be edited. "
            "Cancel it with a reason and create a new one."
        )
    fields = _clean_fields(data)
    with transaction.atomic():
        for field, value in fields.items():
            setattr(prescription, field, value)
        prescription.save()
        return prescription


def finalize_prescription(*, user, prescription):
    """Finalise the prescriber's own Draft (US2-1, FR-013b)."""
    if prescription.status != Prescription.Status.DRAFT:
        raise DRFValidationError(
            f"A {prescription.status} prescription cannot be finalised."
        )
    with transaction.atomic():
        prescription.status = Prescription.Status.FINALIZED
        prescription.finalised_by = user
        prescription.finalised_at = timezone.now()
        prescription.save()
        record_event(
            actor=user,
            action="prescription.finalize",
            target=prescription,
            metadata={
                "patient_mrn": prescription.patient.mrn,
                "from": Prescription.Status.DRAFT,
                "to": Prescription.Status.FINALIZED,
            },
        )
        return prescription


def cancel_prescription(*, user, prescription, reason):
    """Cancel the prescriber's own Draft or Finalized prescription
    (US2-4, P-07), with a mandatory reason. Cancelled is terminal;
    the record is never deleted (FR-022)."""
    if not (reason or "").strip():
        raise DRFValidationError(
            {"reason": "A reason is required to cancel a prescription."}
        )
    if prescription.status == Prescription.Status.CANCELLED:
        raise DRFValidationError(
            "A Cancelled prescription cannot be cancelled."
        )
    from_status = prescription.status
    with transaction.atomic():
        prescription.status = Prescription.Status.CANCELLED
        prescription.cancelled_by = user
        prescription.cancelled_at = timezone.now()
        prescription.cancellation_reason = reason.strip()
        prescription.save()
        record_event(
            actor=user,
            action="prescription.cancel",
            target=prescription,
            metadata={
                "patient_mrn": prescription.patient.mrn,
                "from": from_status,
                "to": Prescription.Status.CANCELLED,
            },
        )
        return prescription


def repoint_prescriptions_for_merge(*, user, kept, losing):
    """Spec 006 edge case + plan.md merge contract: when two patient
    records merge, the losing record's prescriptions (Draft,
    Finalized, and Cancelled alike) re-point to the surviving
    record, with one prescription.repointed audit event each.
    Called from patients.services inside the merge transaction, so
    a failure rolls the whole merge back — but re-pointing never
    refuses (judgement call #7): there is no per-patient uniqueness
    rule for prescriptions. The encounter FK, status, fields,
    prescriber, timestamps, and cancellation history are unchanged.
    """
    for prescription in Prescription.objects.filter(patient=losing):
        prescription.patient = kept
        prescription.save(update_fields=["patient", "updated_at"])
        record_event(
            actor=user,
            action="prescription.repointed",
            target=prescription,
            metadata={
                "kept_mrn": kept.mrn,
                "archived_mrn": losing.mrn,
            },
        )
