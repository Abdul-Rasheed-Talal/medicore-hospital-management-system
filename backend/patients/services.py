"""Registration, duplicate check, correction history (Spec 001, M3).

Business rules live here, not in views/serializers:

- Duplicate rule (D-03/D-12): exact name + date of birth, or exact
  CNIC / B-Form number (via the deterministic hash), blocks
  registration pending a recorded human decision. An exact phone match
  alone is a non-blocking warning. No fuzzy matching in v1.
- The duplicate check (candidate rows + detection audit) runs outside
  the creation transaction on purpose: a DuplicateFound must leave its
  candidate rows behind for the caller to resolve. Only the patient
  creation itself is atomic — and a concurrent insert that races it
  (MRN or hash collision) retries the whole check, so the second
  writer sees the first writer's record instead of creating a
  duplicate (US1-4).
- Corrections write one PatientCorrection row per changed field
  (FR-008); national_id values are stored masked in history.
- No hard delete of patients, ever (FR-009).
"""

import re

from django.db import IntegrityError, transaction
from django.utils import timezone
from rest_framework.exceptions import PermissionDenied
from rest_framework.exceptions import ValidationError as DRFValidationError

from appointments.services import repoint_appointments_for_merge
from billing.services import repoint_invoices_for_merge
from audit.services import record_event
from encounters.services import repoint_encounters_for_merge
from laboratory.services import repoint_lab_requests_for_merge
from prescriptions.services import repoint_prescriptions_for_merge

from .crypto import hash_national_id, mask_national_id, normalize_national_id
from .models import DuplicateCandidate, Patient, PatientCorrection
MAX_REGISTRATION_ATTEMPTS = 4


class DuplicateFound(Exception):
    """Blocking duplicate candidates exist; registration is refused
    until a human resolves them (409 payload)."""

    def __init__(self, candidates, phone_warnings=None):
        self.candidates = candidates
        self.phone_warnings = phone_warnings or []
        super().__init__("A possible duplicate patient record exists.")


def _phone_variants(phone):
    """Stored phone plus digits-only / +-prefixed forms, so a search or
    duplicate check matches regardless of how the caller wrote the +."""
    digits = re.sub(r"\D", "", phone or "")
    variants = {phone, digits}
    if digits:
        variants.add("+" + digits)
    # Pakistani local/international equivalence: 03xx… == +923xx…
    if digits.startswith("0") and len(digits) == 11:
        variants.update({"92" + digits[1:], "+92" + digits[1:]})
    if digits.startswith("92") and len(digits) == 12:
        variants.add("0" + digits[2:])
    return [v for v in variants if v]


def _find_matches(*, full_name, date_of_birth, national_id_hash, phone):
    """Existing patients matching the registration data, as
    (patient, matched_on, is_blocking) triples. Name matching is
    case-insensitive exact (the same name in different case is the same
    person); there is no fuzzy matching in v1 (D-03)."""
    matches = []
    seen = set()
    for patient in Patient.objects.filter(
        full_name__iexact=full_name.strip(), date_of_birth=date_of_birth
    ):
        matches.append((patient, DuplicateCandidate.MatchedOn.NAME_DOB, True))
        seen.add(patient.pk)
    for patient in Patient.objects.filter(national_id_hash=national_id_hash):
        if patient.pk not in seen:
            matches.append(
                (patient, DuplicateCandidate.MatchedOn.NATIONAL_ID, True)
            )
            seen.add(patient.pk)
    for patient in Patient.objects.filter(phone__in=_phone_variants(phone)):
        if patient.pk not in seen:
            matches.append((patient, DuplicateCandidate.MatchedOn.PHONE, False))
            seen.add(patient.pk)
    return matches


def _registration_snapshot(data):
    """Fields stored on a DuplicateCandidate for review. The national_id
    is stored masked plus its hash only — never in plaintext."""
    snapshot = {
        key: value for key, value in data.items() if key != "national_id"
    }
    if data.get("date_of_birth"):
        snapshot["date_of_birth"] = str(data["date_of_birth"])
    digits = data.get("national_id")
    if digits:
        snapshot["national_id_masked"] = mask_national_id(digits)
        snapshot["national_id_hash"] = hash_national_id(digits)
    return snapshot


