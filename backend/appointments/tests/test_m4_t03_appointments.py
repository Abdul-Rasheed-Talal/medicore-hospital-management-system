"""Appointments backend (Spec 004, M4-T03): booking, conflict rules,
check-in window, status transitions, permissions, daily schedule.

Written test-first for M4-T03: each test covers one Spec 004 acceptance
scenario (User Stories 1–6, FR-001–FR-016, SC-001–SC-007) and must FAIL
before implementation — the appointments app and /api/appointments/
endpoints do not exist yet.

Run with: backend/.venv/bin/python -m pytest appointments/tests/test_m4_t03_appointments.py
"""

import uuid
from datetime import datetime, timedelta, timezone as dt_timezone

import pytest
from django.contrib.auth import get_user_model
from django.core.management import call_command
from django.test import Client
from django.utils import timezone

from audit.models import AuditEvent
from organization.models import Department, StaffProfile, VisitType
from patients.models import Patient

User = get_user_model()

STRONG_PASSWORD = "CorrectHorseBatteryStaple1"  # noqa: S105 - test fixture only


def make_user(username="staff1", password=STRONG_PASSWORD, role="receptionist", **kwargs):
    user = User.objects.create_user(username=username, password=password, role=role, **kwargs)
    user.assign_role(role)
    return user


@pytest.fixture(autouse=True)
def _seed_role_groups():
    """Groups must exist before assign_role can sync membership."""
    call_command("seed_roles")


def signed_in_client(username, role="receptionist"):
    """A client signed in via the API login, so session/CSRF behave as in prod.

    Idempotent: _setup() creates the same admin/receptionist users that
    tests also create, so an existing user is re-used, not re-created.
    """
    user, created = User.objects.get_or_create(
        username=username, defaults={"role": role}
    )
    if created:
        user.set_password(STRONG_PASSWORD)
        user.save()
        user.assign_role(role)
    client = Client()
    resp = client.post(
        "/api/auth/login/",
        {"username": username, "password": STRONG_PASSWORD},
        content_type="application/json",
    )
    assert resp.status_code == 200
    return client


def receptionist_client():
    return signed_in_client("reception1", role="receptionist")


def admin_client():
    return signed_in_client("admin1", role="admin")


def _parse(value):
    """Parse an API datetime string to an aware datetime (the API
    renders in Asia/Karachi; the test slots are UTC — same instant)."""
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def _slot(days=1, hour=10, minute=0):
    """A future slot aligned to :00/:30 (D-14), ``days`` ahead at hour:minute UTC."""
    day = timezone.now().date() + timedelta(days=days)
    return datetime(day.year, day.month, day.day, hour, minute, tzinfo=dt_timezone.utc)


def _setup(client=None):
    """Department + doctor provider + visit type + registered patient.

    Returns dict with the ids. ``client`` must be an Admin client for the
    reference-data creates; the patient is registered by a Receptionist.
    """
    admin = client or admin_client()
    dept = admin.post(
        "/api/departments/", {"name": "Outpatient", "code": "OPD"},
        content_type="application/json",
    ).json()
    provider = admin.post(
        "/api/staff/",
        {
            "full_name": "Dr Ayesha Khan",
            "job_title": "Consultant Physician",
            "department": dept["id"],
            "role": "doctor",
        },
        content_type="application/json",
    ).json()
    visit_type = admin.post(
        "/api/visit-types/", {"name": "First visit"},
        content_type="application/json",
    ).json()
    receptionist = receptionist_client()
    patient = receptionist.post(
        "/api/patients/",
        {
            "full_name": "Ahmed Raza",
            "date_of_birth": "1990-05-14",
            "sex": "Male",
            "phone": "+923001234567",
            "national_id": "35202-1234567-1",
        },
        content_type="application/json",
    )
    assert patient.status_code == 201, patient.content
    return {
        "department": dept,
        "provider": provider,
        "visit_type": visit_type,
        "patient": patient.json(),
    }


def _book(client, setup, **overrides):
    payload = {
        "patient": setup["patient"]["id"],
        "provider": setup["provider"]["id"],
        "visit_type": setup["visit_type"]["id"],
        "scheduled_start": _slot().isoformat(),
    }
    payload.update(overrides)
    return client.post("/api/appointments/", payload, content_type="application/json")


def _book_ok(client, setup, **overrides):
    resp = _book(client, setup, **overrides)
    assert resp.status_code == 201, resp.content
    return resp.json()


def _register_patient(client, **overrides):
    payload = {
        "full_name": "Bilal Ahmed",
        "date_of_birth": "1988-03-02",
        "sex": "Male",
        "phone": "+923001234569",
        "national_id": "35202-7654321-2",
    }
    payload.update(overrides)
    resp = client.post("/api/patients/", payload, content_type="application/json")
    assert resp.status_code == 201, resp.content
    return resp.json()


def _link_user_to_profile(admin, staff_id, username, role):
    """Create a sign-in user and link it to an existing staff profile,
    so 'own appointments' can be exercised for that role."""
    user = make_user(username=username, role=role)
    resp = admin.patch(
        f"/api/staff/{staff_id}/",
        {"user": str(user.pk)},
        content_type="application/json",
    )
    assert resp.status_code == 200, resp.content
    client = Client()
    resp = client.post(
        "/api/auth/login/",
        {"username": username, "password": STRONG_PASSWORD},
        content_type="application/json",
    )
    assert resp.status_code == 200
    return client


