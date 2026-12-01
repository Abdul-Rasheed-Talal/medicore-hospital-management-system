"""Appointment booking, conflict rules, and status transitions
(Spec 004, M4).

Business rules live here, not in views/serializers:

- Booking (US1, FR-001–FR-004): registered Active patient only; named
  Doctor-role provider, Active; Active visit type; department derived
  from the provider; start in the future, aligned to a fixed 30-minute
  slot (D-14); duration a positive multiple of 30 (D-09/D-14 tiling).
- Conflict rule (D-03): no overlapping appointment for the same
  provider, and none for the same patient. Overlap is judged on the
  interval (start, end); back-to-back appointments (end == next start)
  do not overlap. Only Scheduled / Arrived appointments block a slot —
  Cancelled / Completed / No-show are history, not reservations.
  The check runs inside the creation transaction with the provider and
  patient rows locked (select_for_update), so two Receptionists booking
  the same slot at the same time serialise on the provider row instead
  of both passing the check (SC-002). A database exclusion constraint
  cannot express interval overlap on the SQLite dev database, so the
  locked check is the enforcement; the transaction is the backstop.
- Status transitions (D-01, FR-005): only the table in Spec 004 is
  allowed; terminal states (Completed / Cancelled / No-show) never move.
- Check-in (D-11, FR-008): only inside the window 30 minutes before to
  30 minutes after the start; refused outside it.
- Cancel (D-05, FR-007) and No-show (api-contract §8) require a reason.
- No hard delete, ever (D-04, FR-014).
- Merge re-pointing (D-15): see repoint_appointments_for_merge.

Judgement calls (for the M4-T06 review):
1. Only Scheduled / Arrived block a slot. Cancelled frees it (US4-4);
   Completed / No-show are in the past by construction, so they cannot
   block a future slot either.
2. Duration must be a multiple of 30 minutes (30–240). The spec fixes
   the default (30) and the slot grid (:00/:30) but never bounds the
   override; a 45-minute duration would break the tiling D-14 exists
   for, so the override stays on the grid. The 240-minute cap is a
   sanity bound, not a spec rule.
3. The client may send ``scheduled_end`` instead of ``duration_minutes``
   (the pre-spec api-contract §8 listed it); the two must agree when
   both are sent. ``scheduled_end`` is otherwise derived, never stored
   from the client.
4. A supplied ``department`` must equal the provider's department;
   omitted, it is derived. The spec says department is derived from the
   provider; accepting a contradictory department would create a
   schedule that belongs to two departments at once.
5. PATCH on a Scheduled appointment may change any field; on an Arrived
   appointment only ``notes`` may change (the visit is already under
   way, but the front desk may still annotate it); terminal states
   refuse every change. The spec only rules on rescheduling (US3-4);
   the notes exception is the narrowest useful reading.
6. Completion time is the audit event's timestamp (and updated_at); no
   separate completed_at column — the data model lists only the arrival
   timestamp, and an appointment marked Completed does not mean
   clinical documentation is complete (D-07).
7. Merge re-pointing refuses the whole merge when re-pointing would
   double-book the survivor (the no-double-booking rule outranks the
   merge; the Admin cancels one appointment first). The spec never
   addresses that collision; silently creating it would break FR-003/
   FR-004, and silently dropping an appointment would destroy history.
"""

from datetime import timedelta

from django.db import transaction
from django.utils import timezone
from rest_framework.exceptions import ValidationError as DRFValidationError

from audit.services import record_event
from organization.models import StaffProfile
from patients.models import Patient

from .models import Appointment

SLOT_MINUTES = 30
DEFAULT_DURATION_MINUTES = 30
MAX_DURATION_MINUTES = 240
CHECK_IN_WINDOW = timedelta(minutes=30)

# Statuses that hold a slot (judgement call #1).
BLOCKING_STATUSES = (Appointment.Status.SCHEDULED, Appointment.Status.ARRIVED)

# Spec 004 D-01 transition table.
ALLOWED_TRANSITIONS = {
    Appointment.Status.SCHEDULED: {
        Appointment.Status.ARRIVED,
        Appointment.Status.CANCELLED,
        Appointment.Status.NO_SHOW,
    },
    Appointment.Status.ARRIVED: {
        Appointment.Status.COMPLETED,
        Appointment.Status.CANCELLED,
    },
}


