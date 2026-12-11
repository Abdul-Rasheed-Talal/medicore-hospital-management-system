"""Laboratory request, result, and correction services (Spec 007, M6).

Business rules live here, not in views/serializers:

- Create (US1, FR-014, L-02, L-14): Doctor only (enforced by the
  permission class); Active patient only; the encounter must be
  Finalized and its patient must match the request's patient, and
  the requesting Doctor must be the encounter's clinician. No
  standalone requests in v1.
- Advance (US2, FR-015, L-04): Lab staff only; exactly the next
  state in the chain (Requested → Collected → Received →
  In-progress). Specimen details are required at the Collected step
  (FR-014a).
- Result entry (US2-3, FR-015a, L-07/L-09/L-10): Lab staff only;
  value, unit, and reference range all required. Entering a result
  completes the request — there is no separate approval step in v1,
  so approval_status is always "Not required" and approved_by/at
  stay empty.
- Cancel (US2-6, FR-015d, L-05): requesting Doctor (own requests)
  or Lab staff, before completion only, with a reason. Completed is
  terminal.
- Correct (US3, FR-015c, L-12): any Lab staff member, with a reason;
  the correction row preserves the old value and the current value
  is updated. The original value stays visible in the history.
- Audit (FR-020): lab.request_create / lab.status_change /
  lab.result_entry / lab.result_correct / lab.request_cancel /
  lab.request_repointed — actor, action, target, timestamp, outcome
  only. Metadata carries ids, MRN, and status, never clinical
  content (no test name, no result values).

Judgement calls (for the M6-T06 review):
1. ``advance/`` takes exactly the next state in the chain (the
   plan's endpoint shape). Completed is reached only by entering a
   result (``results/``); Cancelled only via ``cancel/``. An advance
   naming Completed or Cancelled is refused with an understandable
   error, as is any skip or backward move.
2. ``results/`` accepts an In-progress request (which becomes
   Completed) AND a Completed request (which gains another result
   row and stays Completed). RESOLVED in M6-T06 (owner decision
   2026-12-11): US2-4 was amended so results are entered only from
   In-progress or Completed status — Requested / Collected /
   Received / Cancelled cannot take a result. The two readings had
   to coexist because L-01 (one request may have one or more
   results — a panel) plus US2-3 (the first result completes the
   request) together make a second result impossible otherwise:
   there is no "expected result count" on a request, so the system
   cannot know when a panel is finished. The implementation is
   unchanged; only the spec wording moved.
3. ``specimen_type`` is optional at creation and required at the
   Collected step (FR-014a over US1-1's loose "giving specimen
   details" — the requirement is authoritative). A specimen type
   already given at creation satisfies the Collected step.
4. Only Active patients can be the subject of a new request
   (appointments US1-7 / encounters judgement #10 precedent). A
   request on a Merged or Archived patient is refused at creation;
   existing requests stay readable as history after merge/archive
   (spec edge case).
5. Merge re-pointing is always safe — there is no per-patient
   uniqueness rule for lab requests (no one-open-draft analogue, no
   double-booking analogue), so re-pointing never refuses the merge,
   unlike appointments (M4-T03 judgement #7) and encounters (M5-T05
   judgement #14). Requests are history and queue items; they move
   to the survivor with one ``lab.request_repointed`` audit event
   each.
6. Audit metadata is minimal — ids, patient MRN, from/to status,
   field name only. No test name and no result value/unit/reference
   range in metadata (encounters precedent: never clinical content).
   The target id resolves the record itself.
7. No separate ``GET /api/lab-requests/{id}/results/`` list
   endpoint (the plan's table listed one): results are nested in the
   request detail, the encounters pattern (diagnoses/corrections
   nested on the encounter). One representation, one place to keep
   correct.
8. List ordering defaults to ``created_at`` ascending — FIFO queue
   discipline: the lab works the oldest outstanding request first.
   Deterministic per FR-024; ``?ordering=`` can reverse it.
9. No ``priority`` field and no ``specimen_details`` free-text field
   in v1 — neither is in the approved spec. The pre-spec
   api-contract §11 invented both; specimen details are the three
   fields (specimen type, collected-at, collected-by).
10. ``collected_by`` is the signed-in Lab user (server-side, never
    client-supplied — never trust a client-supplied author).
    ``collected_at`` may be supplied by the client when it differs
    from now (a sample taken earlier and recorded now), must not be
    in the future (FR-021), and defaults to now.
11. Correction targets are value, unit, and reference_range — the
    three required result fields (FR-015a). The request's test name
    is not correctable: a wrong test is handled by cancelling the
    request and creating a new one (L-08).
12. The requester is the signed-in Doctor (server-side, never
    client-supplied), and ``created_by`` is the same user. A
    client-supplied ``status`` on create is ignored — every request
    starts Requested. M6-T06 (L-14, owner decision 2026-12-11):
    the requester must also be the encounter's clinician — a Doctor
    may not order labs on another Doctor's finalised encounter
    (Spec 005 E-12); refused with 403 and no leaked identity.
"""

