"""Encounter start, edit, finalise, and correct (Spec 005, M5).

Business rules live here, not in views/serializers:

- Start (US1, FR-011, E-01/E-09): Doctor only (enforced by the
  permission class); Active patient only; from an Arrived appointment
  OR an approved walk-in (``walk_in: true`` with no appointment — the
  Receptionist's recording of the walk-in IS the approval in v1, and
  the Doctor accepts by starting the encounter; there is no separate
  walk-in record to check). The appointment's patient must match the
  encounter's patient. One open (Draft) encounter per patient (E-05);
  one encounter per appointment.
- Draft edit (US3-4, FR-012b): author only (permission class); a draft
  may be edited directly — no correction record. Reason for visit stays
  required; encounter datetime must not be in the future (FR-021).
- Finalise (US2, E-04): author only; Draft → Finalized only; requires
  reason for visit, notes, and at least one diagnosis entry. The
  linked appointment status does NOT change (E-15).
- Correct (US3, E-11/E-13, FR-012d): author only, finalised
  encounters only; a reason is required; the correction row preserves
  the old value and the current value is updated.
- Audit (FR-020, E-06): encounter.create / encounter.update /
  encounter.finalize / encounter.correct — actor, action, target,
  timestamp, outcome only. Metadata carries ids and status, never
  clinical content (no notes, diagnosis, or reason-for-visit text).

Judgement calls (for the M5-T06 review):
1. ``encounter_datetime`` defaults to now when omitted — a Doctor
   starting an encounter mid-visit should not have to type the
   current time. When supplied it must not be in the future (FR-021).
2. No separate walk-in approval record exists in v1 (the appointment
   feature defines no walk-in endpoint), so the API cannot check a
   Receptionist's recording — the walk-in path is ``walk_in: true``
   with no appointment, an explicit auditable marker that this was a
   walk-in. The Receptionist's recording is procedural, outside the
   system.
3. One EncounterNote per encounter (E-10 is a single text area);
   created when notes are first saved, updated on draft edit.
4. Diagnoses are added by PATCH (``diagnoses`` appends new entries)
   and removed from a draft only by DELETE
   ``.../diagnoses/{entry_id}/`` — a draft diagnosis with a typo is
   otherwise stuck until finalisation, and finalising a known-wrong
   diagnosis to correct it would be the wrong workflow.
5. Correction targets are reason_for_visit, notes, and diagnosis
   entries. The spec's scenarios correct diagnoses (and notes by
   implication of US2-4); reason_for_visit is correctable the same
   way because FR-012d speaks of "field" generically.
6. Admin has NO encounter access in v1 (permissions table: every
   column No, including schedule context) — not even list. Nurse /
   Lab / Pharmacist / Billing likewise have none in this spec.
7. One-open-draft refusal is a 400 (not 409), following the
   appointments precedent ("Scheduling conflict" is a 400). The
   message names the existing draft's id so the caller can open it.
8. One encounter per appointment, enforced by a partial unique index
   as well as the service check — an appointment is one visit.
9. List ordering defaults to newest encounter first
   (``-encounter_datetime``) — a Doctor's work queue is most useful
   with the latest visit on top; appointments order by start
   ascending because a schedule is read forward.
10. Only Active patients can start a new encounter (appointments
    precedent, US1-7). On merge, existing encounters re-point to the
    surviving record (spec edge case; see repoint_encounters_for_merge)
    — they are the person's history, not the duplicate record's. On
    archive they stay readable as history.
11. The clinician is the signed-in user with the Doctor role group;
    no linked StaffProfile is required — the spec ties the clinician
    to User, not to StaffProfile, and role groups are the permission
    mechanism (Spec 002).
12. No department field on the encounter — the spec's data fields do
    not include one (the plan sketch listed it, the spec does not);
    the clinician's department is derivable from their staff profile.
13. The encounter clinician need not be the appointment's provider —
    a covering Doctor may accept the visit. The spec never requires
    them to match.
14. Merge re-pointing refuses the whole merge when the losing
    record's open Draft would collide with the survivor's own open
    Draft (M5-T05): the one-open-draft rule (E-05) outranks the
    merge, and the Admin must finalise one draft first — the
    appointments double-booking precedent (M4-T03 judgement #7).
    A loser's Draft re-points freely when the survivor has no open
    draft; Finalized encounters always re-point.
"""