def _is_slot_aligned(start):
    """D-14: start must sit on a fixed 30-minute slot (:00/:30)."""
    return start.minute in (0, 30) and start.second == 0 and start.microsecond == 0


def _validate_slot_and_duration(*, start, duration_minutes):
    if start is None:
        raise DRFValidationError({"scheduled_start": "This field is required."})
    if start < timezone.now():
        raise DRFValidationError(
            {"scheduled_start": "Appointments cannot be booked in the past."}
        )
    if not _is_slot_aligned(start):
        raise DRFValidationError(
            {
                "scheduled_start": "Appointments start on fixed 30-minute "
                "slots (:00 or :30)."
            }
        )
    if (
        duration_minutes is None
        or duration_minutes <= 0
        or duration_minutes % SLOT_MINUTES != 0
        or duration_minutes > MAX_DURATION_MINUTES
    ):
        raise DRFValidationError(
            {
                "duration_minutes": "Duration must be a positive multiple "
                f"of 30 minutes, up to {MAX_DURATION_MINUTES}."
            }
        )


def _validate_references(*, patient, provider, visit_type, department):
    """US1-7/US1-8: only Active patients; Active Doctor-role providers;
    Active visit types; department must be the provider's (judgement #4)."""
    if patient.status != Patient.Status.ACTIVE:
        raise DRFValidationError(
            {"patient": "Only Active patients can be booked an appointment."}
        )
    if provider.role != "doctor" or provider.status != StaffProfile.Status.ACTIVE:
        raise DRFValidationError(
            {"provider": "The provider must be an Active Doctor."}
        )
    if not visit_type.is_active:
        raise DRFValidationError(
            {"visit_type": "This visit type is inactive and cannot be booked."}
        )
    if provider.department_id is None:
        raise DRFValidationError(
            {"provider": "The provider has no department."}
        )
    if department is not None and department.pk != provider.department_id:
        raise DRFValidationError(
            {
                "department": "Department must be the provider's department "
                f"({provider.department.code})."
            }
        )
    return provider.department


def _overlapping(*, provider=None, patient=None, start, end, exclude_id=None):
    """A blocking (Scheduled / Arrived) appointment whose interval
    overlaps [start, end). End == start is not an overlap (D-03)."""
    qs = Appointment.objects.filter(
        status__in=BLOCKING_STATUSES,
        scheduled_start__lt=end,
        scheduled_end__gt=start,
    )
    if provider is not None:
        qs = qs.filter(provider=provider)
    if patient is not None:
        qs = qs.filter(patient=patient)
    if exclude_id is not None:
        qs = qs.exclude(pk=exclude_id)
    return qs.first()


def _check_conflicts(*, provider, patient, start, end, exclude_id=None):
    clash = _overlapping(
        provider=provider, start=start, end=end, exclude_id=exclude_id
    )
    if clash is not None:
        raise DRFValidationError(
            {
                "scheduled_start": "Scheduling conflict: this provider "
                f"already has an appointment overlapping this time "
                f"({clash.patient.mrn}, {clash.scheduled_start:%H:%M}–"
                f"{clash.scheduled_end:%H:%M})."
            }
        )
    clash = _overlapping(
        patient=patient, start=start, end=end, exclude_id=exclude_id
    )
    if clash is not None:
        raise DRFValidationError(
            {
                "scheduled_start": "Scheduling conflict: this patient "
                f"already has an appointment overlapping this time "
                f"({clash.scheduled_start:%H:%M}–"
                f"{clash.scheduled_end:%H:%M})."
            }
        )