from django.db import transaction
from django.utils import timezone
from django.utils.dateparse import parse_datetime
from rest_framework.exceptions import (
    PermissionDenied,
    ValidationError as DRFValidationError,
)

from audit.services import record_event
from encounters.models import Encounter
from patients.models import Patient

from .models import LabRequest, LabResult, LabResultCorrection

# L-04: the forward chain. Completed is reached only by entering a
# result; Cancelled only via cancel/ (judgement call #1).
ALLOWED_ADVANCE = {
    LabRequest.Status.REQUESTED: {LabRequest.Status.COLLECTED},
    LabRequest.Status.COLLECTED: {LabRequest.Status.RECEIVED},
    LabRequest.Status.RECEIVED: {LabRequest.Status.IN_PROGRESS},
}

# Statuses from which a result may be entered (judgement call #2).
RESULT_ENTRY_STATUSES = (
    LabRequest.Status.IN_PROGRESS,
    LabRequest.Status.COMPLETED,
)

# Statuses from which a request may be cancelled (L-05).
CANCELLABLE_STATUSES = (
    LabRequest.Status.REQUESTED,
    LabRequest.Status.COLLECTED,
    LabRequest.Status.RECEIVED,
    LabRequest.Status.IN_PROGRESS,
)

RESULT_FIELDS = ("value", "unit", "reference_range")


def _require_non_blank(data, field, label):
    value = (data.get(field) or "").strip() if isinstance(data.get(field), str) else data.get(field)
    if value is None or (isinstance(value, str) and not value.strip()):
        raise DRFValidationError({field: f"{label} is required."})
    return value.strip() if isinstance(value, str) else value


def create_request(*, user, data):
    """Create a test request (US1, FR-014, L-02). ``data`` is the
    serializer-validated payload. Returns the Requested request."""
    patient = data["patient"]
    encounter = data["encounter"]
    test_name = (data.get("test_name") or "").strip()
    if not test_name:
        raise DRFValidationError({"test_name": "Test name is required."})
    if patient.status != Patient.Status.ACTIVE:
        raise DRFValidationError(
            {"patient": "Only Active patients can be given a test request."}
        )
    if encounter.patient_id != patient.pk:
        raise DRFValidationError(
            {
                "encounter": "The encounter is for a different patient."
            }
        )
    if encounter.status != Encounter.Status.FINALIZED:
        raise DRFValidationError(
            {
                "encounter": "A test request may only be created on a "
                "finalised encounter."
            }
        )
    # L-14 (M6-T06, owner decision 2026-12-11): only the encounter's
    # clinician may order labs on it (Spec 005 E-12 — a Doctor sees
    # only their own encounters). Refused with 403; the message names
    # no other Doctor and no encounter details (FR-023).
    if encounter.clinician_id != user.pk:
        raise PermissionDenied(
            "A test request may only be created on an encounter "
            "you authored."
        )
    specimen_type = (data.get("specimen_type") or "").strip() or None
    with transaction.atomic():
        request = LabRequest(
            patient=patient,
            encounter=encounter,
            requester=user,
            test_name=test_name,
            specimen_type=specimen_type,
            created_by=user,
        )
        request.save()
        record_event(
            actor=user,
            action="lab.request_create",
            target=request,
            metadata={
                "patient_mrn": patient.mrn,
                "encounter_id": str(encounter.pk),
            },
        )
        return request


def advance_request(*, user, request, target_status, specimen_type=None, collected_at=None):
    """Advance a request exactly one step forward (US2, FR-015,
    L-04). Lab staff only (enforced by the permission class)."""
    allowed = ALLOWED_ADVANCE.get(request.status, set())
    if target_status == LabRequest.Status.COMPLETED:
        raise DRFValidationError(
            "A request is completed by entering a result, not by "
            "advancing it."
        )
    if target_status == LabRequest.Status.CANCELLED:
        raise DRFValidationError(
            "A request is cancelled via cancel/, not by advancing it."
        )
    if target_status not in allowed:
        raise DRFValidationError(
            f"Cannot move a request from {request.status} to "
            f"{target_status}."
        )
    now = timezone.now()
    if target_status == LabRequest.Status.COLLECTED:
        specimen = (specimen_type or "").strip() or (request.specimen_type or "").strip()
        if not specimen:
            raise DRFValidationError(
                {"specimen_type": "Specimen type is required at collection."}
            )
        if isinstance(collected_at, str):
            collected_at = parse_datetime(collected_at)
            if collected_at is None:
                raise DRFValidationError(
                    {"collected_at": "Collected time must be a valid date/time."}
                )
        if collected_at is not None and timezone.is_naive(collected_at):
            collected_at = timezone.make_aware(collected_at, timezone.utc)
        if collected_at is not None and collected_at > now:
            raise DRFValidationError(
                {"collected_at": "Collected time cannot be in the future."}
            )
        request.specimen_type = specimen
        request.collected_at = collected_at or now
        request.collected_by = user
    from_status = request.status
    with transaction.atomic():
        request.status = target_status
        request.save()
        record_event(
            actor=user,
            action="lab.status_change",
            target=request,
            metadata={
                "patient_mrn": request.patient.mrn,
                "from": from_status,
                "to": target_status,
            },
        )
        return request