def _get_or_create_candidate(*, patient, matched_on, is_blocking, snapshot, user):
    """Reuse this user's own Pending candidate for the same match, so a
    repeated attempt does not pile up identical warnings; otherwise
    create one."""
    candidate = DuplicateCandidate.objects.filter(
        candidate_patient=patient,
        matched_on=matched_on,
        decision=DuplicateCandidate.Decision.PENDING,
        created_by=user,
    ).first()
    if candidate is not None:
        return candidate
    return DuplicateCandidate.objects.create(
        candidate_patient=patient,
        new_registration_data=snapshot,
        matched_on=matched_on,
        is_blocking=is_blocking,
        created_by=user,
    )


def _waived_candidate(patient, matched_on, waived_ids):
    """The candidate this registration already resolved as 'different
    person', if any. A national_id match can never be waived: a CNIC /
    B-Form number belongs to one person, so a second record with the
    same number is impossible (the hash uniqueness forbids it) — see
    resolve_duplicate_review."""
    if not waived_ids or matched_on == DuplicateCandidate.MatchedOn.NATIONAL_ID:
        return None
    return DuplicateCandidate.objects.filter(
        pk__in=waived_ids,
        candidate_patient=patient,
        matched_on=matched_on,
        decision=DuplicateCandidate.Decision.DIFFERENT_PERSON,
    ).first()


def register_patient(*, user, data, duplicate_review_ids=None):
    """Register a patient (US1), or raise DuplicateFound with the
    blocking candidates (US3).

    ``data`` is the serializer-validated payload (national_id already
    normalised to 13 digits). ``duplicate_review_ids`` lists warnings
    this caller already resolved as 'different person'; those matches
    are waived for this attempt. Returns (patient, phone_warnings).
    """
    waived_ids = {str(item) for item in (duplicate_review_ids or [])}
    digits = normalize_national_id(data["national_id"])
    nid_hash = hash_national_id(digits)
    clean_data = dict(data)
    clean_data["national_id"] = digits

    for _attempt in range(MAX_REGISTRATION_ATTEMPTS):
        blocking, phone_warnings = _check_duplicates(
            user=user, data=clean_data, nid_hash=nid_hash, waived_ids=waived_ids
        )
        if blocking:
            record_event(
                actor=user,
                action="duplicate.detected",
                target=blocking[0].candidate_patient,
                metadata={"matched_on": [c.matched_on for c in blocking]},
            )
            raise DuplicateFound(blocking, phone_warnings)
        try:
            with transaction.atomic():
                patient = Patient(
                    full_name=clean_data["full_name"].strip(),
                    date_of_birth=clean_data["date_of_birth"],
                    sex=clean_data["sex"],
                    phone=clean_data["phone"],
                    blood_group=clean_data.get("blood_group") or None,
                    address=clean_data.get("address", ""),
                    emergency_contact_name=clean_data.get(
                        "emergency_contact_name", ""
                    ),
                    emergency_contact_phone=clean_data.get(
                        "emergency_contact_phone", ""
                    ),
                    created_by=user,
                )
                patient.set_national_id(clean_data["national_id"])
                patient.save()
                record_event(
                    actor=user,
                    action="patient.create",
                    target=patient,
                    metadata={"mrn": patient.mrn},
                )
                return patient, phone_warnings
        except IntegrityError:
            # A concurrent insert raced us (MRN or hash collision). The
            # next attempt re-runs the duplicate check, so the second
            # writer sees the first writer's record.
            continue
    raise DRFValidationError(
        "Could not complete the registration. Please retry."
    )