from django.db import IntegrityError, transaction
from django.utils import timezone
from rest_framework.exceptions import ValidationError as DRFValidationError

from appointments.models import Appointment
from audit.services import record_event
from patients.models import Patient

from .models import DiagnosisEntry, Encounter, EncounterCorrection, EncounterNote


def _get_note(encounter):
    """The encounter's single note row, or None. The OneToOne reverse
    accessor raises DoesNotExist (not AttributeError) when there is no
    row, so getattr(..., None) would not work here."""
    try:
        return encounter.note
    except EncounterNote.DoesNotExist:
        return None


def _validate_encounter_datetime(value):
    if value is not None and value > timezone.now():
        raise DRFValidationError(
            {"encounter_datetime": "Encounter date/time cannot be in the future."}
        )
    return value


def _check_one_open_draft(patient):
    """E-05: one open (Draft) encounter per patient at a time. The
    refusal names the existing draft so the caller can open it."""
    draft = Encounter.objects.filter(
        patient=patient, status=Encounter.Status.DRAFT
    ).first()
    if draft is not None:
        raise DRFValidationError(
            {
                "patient": "An open (Draft) encounter already exists for "
                f"this patient ({draft.pk}). Open the existing draft "
                "instead of starting a new encounter."
            }
        )


def _check_no_encounter_for_appointment(appointment):
    if Encounter.objects.filter(appointment=appointment).exists():
        raise DRFValidationError(
            {
                "appointment": "An encounter already exists for this "
                "appointment."
            }
        )


def start_encounter(*, user, data):
    """Start an encounter (US1, FR-011). ``data`` is the
    serializer-validated payload. Returns the Draft encounter."""
    patient = data["patient"]
    appointment = data.get("appointment")
    walk_in = data.get("walk_in", False)
    reason = (data.get("reason_for_visit") or "").strip()
    encounter_datetime = data.get("encounter_datetime") or timezone.now()

    if patient.status != Patient.Status.ACTIVE:
        raise DRFValidationError(
            {"patient": "Only Active patients can start an encounter."}
        )
    if appointment is None and not walk_in:
        raise DRFValidationError(
            {
                "appointment": "An encounter must start from an arrived "
                "appointment or an approved walk-in (walk_in: true)."
            }
        )
    if appointment is not None and walk_in:
        raise DRFValidationError(
            {
                "appointment": "Give either an appointment or walk_in: true, "
                "not both."
            }
        )
    if not reason:
        raise DRFValidationError(
            {"reason_for_visit": "Reason for visit is required."}
        )
    _validate_encounter_datetime(encounter_datetime)
    if appointment is not None:
        if appointment.patient_id != patient.pk:
            raise DRFValidationError(
                {
                    "appointment": "The appointment is for a different "
                    "patient."
                }
            )
        if appointment.status != Appointment.Status.ARRIVED:
            raise DRFValidationError(
                {
                    "appointment": "An encounter may only start from an "
                    "arrived appointment or an approved walk-in."
                }
            )
    _check_one_open_draft(patient)
    if appointment is not None:
        _check_no_encounter_for_appointment(appointment)

    try:
        with transaction.atomic():
            encounter = Encounter(
                patient=patient,
                appointment=appointment,
                clinician=user,
                encounter_datetime=encounter_datetime,
                reason_for_visit=reason,
                created_by=user,
            )
            encounter.save()
            record_event(
                actor=user,
                action="encounter.create",
                target=encounter,
                metadata={
                    "patient_mrn": patient.mrn,
                    "appointment_id": (
                        str(appointment.pk) if appointment is not None else None
                    ),
                    "walk_in": walk_in,
                    "encounter_datetime": encounter_datetime.isoformat(),
                },
            )
            return encounter
    except IntegrityError:
        # A concurrent start passed the checks above; the partial
        # unique indexes are the backstop. Re-check to report the
        # actual conflict.
        _check_one_open_draft(patient)
        if appointment is not None:
            _check_no_encounter_for_appointment(appointment)
        raise DRFValidationError(
            "This encounter conflicts with an existing record."
        )