# --- User Story 1: create an appointment ------------------------------------


@pytest.mark.django_db
def test_receptionist_books_appointment_and_sees_it_in_schedule():
    """US1-1 / FR-001 / SC-001: 201, status Scheduled, default 30 min,
    end = start + 30, audit event, appears in the provider's day."""
    client = receptionist_client()
    setup = _setup()
    data = _book_ok(client, setup)
    assert data["status"] == "Scheduled"
    assert data["duration_minutes"] == 30
    assert _parse(data["scheduled_start"]) == _slot()
    assert _parse(data["scheduled_end"]) == _slot() + timedelta(minutes=30)
    assert data["patient"]["mrn"] == setup["patient"]["mrn"]
    assert data["provider"]["staff_id"] == setup["provider"]["staff_id"]
    assert data["department"]["code"] == "OPD"
    assert data["created_by"] == "reception1"
    assert AuditEvent.objects.filter(
        action="appointment.create",
        target_type="Appointment",
        target_id=str(data["id"]),
    ).exists()
    resp = client.get(f"/api/appointments/?provider={setup['provider']['id']}")
    assert resp.status_code == 200
    assert resp.json()["count"] == 1


@pytest.mark.django_db
def test_admin_can_book_appointment():
    """FR-001: Admin may book too."""
    client = admin_client()
    setup = _setup(client)
    assert _book(client, setup).status_code == 201


@pytest.mark.django_db
def test_missing_required_field_returns_field_error():
    """US1-2 / FR-002: no record created; the missing field is named."""
    client = receptionist_client()
    setup = _setup()
    from appointments.models import Appointment

    for missing in ("patient", "provider", "visit_type", "scheduled_start"):
        payload = {
            "patient": setup["patient"]["id"],
            "provider": setup["provider"]["id"],
            "visit_type": setup["visit_type"]["id"],
            "scheduled_start": _slot().isoformat(),
        }
        del payload[missing]
        resp = client.post("/api/appointments/", payload, content_type="application/json")
        assert resp.status_code == 400, (missing, resp.content)
        assert missing in resp.json(), resp.json()
    assert Appointment.objects.count() == 0


@pytest.mark.django_db
def test_booking_in_the_past_is_refused():
    """US1-3 / FR-002: a past start is a business-rule error, no record."""
    client = receptionist_client()
    setup = _setup()
    from appointments.models import Appointment

    resp = _book(client, setup, scheduled_start=_slot(days=-1).isoformat())
    assert resp.status_code == 400, resp.content
    assert Appointment.objects.count() == 0


@pytest.mark.django_db
def test_start_must_align_to_30_minute_slots():
    """D-14: starts at :00/:30 only; 10:15 is refused."""
    client = receptionist_client()
    setup = _setup()
    from appointments.models import Appointment

    resp = _book(client, setup, scheduled_start=_slot(minute=15).isoformat())
    assert resp.status_code == 400, resp.content
    assert Appointment.objects.count() == 0
    resp = _book(client, setup, scheduled_start=_slot(minute=30).isoformat())
    assert resp.status_code == 201, resp.content


@pytest.mark.django_db
def test_duration_defaults_30_and_is_editable_per_appointment():
    """D-09: 30-minute default; a 60-minute booking tiles to 11:00."""
    client = receptionist_client()
    setup = _setup()
    data = _book_ok(client, setup, duration_minutes=60)
    assert data["duration_minutes"] == 60
    assert _parse(data["scheduled_end"]) == _slot() + timedelta(minutes=60)


@pytest.mark.django_db
def test_duration_must_be_a_positive_multiple_of_30():
    """D-09/D-14: durations tile onto the 30-minute grid; 45 is refused."""
    client = receptionist_client()
    setup = _setup()
    from appointments.models import Appointment

    for bad in (0, -30, 45, 20):
        resp = _book(client, setup, duration_minutes=bad)
        assert resp.status_code == 400, (bad, resp.content)
    assert Appointment.objects.count() == 0


@pytest.mark.django_db
def test_overlapping_provider_booking_is_refused():
    """US1-4 / FR-003 / SC-002: same provider, overlapping interval → 409-style 400."""
    client = receptionist_client()
    setup = _setup()
    from appointments.models import Appointment

    _book_ok(client, setup, duration_minutes=60)  # 10:00–11:00
    resp = _book(client, setup, scheduled_start=_slot(minute=30).isoformat())
    assert resp.status_code == 400, resp.content
    assert "conflict" in resp.content.decode().lower()
    assert Appointment.objects.count() == 1


@pytest.mark.django_db
def test_back_to_back_appointments_do_not_conflict():
    """D-03: end == next start is not an overlap — the day tiles cleanly."""
    client = receptionist_client()
    setup = _setup()
    _book_ok(client, setup)  # 10:00–10:30
    resp = _book(client, setup, scheduled_start=_slot(minute=30).isoformat())
    assert resp.status_code == 201, resp.content


@pytest.mark.django_db
def test_overlapping_patient_booking_is_refused():
    """US1-5 / FR-004: same patient, different provider, same time → refused."""
    admin = admin_client()
    setup = _setup(admin)
    provider2 = admin.post(
        "/api/staff/",
        {
            "full_name": "Dr Bilal Hussain",
            "job_title": "Consultant Physician",
            "department": setup["department"]["id"],
            "role": "doctor",
        },
        content_type="application/json",
    ).json()
    client = receptionist_client()
    _book_ok(client, setup)
    resp = _book(client, setup, provider=provider2["id"])
    assert resp.status_code == 400, resp.content
    assert "conflict" in resp.content.decode().lower()