def _check_duplicates(*, user, data, nid_hash, waived_ids):
    """Find matches for the registration data; create (or reuse) a
    Pending DuplicateCandidate per match. Returns (blocking, warnings)."""
    matches = _find_matches(
        full_name=data["full_name"],
        date_of_birth=data["date_of_birth"],
        national_id_hash=nid_hash,
        phone=data["phone"],
    )
    snapshot = _registration_snapshot(data)
    blocking = []
    phone_warnings = []
    for patient, matched_on, is_blocking in matches:
        if not is_blocking:
            phone_warnings.append(
                _get_or_create_candidate(
                    patient=patient,
                    matched_on=matched_on,
                    is_blocking=False,
                    snapshot=snapshot,
                    user=user,
                )
            )
            continue
        if _waived_candidate(patient, matched_on, waived_ids) is not None:
            continue
        blocking.append(
            _get_or_create_candidate(
                patient=patient,
                matched_on=matched_on,
                is_blocking=True,
                snapshot=snapshot,
                user=user,
            )
        )
    return blocking, phone_warnings


def resolve_duplicate_review(*, user, review, decision, reason):
    """Resolve a duplicate warning (US3, FR-007).

    The registering Receptionist may resolve their own warning with a
    written reason; an Admin may resolve any warning. 'different person'
    on a national_id match is refused: a CNIC / B-Form number belongs
    to one person, so a second record with the same number cannot be
    created — the existing record must be corrected instead.
    """
    if review.decision != DuplicateCandidate.Decision.PENDING:
        raise DRFValidationError(
            {"duplicate_review_id": "This duplicate warning has already been decided."}
        )
    if decision not in (
        DuplicateCandidate.Decision.DIFFERENT_PERSON,
        DuplicateCandidate.Decision.SAME_PERSON,
    ):
        raise DRFValidationError(
            {"decision": "Decision must be 'different_person' or 'same_person'."}
        )
    if not (reason or "").strip():
        raise DRFValidationError(
            {"reason": "A written reason is required when resolving a duplicate."}
        )
    is_admin = user.groups.filter(name="admin").exists()
    if not is_admin and review.created_by_id != user.pk:
        raise PermissionDenied("You may only resolve your own duplicate warnings.")
    if (
        decision == DuplicateCandidate.Decision.DIFFERENT_PERSON
        and review.matched_on == DuplicateCandidate.MatchedOn.NATIONAL_ID
    ):
        raise DRFValidationError(
            {
                "decision": "A CNIC / B-Form number belongs to one person, "
                "so a second record with the same number cannot be created. "
                "If the existing record is wrong, correct it instead."
            }
        )
    review.decision = decision
    review.decided_by = user
    review.decided_at = timezone.now()
    review.reason = reason.strip()
    review.save()
    record_event(
        actor=user,
        action="duplicate.review",
        target=review.candidate_patient,
        metadata={"decision": decision, "matched_on": review.matched_on},
    )
    return review


CORRECTABLE_FIELDS = (
    "full_name",
    "date_of_birth",
    "sex",
    "phone",
    "blood_group",
    "address",
    "emergency_contact_name",
    "emergency_contact_phone",
    "national_id",
)


def correct_patient(*, user, patient, changes):
    """Apply demographic corrections (US4, FR-008).

    One PatientCorrection row per changed field (old value, new value,
    author, timestamp). national_id values are stored masked in
    history, never in full. A national_id change re-checks uniqueness.
    Returns (patient, corrections)."""
    corrections = []
    with transaction.atomic():
        for field, new_value in changes.items():
            if field not in CORRECTABLE_FIELDS:
                continue
            if field == "national_id":
                digits = normalize_national_id(new_value)
                new_hash = hash_national_id(digits)
                if (
                    Patient.objects.filter(national_id_hash=new_hash)
                    .exclude(pk=patient.pk)
                    .exists()
                ):
                    raise DRFValidationError(
                        {
                            "national_id": "Another patient already has this "
                            "CNIC / B-Form number."
                        }
                    )
                if digits == patient.get_national_id():
                    continue
                old_display = patient.national_id_masked
                new_display = mask_national_id(digits)
                patient.set_national_id(digits)
                corrections.append(
                    PatientCorrection(
                        patient=patient,
                        field=field,
                        old_value=old_display,
                        new_value=new_display,
                        author=user,
                    )
                )
                continue
            if field == "full_name":
                new_value = (new_value or "").strip()
            if field == "blood_group" and new_value in ("", None):
                new_value = None
            old_value = getattr(patient, field)
            if old_value == new_value or (
                old_value in (None, "") and new_value in (None, "")
            ):
                continue
            old_display = str(old_value) if old_value is not None else None
            new_display = str(new_value) if new_value is not None else None
            setattr(patient, field, new_value)
            corrections.append(
                PatientCorrection(
                    patient=patient,
                    field=field,
                    old_value=old_display,
                    new_value=new_display,
                    author=user,
                )
            )
        if corrections:
            patient.save()
            PatientCorrection.objects.bulk_create(corrections)
            record_event(
                actor=user,
                action="patient.correct",
                target=patient,
                metadata={"fields": [c.field for c in corrections]},
            )
    return patient, corrections