def update_encounter(*, user, encounter, changes):
    """Edit an own draft (US3-4, FR-012b). A finalised encounter is
    refused here — it changes only through a recorded correction."""
    if encounter.status != Encounter.Status.DRAFT:
        raise DRFValidationError(
            "A finalised encounter can only change through a recorded "
            "correction."
        )
    if "reason_for_visit" in changes:
        reason = (changes["reason_for_visit"] or "").strip()
        if not reason:
            raise DRFValidationError(
                {"reason_for_visit": "Reason for visit is required."}
            )
        encounter.reason_for_visit = reason
    if "encounter_datetime" in changes:
        encounter.encounter_datetime = _validate_encounter_datetime(
            changes["encounter_datetime"]
        )
    changed_fields = [
        field
        for field in ("reason_for_visit", "encounter_datetime")
        if field in changes
    ]
    with transaction.atomic():
        if "notes" in changes:
            note, _ = EncounterNote.objects.get_or_create(
                encounter=encounter, defaults={"author": user, "content": ""}
            )
            note.content = changes["notes"] or ""
            note.author = user
            note.save(update_fields=["content", "author", "updated_at"])
            changed_fields.append("notes")
        new_diagnoses = changes.get("diagnoses") or []
        for text in new_diagnoses:
            if not (text or "").strip():
                raise DRFValidationError(
                    {"diagnoses": "Diagnosis text cannot be blank."}
                )
            DiagnosisEntry.objects.create(
                encounter=encounter,
                diagnosis_text=text.strip(),
                author=user,
            )
        if new_diagnoses:
            changed_fields.append("diagnoses")
        encounter.save()
        record_event(
            actor=user,
            action="encounter.update",
            target=encounter,
            metadata={"changed": changed_fields},
        )
        return encounter


def finalize_encounter(*, user, encounter):
    """Finalise an own draft (US2, E-04). Requires reason for visit,
    notes, and at least one diagnosis entry. The linked appointment
    status is NOT changed (E-15)."""
    if encounter.status != Encounter.Status.DRAFT:
        raise DRFValidationError("Only a Draft encounter can be finalised.")
    if not (encounter.reason_for_visit or "").strip():
        raise DRFValidationError(
            {"reason_for_visit": "A finalised encounter must carry a "
            "reason for visit."}
        )
    note = _get_note(encounter)
    if note is None or not (note.content or "").strip():
        raise DRFValidationError(
            {"notes": "A finalised encounter must carry clinical notes."}
        )
    if not encounter.diagnoses.exists():
        raise DRFValidationError(
            {
                "diagnoses": "A finalised encounter must carry at least "
                "one diagnosis entry."
            }
        )
    now = timezone.now()
    with transaction.atomic():
        encounter.status = Encounter.Status.FINALIZED
        encounter.finalised_by = user
        encounter.finalised_at = now
        encounter.save(
            update_fields=["status", "finalised_by", "finalised_at", "updated_at"]
        )
        record_event(
            actor=user,
            action="encounter.finalize",
            target=encounter,
            metadata={"patient_mrn": encounter.patient.mrn},
        )
        return encounter