def create_appointment(*, user, data):
    """Book an appointment (US1, FR-001–FR-004). ``data`` is the
    serializer-validated payload. Returns the appointment."""
    patient = data["patient"]
    provider = data["provider"]
    visit_type = data["visit_type"]
    department = data.get("department")
    start = data["scheduled_start"]
    duration = data.get("duration_minutes") or DEFAULT_DURATION_MINUTES
    _validate_slot_and_duration(start=start, duration_minutes=duration)
    end = start + timedelta(minutes=duration)
    with transaction.atomic():
        # Lock the provider and patient rows so two concurrent bookings
        # for the same slot serialise instead of both passing the check.
        provider = StaffProfile.objects.select_for_update().get(pk=provider.pk)
        patient = Patient.objects.select_for_update().get(pk=patient.pk)
        department = _validate_references(
            patient=patient,
            provider=provider,
            visit_type=visit_type,
            department=department,
        )
        _check_conflicts(provider=provider, patient=patient, start=start, end=end)
        appointment = Appointment(
            patient=patient,
            provider=provider,
            department=department,
            visit_type=visit_type,
            scheduled_start=start,
            duration_minutes=duration,
            notes=data.get("notes", ""),
            created_by=user,
        )
        appointment.save()
        record_event(
            actor=user,
            action="appointment.create",
            target=appointment,
            metadata={
                "patient_mrn": patient.mrn,
                "provider": provider.staff_id,
                "scheduled_start": start.isoformat(),
            },
        )
        return appointment


SCHEDULING_FIELDS = (
    "patient",
    "provider",
    "visit_type",
    "department",
    "scheduled_start",
    "duration_minutes",
    "scheduled_end",
)


def update_appointment(*, user, appointment, changes):
    """Reschedule / edit an appointment (US3, FR-006).

    Scheduling fields change only while Scheduled (US3-4); on an Arrived
    appointment only ``notes`` may change (judgement call #5); terminal
    states refuse every change. A reschedule re-checks the past rule,
    the slot grid, the reference rules, and conflicts (excluding itself).
    """
    wants_schedule_change = any(field in changes for field in SCHEDULING_FIELDS)
    if appointment.status in (
        Appointment.Status.COMPLETED,
        Appointment.Status.CANCELLED,
        Appointment.Status.NO_SHOW,
    ):
        raise DRFValidationError(
            "This appointment is closed and cannot be changed."
        )
    if wants_schedule_change and appointment.status != Appointment.Status.SCHEDULED:
        raise DRFValidationError(
            "Only Scheduled appointments can be rescheduled."
        )
    if not changes:
        return appointment

    patient = changes.get("patient", appointment.patient)
    provider = changes.get("provider", appointment.provider)
    visit_type = changes.get("visit_type", appointment.visit_type)
    department = changes.get("department", appointment.department)
    start = changes.get("scheduled_start", appointment.scheduled_start)
    duration = changes.get("duration_minutes", appointment.duration_minutes)
    if "scheduled_end" in changes and "duration_minutes" not in changes:
        duration = int(
            (changes["scheduled_end"] - start).total_seconds() // 60
        )
    if not wants_schedule_change:
        appointment.notes = changes.get("notes", appointment.notes)
        appointment.save(update_fields=["notes", "updated_at"])
        return appointment

    _validate_slot_and_duration(start=start, duration_minutes=duration)
    end = start + timedelta(minutes=duration)
    old_start = appointment.scheduled_start
    with transaction.atomic():
        provider = StaffProfile.objects.select_for_update().get(pk=provider.pk)
        patient = Patient.objects.select_for_update().get(pk=patient.pk)
        department = _validate_references(
            patient=patient,
            provider=provider,
            visit_type=visit_type,
            department=department,
        )
        _check_conflicts(
            provider=provider,
            patient=patient,
            start=start,
            end=end,
            exclude_id=appointment.pk,
        )
        appointment.patient = patient
        appointment.provider = provider
        appointment.department = department
        appointment.visit_type = visit_type
        appointment.scheduled_start = start
        appointment.duration_minutes = duration
        appointment.notes = changes.get("notes", appointment.notes)
        appointment.save()
        record_event(
            actor=user,
            action="appointment.reschedule",
            target=appointment,
            metadata={
                "old_scheduled_start": old_start.isoformat(),
                "new_scheduled_start": start.isoformat(),
                "scheduled_start": start.isoformat(),
            },
        )
        return appointment