@pytest.mark.django_db
def test_unregistered_person_cannot_be_booked():
    """US1-6 / FR-011: a random patient id is a field error, no record."""
    client = receptionist_client()
    setup = _setup()
    from appointments.models import Appointment

    resp = _book(client, setup, patient=str(uuid.uuid4()))
    assert resp.status_code == 400, resp.content
    assert Appointment.objects.count() == 0


@pytest.mark.django_db
def test_inactive_merged_or_archived_patient_cannot_be_booked():
    """US1-7: only Active patients can be booked."""
    client = receptionist_client()
    setup = _setup()
    from appointments.models import Appointment

    patient_id = setup["patient"]["id"]
    resp = client.post(
        f"/api/patients/{patient_id}/status/",
        {"status": "Inactive", "reason": "Moved away"},
        content_type="application/json",
    )
    assert resp.status_code == 200, resp.content
    resp = _book(client, setup)
    assert resp.status_code == 400, resp.content
    assert Appointment.objects.count() == 0


@pytest.mark.django_db
def test_inactive_provider_or_visit_type_cannot_be_booked():
    """US1-8: inactive reference data cannot be used for new records."""
    admin = admin_client()
    setup = _setup(admin)
    from appointments.models import Appointment

    staff = StaffProfile.objects.get(pk=setup["provider"]["id"])
    staff.status = StaffProfile.Status.INACTIVE
    staff.save()
    client = receptionist_client()
    resp = _book(client, setup)
    assert resp.status_code == 400, resp.content
    staff.status = StaffProfile.Status.ACTIVE
    staff.save()
    visit_type = VisitType.objects.get(pk=setup["visit_type"]["id"])
    visit_type.is_active = False
    visit_type.save()
    resp = _book(client, setup)
    assert resp.status_code == 400, resp.content
    assert Appointment.objects.count() == 0


@pytest.mark.django_db
def test_department_is_derived_from_provider_and_mismatch_is_refused():
    """Spec 004 data fields: department is derived from the provider."""
    admin = admin_client()
    setup = _setup(admin)
    other_dept = admin.post(
        "/api/departments/", {"name": "Cardiology", "code": "CARD"},
        content_type="application/json",
    ).json()
    client = receptionist_client()
    data = _book_ok(client, setup)  # no department sent → derived OPD
    assert data["department"]["code"] == "OPD"
    resp = _book(
        client, setup,
        department=other_dept["id"],
        scheduled_start=_slot(minute=30).isoformat(),
    )
    assert resp.status_code == 400, resp.content


# --- User Story 2: check-in ---------------------------------------------------


@pytest.mark.django_db
def test_check_in_within_window_marks_arrived():
    """US2-1 / FR-008 / SC-004: Scheduled → Arrived, arrived_at set, audited."""
    client = receptionist_client()
    setup = _setup()
    # Next aligned slot is at most 30 minutes away, so now is inside
    # the ±30 minute window (D-11).
    now = timezone.now()
    start = now.replace(second=0, microsecond=0)
    if start.minute < 30:
        start = start.replace(minute=30)
    else:
        start = (start + timedelta(hours=1)).replace(minute=0)
    if start <= now:
        start += timedelta(minutes=30)
    data = _book_ok(client, setup, scheduled_start=start.isoformat())
    resp = client.post(
        f"/api/appointments/{data['id']}/check-in/", {}, content_type="application/json"
    )
    assert resp.status_code == 200, resp.content
    assert resp.json()["status"] == "Arrived"
    assert resp.json()["arrived_at"]
    assert AuditEvent.objects.filter(
        action="appointment.check_in",
        target_type="Appointment",
        target_id=str(data["id"]),
    ).exists()


@pytest.mark.django_db
def test_check_in_too_early_is_refused():
    """D-11: more than 30 minutes before start — refused."""
    client = receptionist_client()
    setup = _setup()
    data = _book_ok(client, setup)  # tomorrow 10:00
    resp = client.post(
        f"/api/appointments/{data['id']}/check-in/", {}, content_type="application/json"
    )
    assert resp.status_code == 400, resp.content


@pytest.mark.django_db
def test_check_in_too_late_is_refused():
    """D-11: more than 30 minutes after start — refused (rebook instead)."""
    from appointments.models import Appointment

    client = receptionist_client()
    setup = _setup()
    appt = Appointment.objects.create(
        patient_id=setup["patient"]["id"],
        provider_id=setup["provider"]["id"],
        department_id=setup["department"]["id"],
        visit_type_id=setup["visit_type"]["id"],
        scheduled_start=timezone.now() - timedelta(minutes=45),
        duration_minutes=30,
        created_by=User.objects.get(username="reception1"),
    )
    resp = client.post(
        f"/api/appointments/{appt.pk}/check-in/", {}, content_type="application/json"
    )
    assert resp.status_code == 400, resp.content
    appt.refresh_from_db()
    assert appt.status == Appointment.Status.SCHEDULED


