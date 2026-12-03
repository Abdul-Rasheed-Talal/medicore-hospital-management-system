"""M4-T06 review probes (Spec 004): points the T03 backend suite and
the T05 gap tests left unexercised, verified by exercising the code.

Each test pins one Spec 004 item or judgement call that had no
covering test yet. All probes are expected to pass against existing
behaviour — a failure here is a real gap to fix test-first, not a
missing test.

- An Arrived appointment still blocks its slot (judgement call #1:
  only Scheduled / Arrived block); a Completed or No-show one does
  not (the slot is freed, like a Cancelled one — US4-4).
- An active non-doctor provider cannot be booked (US1-8 / FR-002:
  the provider must be an Active Doctor, not just active staff).
- A merge re-points a Cancelled appointment too (D-15: appointments
  belong to the person, including closed ones).
- A provider / visit type deactivated after booking keeps its link
  on the existing appointment (Spec 004 edge cases); a reschedule
  with the deactivated provider is refused (judgement call #18: any
  schedule change re-validates the references, so moving an
  appointment is treated as a new booking for that provider — the
  owner may still decide otherwise).
- The reschedule audit event records the old and new times
  (US3-1 / SC-004: the audit must carry both, not just the fact
  that a reschedule happened).

Run with: backend/.venv/bin/python -m pytest appointments/tests/test_m4_t06_review.py
"""

import pytest
from django.contrib.auth import get_user_model
from django.core.management import call_command
from django.utils import timezone

from audit.models import AuditEvent
from organization.models import StaffProfile, VisitType

from .test_m4_t03_appointments import (
    _book,
    _book_ok,
    _parse,
    _register_patient,
    _setup,
    _slot,
    admin_client,
    receptionist_client,
)
from .test_m4_t05_gaps import _orm_appointment

User = get_user_model()


@pytest.fixture(autouse=True)
def _seed_role_groups():
    """Groups must exist before assign_role can sync membership."""
    call_command("seed_roles")


# --- Judgement call #1: which statuses block a slot --------------------------


@pytest.mark.django_db
def test_arrived_appointment_still_blocks_its_slot():
    """D-03 / judgement #1: an Arrived appointment is still a live
    reservation — an overlapping booking for the same provider is
    refused, exactly as for a Scheduled one (US1-4)."""
    from appointments.models import Appointment

    client = receptionist_client()
    setup = _setup()
    _orm_appointment(setup, _slot(), status="Arrived")
    resp = _book(client, setup)
    assert resp.status_code == 400, resp.content
    assert Appointment.objects.count() == 1


@pytest.mark.django_db
def test_completed_appointment_does_not_block_its_slot():
    """Judgement #1: a Completed appointment is history, not a
    reservation — the same slot can be booked again (US4-4 analog)."""
    client = receptionist_client()
    setup = _setup()
    _orm_appointment(setup, _slot(), status="Completed")
    data = _book_ok(client, setup)
    assert data["status"] == "Scheduled"


@pytest.mark.django_db
def test_no_show_appointment_does_not_block_its_slot():
    """Judgement #1: a No-show appointment is history — the same slot
    can be booked again."""
    client = receptionist_client()
    setup = _setup()
    _orm_appointment(setup, _slot(), status="No-show")
    data = _book_ok(client, setup)
    assert data["status"] == "Scheduled"


# --- US1-8 / FR-002: the provider must be a Doctor ----------------------------


@pytest.mark.django_db
def test_active_non_doctor_provider_cannot_be_booked():
    """US1-8 / FR-002: the provider must be an Active Doctor — an
    active Nurse profile is not a bookable provider, even though the
    staff record itself is active."""
    admin = admin_client()
    setup = _setup(admin)
    nurse = admin.post(
        "/api/staff/",
        {
            "full_name": "Nurse Sara",
            "job_title": "Staff Nurse",
            "department": setup["department"]["id"],
            "role": "nurse",
        },
        content_type="application/json",
    ).json()
    client = receptionist_client()
    resp = _book(client, setup, provider=nurse["id"])
    assert resp.status_code == 400, resp.content
    from appointments.models import Appointment

    assert Appointment.objects.count() == 0


# --- D-15: merge re-points closed appointments too ----------------------------