def _transition(*, user, appointment, to_status, reason=None, action, **extra):
    """Apply one allowed status transition (D-01), or refuse it."""
    allowed = ALLOWED_TRANSITIONS.get(appointment.status, set())
    if to_status not in allowed:
        raise DRFValidationError(
            f"Cannot move an appointment from {appointment.status} "
            f"to {to_status}."
        )
    from_status = extra.pop("from_status", appointment.status)
    appointment.status = to_status
    if reason is not None:
        appointment.status_reason = reason.strip()
    for field, value in extra.items():
        setattr(appointment, field, value)
    appointment.save()
    record_event(
        actor=user,
        action=action,
        target=appointment,
        metadata={"from": from_status, "to": to_status},
    )
    return appointment


def _require_reason(reason, action_name):
    if not (reason or "").strip():
        raise DRFValidationError(
            {"reason": f"A reason is required to {action_name} an appointment."}
        )
    return reason.strip()


def check_in_appointment(*, user, appointment):
    """Record arrival (US2, FR-008, D-11): Scheduled → Arrived, only
    inside the window 30 minutes before to 30 minutes after the start."""
    if appointment.status != Appointment.Status.SCHEDULED:
        raise DRFValidationError(
            f"Cannot check in an appointment with status {appointment.status}."
        )
    now = timezone.now()
    if not (
        appointment.scheduled_start - CHECK_IN_WINDOW
        <= now
        <= appointment.scheduled_start + CHECK_IN_WINDOW
    ):
        raise DRFValidationError(
            "Check-in is only allowed from 30 minutes before to 30 minutes "
            "after the appointment start."
        )
    return _transition(
        user=user,
        appointment=appointment,
        to_status=Appointment.Status.ARRIVED,
        action="appointment.check_in",
        from_status=Appointment.Status.SCHEDULED,
        arrived_at=now,
    )


def complete_appointment(*, user, appointment):
    """Mark an Arrived appointment Completed (US6-1, FR-009)."""
    return _transition(
        user=user,
        appointment=appointment,
        to_status=Appointment.Status.COMPLETED,
        action="appointment.complete",
        from_status=Appointment.Status.ARRIVED,
    )


def cancel_appointment(*, user, appointment, reason):
    """Cancel a Scheduled or Arrived appointment (US4, FR-007, D-05).
    A reason is mandatory; the slot is freed (US4-4)."""
    reason = _require_reason(reason, "cancel")
    return _transition(
        user=user,
        appointment=appointment,
        to_status=Appointment.Status.CANCELLED,
        reason=reason,
        action="appointment.cancel",
        from_status=appointment.status,
    )


def no_show_appointment(*, user, appointment, reason):
    """Mark a Scheduled appointment No-show (US6-2, FR-009, D-12).
    Manual only in v1; a reason is mandatory (api-contract §8)."""
    reason = _require_reason(reason, "mark no-show")
    return _transition(
        user=user,
        appointment=appointment,
        to_status=Appointment.Status.NO_SHOW,
        reason=reason,
        action="appointment.no_show",
        from_status=Appointment.Status.SCHEDULED,
    )


def repoint_appointments_for_merge(*, user, kept, losing):
    """Spec 004 D-15: when two patient records merge, the losing
    record's appointments re-point to the surviving record, with an
    audit event per appointment. Called from patients.services inside
    the merge transaction, so a refusal rolls the whole merge back.

    Refuses (judgement call #7) when re-pointing would double-book the
    survivor: the no-double-booking rule (FR-003/FR-004) outranks the
    merge, and the Admin must cancel one appointment first.
    """
    appointments = list(Appointment.objects.filter(patient=losing))
    for appointment in appointments:
        if appointment.status not in BLOCKING_STATUSES:
            continue
        clash = _overlapping(
            patient=kept,
            start=appointment.scheduled_start,
            end=appointment.scheduled_end,
        )
        if clash is not None:
            raise DRFValidationError(
                {
                    "losing_patient_id": "This merge cannot proceed: the "
                    "losing record has an appointment "
                    f"({appointment.scheduled_start:%Y-%m-%d %H:%M}) that "
                    "would overlap an appointment of the surviving record. "
                    "Cancel one of them first."
                }
            )
    for appointment in appointments:
        appointment.patient = kept
        appointment.save(update_fields=["patient", "updated_at"])
        record_event(
            actor=user,
            action="appointment.repointed",
            target=appointment,
            metadata={
                "kept_mrn": kept.mrn,
                "archived_mrn": losing.mrn,
            },
        )
    return appointments