def change_patient_status(*, user, patient, status, reason):
    """Change a patient's status (FR-009). Only Inactive / Archived here;
    Merged is set by the merge endpoint only. A reason is mandatory."""
    if status not in (Patient.Status.INACTIVE, Patient.Status.ARCHIVED):
        raise DRFValidationError(
            {
                "status": "Status can only be changed to Inactive or Archived "
                "here. Merged is set by the merge endpoint only."
            }
        )
    if not (reason or "").strip():
        raise DRFValidationError(
            {"reason": "A reason is required when changing a patient's status."}
        )
    old_status = patient.status
    patient.status = status
    patient.status_reason = reason.strip()
    patient.save()
    record_event(
        actor=user,
        action="patient.status_change",
        target=patient,
        metadata={"from": old_status, "to": status, "reason": reason.strip()},
    )
    return patient


def merge_patients(*, user, kept, losing, reason):
    """Merge two records (US3-5, FR-007/FR-009). Admin only (enforced by
    the view). The losing record becomes Merged and points at the
    surviving record; it is never hard-deleted. The losing record's
    appointments re-point to the survivor (Spec 004 D-15), its
    encounters re-point too (Spec 005 edge case), its lab
    requests re-point too (Spec 007 edge case), and its
    prescriptions re-point too (Spec 006 edge case), and its
    invoices re-point too (Spec 008 edge case) — inside the
    same transaction, so a refused re-point rolls the whole merge
    back."""
    if not (reason or "").strip():
        raise DRFValidationError(
            {"reason": "A reason is required when merging patient records."}
        )
    if kept.pk == losing.pk:
        raise DRFValidationError(
            {"losing_patient_id": "A patient cannot be merged into itself."}
        )
    if losing.status == Patient.Status.MERGED:
        raise DRFValidationError(
            {"losing_patient_id": "This patient record has already been merged."}
        )
    if kept.status == Patient.Status.MERGED:
        raise DRFValidationError(
            {
                "losing_patient_id": "A merged record cannot be the "
                "surviving record."
            }
        )
    with transaction.atomic():
        # Spec 004 D-15: appointments belong to the person, not the
        # duplicate record. Raises before any change if re-pointing
        # would double-book the survivor.
        repoint_appointments_for_merge(user=user, kept=kept, losing=losing)
        # Spec 005 edge case: encounters belong to the person too.
        # Raises before any change if the loser's open draft would
        # collide with the survivor's own open draft (E-05).
        repoint_encounters_for_merge(user=user, kept=kept, losing=losing)
        # Spec 007 edge case: lab requests belong to the person too.
        # Re-pointing never refuses (M6-T03 judgement call #5).
        repoint_lab_requests_for_merge(user=user, kept=kept, losing=losing)
        # Spec 006 edge case: prescriptions belong to the person
        # too. Re-pointing never refuses (M7-T03 judgement call #7).
        repoint_prescriptions_for_merge(user=user, kept=kept, losing=losing)
        # Spec 008 edge case: invoices belong to the person too.
        # Re-pointing never refuses (M8-T03 judgement call #8).
        repoint_invoices_for_merge(user=user, kept=kept, losing=losing)
        losing.status = Patient.Status.MERGED
        losing.merged_into = kept
        losing.status_reason = reason.strip()
        losing.save()
        record_event(
            actor=user,
            action="patient.merge",
            target=kept,
            metadata={
                "kept_mrn": kept.mrn,
                "archived_mrn": losing.mrn,
                "reason": reason.strip(),
            },
        )
    return kept, losing