@pytest.mark.django_db
def test_check_in_cancelled_or_completed_is_refused():
    """US2-2: the transition table forbids check-in from terminal states."""
    client = receptionist_client()
    setup = _setup()
    data = _book_ok(client, setup)
    resp = client.post(
        f"/api/appointments/{data['id']}/cancel/",
        {"reason": "Patient called to cancel"},
        content_type="application/json",
    )
    assert resp.status_code == 200, resp.content
    resp = client.post(
        f"/api/appointments/{data['id']}/check-in/", {}, content_type="application/json"
    )
    assert resp.status_code == 400, resp.content


@pytest.mark.django_db
def test_double_check_in_is_refused():
    """US2-3: already Arrived — no duplicate check-in."""
    client = receptionist_client()
    setup = _setup()
    now = timezone.now()
    start = now.replace(second=0, microsecond=0)
    if start.minute < 30:
        start = start.replace(minute=30)
    else:
        start = (start + timedelta(hours=1)).replace(minute=0)
    if start <= now:
        start += timedelta(minutes=30)
    data = _book_ok(client, setup, scheduled_start=start.isoformat())
    assert client.post(
        f"/api/appointments/{data['id']}/check-in/", {}, content_type="application/json"
    ).status_code == 200
    resp = client.post(
        f"/api/appointments/{data['id']}/check-in/", {}, content_type="application/json"
    )
    assert resp.status_code == 400, resp.content


# --- User Story 3: reschedule -------------------------------------------------


@pytest.mark.django_db
def test_reschedule_keeps_identity_and_audits_old_and_new_times():
    """US3-1 / FR-006 / SC-004: PATCH moves the slot, status stays Scheduled."""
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
    assert resp.json()["id"] == data["id"]
    assert resp.json()["status"] == "Scheduled"
    assert _parse(resp.json()["scheduled_start"]) == new_start
    event = AuditEvent.objects.filter(
        action="appointment.reschedule",
        target_type="Appointment",
        target_id=str(data["id"]),
    ).first()
    assert event is not None
    assert "scheduled_start" in str(event.metadata)


@pytest.mark.django_db
def test_reschedule_to_conflicting_slot_is_refused_and_original_kept():
    """US3-2: conflict re-checked on reschedule; the original time stands."""
    client = receptionist_client()
    setup = _setup()
    first = _book_ok(client, setup)
    second = _book_ok(client, setup, scheduled_start=_slot(minute=30).isoformat())
    resp = client.patch(
        f"/api/appointments/{second['id']}/",
        {"scheduled_start": _slot().isoformat()},
        content_type="application/json",
    )
    assert resp.status_code == 400, resp.content
    # The refused reschedule leaves the original time unchanged.
    kept = client.get(f"/api/appointments/{second['id']}/").json()
    assert _parse(kept["scheduled_start"]) == _slot(minute=30)


@pytest.mark.django_db
def test_reschedule_to_past_is_refused():
    """US3-3: the past-date rule applies to rescheduling too."""
    client = receptionist_client()
    setup = _setup()
    data = _book_ok(client, setup)
    resp = client.patch(
        f"/api/appointments/{data['id']}/",
        {"scheduled_start": _slot(days=-1).isoformat()},
        content_type="application/json",
    )
    assert resp.status_code == 400, resp.content


@pytest.mark.django_db
def test_only_scheduled_appointments_can_be_rescheduled():
    """US3-4: Arrived / terminal states cannot be rescheduled."""
    from appointments.models import Appointment

    client = receptionist_client()
    setup = _setup()
    appt = Appointment.objects.create(
        patient_id=setup["patient"]["id"],
        provider_id=setup["provider"]["id"],
        department_id=setup["department"]["id"],
        visit_type_id=setup["visit_type"]["id"],
        scheduled_start=timezone.now() - timedelta(minutes=10),
        duration_minutes=30,
        status=Appointment.Status.ARRIVED,
        created_by=User.objects.get(username="reception1"),
    )
    resp = client.patch(
        f"/api/appointments/{appt.pk}/",
        {"scheduled_start": _slot(days=2).isoformat()},
        content_type="application/json",
    )
    assert resp.status_code == 400, resp.content


# --- User Story 4: cancel -----------------------------------------------------


@pytest.mark.django_db
def test_cancel_with_reason_frees_the_slot_and_is_audited():
    """US4-1 / FR-007 / SC-004: status Cancelled, reason kept, audited."""
    client = receptionist_client()
    setup = _setup()
    data = _book_ok(client, setup)
    resp = client.post(
        f"/api/appointments/{data['id']}/cancel/",
        {"reason": "Patient called to cancel"},
        content_type="application/json",
    )
    assert resp.status_code == 200, resp.content
    assert resp.json()["status"] == "Cancelled"
    assert resp.json()["status_reason"] == "Patient called to cancel"
    assert AuditEvent.objects.filter(
        action="appointment.cancel",
        target_type="Appointment",
        target_id=str(data["id"]),
    ).exists()


@pytest.mark.django_db
def test_cancel_without_reason_is_refused():
    """US4-2 / D-05: a reason is required to cancel."""
    client = receptionist_client()
    setup = _setup()
    data = _book_ok(client, setup)
    resp = client.post(
        f"/api/appointments/{data['id']}/cancel/", {}, content_type="application/json"
    )
    assert resp.status_code == 400, resp.content


@pytest.mark.django_db
def test_double_cancel_is_refused():
    """US4-3: already Cancelled — terminal."""
    client = receptionist_client()
    setup = _setup()
    data = _book_ok(client, setup)
    assert client.post(
        f"/api/appointments/{data['id']}/cancel/",
        {"reason": "Called to cancel"},
        content_type="application/json",
    ).status_code == 200
    resp = client.post(
        f"/api/appointments/{data['id']}/cancel/",
        {"reason": "Again"},
        content_type="application/json",
    )
    assert resp.status_code == 400, resp.content