def record_correction(*, user, encounter, target, new_value, reason, diagnosis_id=None):
    """Correct a finalised encounter (US3, E-11/E-13, FR-012d). The
    correction row preserves the old value; the current value is
    updated. ``target`` is reason_for_visit, notes, or diagnosis."""
    if encounter.status != Encounter.Status.FINALIZED:
        raise DRFValidationError(
            "Corrections apply only to finalised encounters — a draft is "
            "edited directly."
        )
    if not (reason or "").strip():
        raise DRFValidationError(
            {"reason": "A reason is required for a correction."}
        )
    if not (new_value or "").strip():
        raise DRFValidationError(
            {"new_value": "The corrected value cannot be blank."}
        )
    new_value = new_value.strip()
    reason = reason.strip()
    entry = None
    if target == EncounterCorrection.Field.DIAGNOSIS:
        if diagnosis_id is None:
            raise DRFValidationError(
                {"diagnosis_id": "A diagnosis correction needs diagnosis_id."}
            )
        try:
            entry = encounter.diagnoses.get(pk=diagnosis_id)
        except DiagnosisEntry.DoesNotExist:
            raise DRFValidationError(
                {"diagnosis_id": "No such diagnosis entry on this encounter."}
            )
        old_value = entry.diagnosis_text
    elif target == EncounterCorrection.Field.NOTES:
        note = _get_note(encounter)
        if note is None:
            raise DRFValidationError(
                {"notes": "This encounter has no notes to correct."}
            )
        old_value = note.content
    elif target == EncounterCorrection.Field.REASON_FOR_VISIT:
        old_value = encounter.reason_for_visit
    else:
        raise DRFValidationError(
            {"target": "Target must be reason_for_visit, notes, or diagnosis."}
        )
    with transaction.atomic():
        correction = EncounterCorrection.objects.create(
            encounter=encounter,
            field=target,
            diagnosis_entry=entry,
            old_value=old_value,
            new_value=new_value,
            author=user,
            reason=reason,
        )
        if target == EncounterCorrection.Field.DIAGNOSIS:
            entry.diagnosis_text = new_value
            entry.save(update_fields=["diagnosis_text"])
        elif target == EncounterCorrection.Field.NOTES:
            note.content = new_value
            note.author = user
            note.save(update_fields=["content", "author", "updated_at"])
        else:
            encounter.reason_for_visit = new_value
            encounter.save(update_fields=["reason_for_visit", "updated_at"])
        record_event(
            actor=user,
            action="encounter.correct",
            target=encounter,
            metadata={"field": target},
        )
        return correction


def remove_diagnosis(*, user, encounter, entry):
    """Remove a diagnosis entry from an own draft (judgement call #4).
    Finalised entries change only through a correction."""
    if encounter.status != Encounter.Status.DRAFT:
        raise DRFValidationError(
            "A diagnosis on a finalised encounter can only change through "
            "a recorded correction."
        )
    with transaction.atomic():
        entry.delete()
        record_event(
            actor=user,
            action="encounter.update",
            target=encounter,
            metadata={"changed": ["diagnoses_removed"]},
        )


def repoint_encounters_for_merge(*, user, kept, losing):
    """Spec 005 edge case: when two patient records merge, the losing
    record's encounters re-point to the surviving record, with an
    audit event per encounter. Called from patients.services inside
    the merge transaction, so a refusal rolls the whole merge back.

    Refuses (judgement call #14) when re-pointing would put two open
    drafts on one patient: the one-open-draft rule (E-05) outranks
    the merge, and the Admin must finalise one draft first — the
    appointments double-booking precedent (M4-T03 judgement #7).
    """
    encounters = list(Encounter.objects.filter(patient=losing))
    loser_draft = next(
        (e for e in encounters if e.status == Encounter.Status.DRAFT), None
    )
    if loser_draft is not None and Encounter.objects.filter(
        patient=kept, status=Encounter.Status.DRAFT
    ).exists():
        raise DRFValidationError(
            {
                "losing_patient_id": "This merge cannot proceed: the "
                "losing record has an open (Draft) encounter and the "
                "surviving record already has one. Finalise one of "
                "them first."
            }
        )
    for encounter in encounters:
        encounter.patient = kept
        encounter.save(update_fields=["patient", "updated_at"])
        record_event(
            actor=user,
            action="encounter.repointed",
            target=encounter,
            metadata={
                "kept_mrn": kept.mrn,
                "archived_mrn": losing.mrn,
            },
        )