def cancel_request(*, user, request, reason):
    """Cancel a request before completion (US2-6, FR-015d, L-05).
    The requesting Doctor (own requests) or Lab staff; a reason is
    mandatory. Completed is terminal."""
    if not (reason or "").strip():
        raise DRFValidationError(
            {"reason": "A reason is required to cancel a request."}
        )
    if request.status not in CANCELLABLE_STATUSES:
        raise DRFValidationError(
            f"A {request.status} request cannot be cancelled."
        )
    from_status = request.status
    now = timezone.now()
    with transaction.atomic():
        request.status = LabRequest.Status.CANCELLED
        request.cancelled_by = user
        request.cancelled_at = now
        request.cancellation_reason = reason.strip()
        request.save()
        record_event(
            actor=user,
            action="lab.request_cancel",
            target=request,
            metadata={
                "patient_mrn": request.patient.mrn,
                "from": from_status,
                "to": LabRequest.Status.CANCELLED,
            },
        )
        return request


def enter_result(*, user, request, data):
    """Enter a result on a request (US2-3, FR-015a, L-07/L-09/L-10).
    Lab staff only. Value, unit, and reference range are all
    required. Entering a result completes the request (from
    In-progress); a further result on a Completed request adds a
    panel row and the request stays Completed (judgement call #2)."""
    if request.status not in RESULT_ENTRY_STATUSES:
        raise DRFValidationError(
            "Results are entered only from In-progress or Completed "
            f"status — this request is {request.status}."
        )
    value = _require_non_blank(data, "value", "Result value")
    unit = _require_non_blank(data, "unit", "Unit")
    reference_range = _require_non_blank(
        data, "reference_range", "Reference range"
    )
    with transaction.atomic():
        result = LabResult(
            request=request,
            value=value,
            unit=unit,
            reference_range=reference_range,
            author=user,
            approval_status=LabResult.ApprovalStatus.NOT_REQUIRED,
        )
        result.save()
        if request.status == LabRequest.Status.IN_PROGRESS:
            request.status = LabRequest.Status.COMPLETED
            request.save(update_fields=["status", "updated_at"])
        record_event(
            actor=user,
            action="lab.result_entry",
            target=request,
            metadata={
                "patient_mrn": request.patient.mrn,
                "result_id": str(result.pk),
            },
        )
        return result


def record_result_correction(*, user, result, field, new_value, reason):
    """Correct a completed result (US3, FR-015c, L-12). Any Lab staff
    member may correct, with a reason. The correction row preserves
    the old value; the current value is updated."""
    if field not in LabResultCorrection.Field.values:
        raise DRFValidationError(
            {"field": "Field must be value, unit, or reference_range."}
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
    old_value = getattr(result, field)
    with transaction.atomic():
        correction = LabResultCorrection.objects.create(
            result=result,
            field=field,
            old_value=old_value,
            new_value=new_value,
            author=user,
            reason=reason,
        )
        setattr(result, field, new_value)
        result.save(update_fields=[field, "updated_at"])
        record_event(
            actor=user,
            action="lab.result_correct",
            target=result,
            metadata={"field": field},
        )
        return correction


def repoint_lab_requests_for_merge(*, user, kept, losing):
    """Spec 007 edge case: when two patient records merge, the losing
    record's lab requests re-point to the surviving record, with an
    audit event per request. Called from patients.services inside the
    merge transaction, so a refusal would roll the whole merge back —
    but re-pointing never refuses (judgement call #5): there is no
    per-patient uniqueness rule for lab requests.
    """
    for request in LabRequest.objects.filter(patient=losing):
        request.patient = kept
        request.save(update_fields=["patient", "updated_at"])
        record_event(
            actor=user,
            action="lab.request_repointed",
            target=request,
            metadata={
                "kept_mrn": kept.mrn,
                "archived_mrn": losing.mrn,
            },
        )