@pytest.mark.django_db
def test_cancelled_slot_can_be_rebooked():
    """US4-4: a cancelled appointment does not block the slot."""
    client = receptionist_client()
    setup = _setup()
    data = _book_ok(client, setup)
    assert client.post(
        f"/api/appointments/{data['id']}/cancel/",
        {"reason": "Called to cancel"},
        content_type="application/json",
    ).status_code == 200
    resp = _book(client, setup)
    assert resp.status_code == 201, resp.content


@pytest.mark.django_db
def test_arrived_appointment_can_be_cancelled():
    """US4-5: Arrived → Cancelled with a reason (visit will not proceed)."""
    from appointments.models import Appointment

    client = receptionist_client()
    setup = _setup()
    appt = Appointment.objects.create(
        patient_id=setup["patient"]["id"],
        provider_id=setup["provider"]["id"],
        department_id=setup["department"]["id"],
        visit_type_id=setup["visit_type"]["id"],
        scheduled_start=timezone.now() - timedelta(minutes=10),
        duration_minutes=30,
        status=Appointment.Status.ARRIVED,
        created_by=User.objects.get(username="reception1"),
    )
    resp = client.post(
        f"/api/appointments/{appt.pk}/cancel/",
        {"reason": "Patient left before being seen"},
        content_type="application/json",
    )
    assert resp.status_code == 200, resp.content
    assert resp.json()["status"] == "Cancelled"


# --- User Story 5: daily schedule ---------------------------------------------


@pytest.mark.django_db
def test_daily_schedule_lists_in_time_order_with_filters():
    """US5-1/2 / FR-010: ?date= filters the day; ?provider= / ?department=
    narrow it; default ordering is scheduled_start."""
    client = receptionist_client()
    setup = _setup()
    _book_ok(client, setup, scheduled_start=_slot(hour=11).isoformat())
    _book_ok(client, setup, scheduled_start=_slot(hour=9).isoformat())
    _book_ok(client, setup, scheduled_start=_slot(days=2, hour=10).isoformat())
    day = (timezone.now().date() + timedelta(days=1)).isoformat()
    resp = client.get(f"/api/appointments/?date={day}")
    assert resp.status_code == 200, resp.content
    data = resp.json()
    assert data["count"] == 2
    starts = [row["scheduled_start"] for row in data["results"]]
    assert starts == sorted(starts)
    resp = client.get(f"/api/appointments/?date={day}&provider={setup['provider']['id']}")
    assert resp.json()["count"] == 2
    resp = client.get(f"/api/appointments/?date={day}&department={setup['department']['id']}")
    assert resp.json()["count"] == 2
    resp = client.get("/api/appointments/?provider=999999")
    assert resp.status_code == 200
    assert resp.json()["count"] == 0


@pytest.mark.django_db
def test_schedule_search_by_mrn_or_name():
    """US5-3 / FR-010: ?search= finds appointments by patient MRN or name."""
    client = receptionist_client()
    setup = _setup()
    _book_ok(client, setup)
    resp = client.get(f"/api/appointments/?search={setup['patient']['mrn']}")
    assert resp.status_code == 200
    assert resp.json()["count"] == 1
    resp = client.get("/api/appointments/?search=Ahmed")
    assert resp.json()["count"] == 1
    resp = client.get("/api/appointments/?search=Nobody")
    assert resp.json()["count"] == 0


@pytest.mark.django_db
def test_schedule_never_exposes_national_id():
    """FR-016 / Spec 001 privacy: schedule rows carry name + MRN only."""
    client = receptionist_client()
    setup = _setup()
    _book_ok(client, setup)
    resp = client.get("/api/appointments/")
    row = resp.json()["results"][0]
    assert "national_id" not in str(row)
    assert "national_id_hash" not in str(row)
    assert row["patient"]["full_name"] == "Ahmed Raza"
    assert row["patient"]["mrn"] == setup["patient"]["mrn"]


# --- User Story 6: complete / no-show -----------------------------------------


def _arrived_appointment(client, setup):
    """An Arrived appointment, built via the ORM (its start is in the
    recent past, so the API's past-date rule would refuse to create it)."""
    from appointments.models import Appointment

    return Appointment.objects.create(
        patient_id=setup["patient"]["id"],
        provider_id=setup["provider"]["id"],
        department_id=setup["department"]["id"],
        visit_type_id=setup["visit_type"]["id"],
        scheduled_start=timezone.now() - timedelta(minutes=10),
        duration_minutes=30,
        status=Appointment.Status.ARRIVED,
        created_by=User.objects.get(username="reception1"),
    )


@pytest.mark.django_db
def test_arrived_can_be_marked_completed_with_audit():
    """US6-1 / FR-009: Arrived → Completed, audited."""
    client = receptionist_client()
    setup = _setup()
    appt = _arrived_appointment(client, setup)
    resp = client.post(
        f"/api/appointments/{appt.pk}/complete/", {}, content_type="application/json"
    )
    assert resp.status_code == 200, resp.content
    assert resp.json()["status"] == "Completed"
    assert AuditEvent.objects.filter(
        action="appointment.complete",
        target_type="Appointment",
        target_id=str(appt.pk),
    ).exists()