@pytest.mark.django_db
def test_merge_repoints_a_cancelled_appointment_too():
    """D-15: appointments belong to the person, not the record — a
    Cancelled appointment of the losing record re-points to the
    survivor (still Cancelled, with an appointment.repointed audit
    event), it is not left behind on the merged record."""
    admin = admin_client()
    setup = _setup(admin)
    receptionist = receptionist_client()
    data = _book_ok(receptionist, setup)
    assert receptionist.post(
        f"/api/appointments/{data['id']}/cancel/",
        {"reason": "Patient called to cancel"},
        content_type="application/json",
    ).status_code == 200
    kept = _register_patient(receptionist)
    resp = admin.post(
        f"/api/patients/{kept['id']}/merge/",
        {"losing_patient_id": setup["patient"]["id"], "reason": "Same person"},
        content_type="application/json",
    )
    assert resp.status_code == 200, resp.content
    detail = receptionist.get(f"/api/appointments/{data['id']}/").json()
    assert detail["patient"]["mrn"] == kept["mrn"]
    assert detail["status"] == "Cancelled"
    assert AuditEvent.objects.filter(
        action="appointment.repointed",
        target_type="Appointment",
        target_id=str(data["id"]),
    ).exists()


# --- Edge cases: reference data deactivated after booking ---------------------


@pytest.mark.django_db
def test_provider_deactivated_after_booking_keeps_its_link():
    """Spec 004 edge case: an appointment booked for a provider who is
    later deactivated keeps its provider link — the detail still shows
    the provider. A reschedule is refused (judgement call #18: any
    schedule change re-validates the references, so moving the
    appointment counts as a new booking for that provider), while a
    notes-only edit still works."""
    admin = admin_client()
    setup = _setup(admin)
    receptionist = receptionist_client()
    data = _book_ok(receptionist, setup)
    staff = StaffProfile.objects.get(pk=setup["provider"]["id"])
    staff.status = StaffProfile.Status.INACTIVE
    staff.save()
    detail = receptionist.get(f"/api/appointments/{data['id']}/").json()
    assert detail["provider"]["staff_id"] == setup["provider"]["staff_id"]
    resp = receptionist.patch(
        f"/api/appointments/{data['id']}/",
        {"scheduled_start": _slot(days=2).isoformat()},
        content_type="application/json",
    )
    assert resp.status_code == 400, resp.content
    resp = receptionist.patch(
        f"/api/appointments/{data['id']}/",
        {"notes": "Call the patient to confirm."},
        content_type="application/json",
    )
    assert resp.status_code == 200, resp.content
    assert resp.json()["notes"] == "Call the patient to confirm."


@pytest.mark.django_db
def test_visit_type_deactivated_after_booking_keeps_its_link():
    """Spec 004 edge case: an appointment booked for a visit type that
    is later deactivated keeps its visit-type link on the detail."""
    admin = admin_client()
    setup = _setup(admin)
    receptionist = receptionist_client()
    data = _book_ok(receptionist, setup)
    visit_type = VisitType.objects.get(pk=setup["visit_type"]["id"])
    visit_type.is_active = False
    visit_type.save()
    detail = receptionist.get(f"/api/appointments/{data['id']}/").json()
    assert detail["visit_type"]["name"] == setup["visit_type"]["name"]


# --- US3-1 / SC-004: the reschedule audit carries both times ------------------


@pytest.mark.django_db
def test_reschedule_audit_event_records_old_and_new_start():
    """US3-1 / SC-004: the reschedule audit event must record the old
    and the new start times — not just that a reschedule happened —
    so the change is reviewable."""
    client = receptionist_client()
    setup = _setup()
    data = _book_ok(client, setup)
    new_start = _slot(days=2, hour=11)
    resp = client.patch(
        f"/api/appointments/{data['id']}/",
        {"scheduled_start": new_start.isoformat()},
        content_type="application/json",
    )
    assert resp.status_code == 200, resp.content
    event = AuditEvent.objects.filter(
        action="appointment.reschedule",
        target_type="Appointment",
        target_id=str(data["id"]),
    ).first()
    assert event is not None
    assert _parse(event.metadata["old_scheduled_start"]) == _parse(
        _slot().isoformat()
    )
    assert _parse(event.metadata["new_scheduled_start"]) == new_start