@pytest.mark.django_db
def test_scheduled_cannot_be_completed_directly():
    """Transition table: Scheduled → Completed is not allowed."""
    client = receptionist_client()
    setup = _setup()
    data = _book_ok(client, setup)
    resp = client.post(
        f"/api/appointments/{data['id']}/complete/", {}, content_type="application/json"
    )
    assert resp.status_code == 400, resp.content


@pytest.mark.django_db
def test_no_show_marks_scheduled_and_is_audited():
    """US6-2 / FR-009 / D-12: manual No-show, audited."""
    from appointments.models import Appointment

    client = receptionist_client()
    setup = _setup()
    appt = Appointment.objects.create(
        patient_id=setup["patient"]["id"],
        provider_id=setup["provider"]["id"],
        department_id=setup["department"]["id"],
        visit_type_id=setup["visit_type"]["id"],
        scheduled_start=timezone.now() - timedelta(hours=2),
        duration_minutes=30,
        created_by=User.objects.get(username="reception1"),
    )
    resp = client.post(
        f"/api/appointments/{appt.pk}/no-show/",
        {"reason": "Patient did not arrive"},
        content_type="application/json",
    )
    assert resp.status_code == 200, resp.content
    assert resp.json()["status"] == "No-show"
    assert AuditEvent.objects.filter(
        action="appointment.no_show",
        target_type="Appointment",
        target_id=str(appt.pk),
    ).exists()


@pytest.mark.django_db
def test_no_show_without_reason_is_refused():
    """Api-contract §8: reason mandatory for No-show."""
    from appointments.models import Appointment

    client = receptionist_client()
    setup = _setup()
    appt = Appointment.objects.create(
        patient_id=setup["patient"]["id"],
        provider_id=setup["provider"]["id"],
        department_id=setup["department"]["id"],
        visit_type_id=setup["visit_type"]["id"],
        scheduled_start=timezone.now() - timedelta(hours=2),
        duration_minutes=30,
        created_by=User.objects.get(username="reception1"),
    )
    resp = client.post(
        f"/api/appointments/{appt.pk}/no-show/", {}, content_type="application/json"
    )
    assert resp.status_code == 400, resp.content


@pytest.mark.django_db
def test_arrived_cannot_be_marked_no_show():
    """Transition table: Arrived → No-show is not allowed (they arrived)."""
    client = receptionist_client()
    setup = _setup()
    appt = _arrived_appointment(client, setup)
    resp = client.post(
        f"/api/appointments/{appt.pk}/no-show/",
        {"reason": "Did not arrive"},
        content_type="application/json",
    )
    assert resp.status_code == 400, resp.content


@pytest.mark.django_db
def test_terminal_states_refuse_every_further_change():
    """US6-3 / SC-003: Completed / Cancelled / No-show accept no transition."""
    client = receptionist_client()
    setup = _setup()
    appt = _arrived_appointment(client, setup)
    assert client.post(
        f"/api/appointments/{appt.pk}/complete/", {}, content_type="application/json"
    ).status_code == 200
    for action, body in [
        ("check-in", {}),
        ("complete", {}),
        ("cancel", {"reason": "Too late"}),
        ("no-show", {"reason": "Too late"}),
    ]:
        resp = client.post(
            f"/api/appointments/{appt.pk}/{action}/",
            body,
            content_type="application/json",
        )
        assert resp.status_code == 400, (action, resp.content)
    resp = client.patch(
        f"/api/appointments/{appt.pk}/",
        {"notes": "edit after completion"},
        content_type="application/json",
    )
    assert resp.status_code == 400, resp.content


# --- Permissions (Spec 004 table) ----------------------------------------------


@pytest.mark.django_db
def test_doctor_cannot_create_reschedule_cancel_check_in_or_no_show():
    """D-10 / permissions table: booking is front-desk work in v1."""
    admin = admin_client()
    setup = _setup(admin)
    doctor = _link_user_to_profile(admin, setup["provider"]["id"], "doctor1", "doctor")
    data = _book_ok(receptionist_client(), setup)
    assert _book(doctor, setup).status_code == 403
    assert doctor.patch(
        f"/api/appointments/{data['id']}/",
        {"scheduled_start": _slot(days=2).isoformat()},
        content_type="application/json",
    ).status_code == 403
    assert doctor.post(
        f"/api/appointments/{data['id']}/cancel/",
        {"reason": "No"},
        content_type="application/json",
    ).status_code == 403
    assert doctor.post(
        f"/api/appointments/{data['id']}/check-in/", {}, content_type="application/json"
    ).status_code == 403
    assert doctor.post(
        f"/api/appointments/{data['id']}/no-show/",
        {"reason": "No"},
        content_type="application/json",
    ).status_code == 403


@pytest.mark.django_db
def test_doctor_sees_only_own_appointments_and_can_complete_them():
    """US5-4 / FR-009 / SC-005: Doctor sees own schedule; may complete
    own Arrived appointments; nothing of another provider's."""
    admin = admin_client()
    setup = _setup(admin)
    provider2 = admin.post(
        "/api/staff/",
        {
            "full_name": "Dr Bilal Hussain",
            "job_title": "Consultant Physician",
            "department": setup["department"]["id"],
            "role": "doctor",
        },
        content_type="application/json",
    ).json()
    doctor = _link_user_to_profile(admin, setup["provider"]["id"], "doctor1", "doctor")
    receptionist = receptionist_client()
    own = _book_ok(receptionist, setup)
    other = _book_ok(
        receptionist, setup,
        provider=provider2["id"],
        scheduled_start=_slot(minute=30).isoformat(),
        patient=_register_patient(receptionist)["id"],
    )
    resp = doctor.get("/api/appointments/")
    assert resp.status_code == 200
    assert resp.json()["count"] == 1
    assert resp.json()["results"][0]["id"] == own["id"]
    assert doctor.get(f"/api/appointments/{own['id']}/").status_code == 200
    assert doctor.get(f"/api/appointments/{other['id']}/").status_code == 403
    appt = _arrived_appointment(receptionist, setup)
    resp = doctor.post(
        f"/api/appointments/{appt.pk}/complete/", {}, content_type="application/json"
    )
    assert resp.status_code == 200, resp.content
    assert resp.json()["status"] == "Completed"


@pytest.mark.django_db
def test_doctor_cannot_complete_another_providers_appointment():
    """D-08: a Doctor acts only on their own appointments."""
    admin = admin_client()
    setup = _setup(admin)
    provider2 = admin.post(
        "/api/staff/",
        {
            "full_name": "Dr Bilal Hussain",
            "job_title": "Consultant Physician",
            "department": setup["department"]["id"],
            "role": "doctor",
        },
        content_type="application/json",
    ).json()
    doctor = _link_user_to_profile(admin, setup["provider"]["id"], "doctor1", "doctor")
    receptionist = receptionist_client()
    other = _book_ok(receptionist, setup, provider=provider2["id"])
    resp = doctor.post(
        f"/api/appointments/{other['id']}/complete/", {}, content_type="application/json"
    )
    assert resp.status_code == 403, resp.content


@pytest.mark.django_db
def test_nurse_sees_own_department_schedule_read_only():
    """Permissions table: Nurse views own department, read-only."""
    admin = admin_client()
    setup = _setup(admin)
    nurse_profile = admin.post(
        "/api/staff/",
        {
            "full_name": "Nurse Sara",
            "job_title": "Staff Nurse",
            "department": setup["department"]["id"],
            "role": "nurse",
        },
        content_type="application/json",
    ).json()
    nurse = _link_user_to_profile(admin, nurse_profile["id"], "nurse1", "nurse")
    other_dept = admin.post(
        "/api/departments/", {"name": "Cardiology", "code": "CARD"},
        content_type="application/json",
    ).json()
    provider2 = admin.post(
        "/api/staff/",
        {
            "full_name": "Dr Cardio",
            "job_title": "Cardiologist",
            "department": other_dept["id"],
            "role": "doctor",
        },
        content_type="application/json",
    ).json()
    receptionist = receptionist_client()
    own_dept = _book_ok(receptionist, setup)
    _book_ok(
        receptionist, setup,
        provider=provider2["id"],
        scheduled_start=_slot(minute=30).isoformat(),
        patient=_register_patient(receptionist)["id"],
    )
    resp = nurse.get("/api/appointments/")
    assert resp.status_code == 200, resp.content
    assert resp.json()["count"] == 1
    assert resp.json()["results"][0]["id"] == own_dept["id"]
    assert nurse.get(f"/api/appointments/{own_dept['id']}/").status_code == 200
    assert _book(nurse, setup).status_code == 403
    assert nurse.post(
        f"/api/appointments/{own_dept['id']}/check-in/", {}, content_type="application/json"
    ).status_code == 403


@pytest.mark.django_db
def test_lab_pharmacist_billing_have_no_appointment_access():
    """SC-005: no appointment workflow for these roles in v1."""
    client = receptionist_client()
    setup = _setup()
    data = _book_ok(client, setup)
    for role in ("lab_technician", "pharmacist", "billing"):
        other = signed_in_client(f"{role}1", role=role)
        assert other.get("/api/appointments/").status_code == 403, role
        assert other.get(f"/api/appointments/{data['id']}/").status_code == 403, role
        assert _book(other, setup).status_code == 403, role


@pytest.mark.django_db
def test_unauthenticated_access_denied_on_all_appointment_endpoints():
    """FR-012: 401/403 for anonymous requests on every appointment endpoint."""
    client = receptionist_client()
    setup = _setup()
    data = _book_ok(client, setup)
    anon = Client()
    for method, path in [
        ("get", "/api/appointments/"),
        ("post", "/api/appointments/"),
        ("get", f"/api/appointments/{data['id']}/"),
        ("patch", f"/api/appointments/{data['id']}/"),
        ("post", f"/api/appointments/{data['id']}/check-in/"),
        ("post", f"/api/appointments/{data['id']}/complete/"),
        ("post", f"/api/appointments/{data['id']}/cancel/"),
        ("post", f"/api/appointments/{data['id']}/no-show/"),
    ]:
        resp = getattr(anon, method)(path, content_type="application/json")
        assert resp.status_code in (401, 403), (method, path, resp.status_code)


# --- No hard delete (FR-014 / SC-006) -------------------------------------------


@pytest.mark.django_db
def test_no_delete_endpoint_appointments_are_never_hard_deleted():
    """D-04 / FR-014: DELETE is 405; cancelled records keep status + reason."""
    client = receptionist_client()
    setup = _setup()
    data = _book_ok(client, setup)
    assert client.delete(f"/api/appointments/{data['id']}/").status_code == 405
    assert client.post(
        f"/api/appointments/{data['id']}/cancel/",
        {"reason": "Patient called to cancel"},
        content_type="application/json",
    ).status_code == 200
    from appointments.models import Appointment

    kept = Appointment.objects.get(pk=data["id"])
    assert kept.status == Appointment.Status.CANCELLED
    assert kept.status_reason == "Patient called to cancel"


# --- D-15: patient merge re-points appointments ---------------------------------


@pytest.mark.django_db
def test_merge_repoints_losing_patients_appointments_with_audit():
    """D-15: the loser's appointments move to the survivor; audited."""
    from appointments.models import Appointment

    admin = admin_client()
    setup = _setup(admin)
    receptionist = receptionist_client()
    loser = _register_patient(receptionist)
    _book_ok(
        receptionist, setup,
        patient=loser["id"],
        scheduled_start=_slot(minute=30).isoformat(),
    )
    kept = setup["patient"]
    resp = admin.post(
        f"/api/patients/{kept['id']}/merge/",
        {"losing_patient_id": loser["id"], "reason": "Same person, duplicate record"},
        content_type="application/json",
    )
    assert resp.status_code == 200, resp.content
    appt = Appointment.objects.get()
    assert str(appt.patient_id) == kept["id"]
    assert AuditEvent.objects.filter(
        action="appointment.repointed",
        target_type="Appointment",
        target_id=str(appt.pk),
    ).exists()
    assert AuditEvent.objects.filter(
        action="patient.merge",
        target_type="Patient",
        target_id=kept["id"],
    ).exists()


@pytest.mark.django_db
def test_merge_refused_when_repointing_would_double_book_the_survivor():
    """D-15 judgement: re-pointing must not break the no-double-booking
    rule — the merge is refused and both records stand."""
    admin = admin_client()
    setup = _setup(admin)
    receptionist = receptionist_client()
    loser = _register_patient(receptionist)
    # Loser holds two appointments: one at 10:30 (no clash with the
    # kept patient's 10:00) and one at 10:00 with a different provider
    # (no clash while it belongs to the loser).
    _book_ok(
        receptionist, setup,
        patient=loser["id"],
        scheduled_start=_slot(minute=30).isoformat(),
    )
    provider2 = admin.post(
        "/api/staff/",
        {
            "full_name": "Dr Bilal Hussain",
            "job_title": "Consultant Physician",
            "department": setup["department"]["id"],
            "role": "doctor",
        },
        content_type="application/json",
    ).json()
    _book_ok(
        receptionist, setup,
        patient=loser["id"],
        provider=provider2["id"],
        scheduled_start=_slot().isoformat(),
    )
    _book_ok(receptionist, setup)  # kept patient, tomorrow 10:00
    kept = setup["patient"]
    resp = admin.post(
        f"/api/patients/{kept['id']}/merge/",
        {"losing_patient_id": loser["id"], "reason": "Same person"},
        content_type="application/json",
    )
    assert resp.status_code == 400, resp.content
    assert Patient.objects.get(pk=loser["id"]).status == Patient.Status.ACTIVE
    from appointments.models import Appointment

    # Nothing was re-pointed: both of the loser's appointments stay put.
    assert Appointment.objects.filter(patient_id=loser["id"]).count() == 2


# --- Deferred from M2-T06: referenced-record deletion refusal -------------------


@pytest.mark.django_db
def test_visit_type_with_appointments_cannot_be_deleted():
    """Spec 003 US4 scenario 2 (deferred to M4): a visit type in use
    cannot be deleted; an unused one can."""
    admin = admin_client()
    setup = _setup(admin)
    _book_ok(receptionist_client(), setup)
    resp = admin.delete(f"/api/visit-types/{setup['visit_type']['id']}/")
    assert resp.status_code == 400, resp.content
    assert VisitType.objects.filter(pk=setup["visit_type"]["id"]).exists()
    other = admin.post(
        "/api/visit-types/", {"name": "Follow-up"},
        content_type="application/json",
    ).json()
    resp = admin.delete(f"/api/visit-types/{other['id']}/")
    assert resp.status_code == 204, resp.content


@pytest.mark.django_db
def test_department_with_appointments_cannot_be_deleted():
    """Spec 003 FR-005, same rule applied to departments: a department
    with appointments cannot be deleted (deactivate instead)."""
    admin = admin_client()
    setup = _setup(admin)
    _book_ok(receptionist_client(), setup)
    resp = admin.delete(f"/api/departments/{setup['department']['id']}/")
    assert resp.status_code == 400, resp.content
    assert Department.objects.filter(pk=setup["department"]["id"]).exists()


@pytest.mark.django_db
def test_service_deletion_is_unaffected_by_appointments():
    """Spec 003 US4 scenario 2, services: appointments link visit types,
    not services, so no appointment can block a service deletion in v1."""
    admin = admin_client()
    setup = _setup(admin)
    _book_ok(receptionist_client(), setup)
    category = admin.post(
        "/api/service-categories/", {"name": "Consultation"},
        content_type="application/json",
    ).json()
    service = admin.post(
        "/api/services/",
        {
            "name": "General consultation",
            "code": "CONS-GEN",
            "category": category["id"],
            "department": setup["department"]["id"],
        },
        content_type="application/json",
    ).json()
    resp = admin.delete(f"/api/services/{service['id']}/")
    assert resp.status_code == 204, resp.content
