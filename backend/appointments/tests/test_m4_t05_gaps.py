"""Appointments tests round (Spec 004, M4-T05): gaps left by M4-T03/T04.

Gap analysis first (Spec 004 vs the T03 backend suite and the T04
frontend suites): the T03 suite already covers US1-1–US1-8, US2-1–US2-3,
US3-1–US3-4, US4-1–US4-5, US5-1–US5-3, US6-1–US6-3, the permissions
table, D-15 merge re-pointing, the deferred M2-T06 deletion refusals,
and no-DELETE. What it did NOT exercise — closed here, no backend
behaviour changes:

- The 240-minute duration cap (judgement call #2; T03 tested 0/-30/45
  but not above the cap).
- ``scheduled_end`` as the duration source, on create and on PATCH, and
  its disagreement with ``duration_minutes`` (judgement call #3).
- PATCH notes-only on an Arrived appointment (judgement call #5).
- US1-7 for Merged / Archived patients (T03 tested Inactive only).
- FR-010 filters the T03 suite never called: ?status=, ?date_from /
  ?date_to, ?patient=, and a sub-3-char ?search= term.
- FR-010 pagination on the appointments list (page 2, page_size cap).
- FR-015: error bodies carry no stack trace and never echo the CNIC.
- D-07 / US6-4: a Completed appointment keeps its patient/provider link.
- Reschedule changing the provider (free → allowed; conflicting →
  refused), and reschedule refused on a patient conflict (T03 tested
  the provider conflict on reschedule only).
- Nurse detail of another department's appointment → 403 (T03 tested
  the nurse list scoping and own-detail 200 only).
- The check-in window edges (D-11): 29 minutes either side is inside,
  31 minutes is outside.

SC-002 concurrency is NOT tested here: the locked check-then-insert
in services.py cannot be exercised by two threads against the SQLite
dev database (select_for_update is a no-op on SQLite), so a threaded
test would double-book by construction. That path is verified by
inspection; the Postgres ExclusionConstraint hardening stays deferred
(judgement call #8).

Run with: backend/.venv/bin/python -m pytest appointments/tests/test_m4_t05_gaps.py
"""

from datetime import timedelta

import pytest
from django.contrib.auth import get_user_model
from django.core.management import call_command
from django.test import Client
from django.utils import timezone

from audit.models import AuditEvent
from organization.models import Department, StaffProfile, VisitType
from patients.models import Patient

from .test_m4_t03_appointments import (
    _arrived_appointment,
    _book,
    _book_ok,
    _link_user_to_profile,
    _parse,
    _register_patient,
    _setup,
    _slot,
    admin_client,
    receptionist_client,
)

User = get_user_model()


@pytest.fixture(autouse=True)
def _seed_role_groups():
    """Groups must exist before assign_role can sync membership."""
    call_command("seed_roles")


def _orm_appointment(setup, start, status="Scheduled"):
    """An appointment built via the ORM, bypassing the API's past-date
    and slot rules — for window-edge and Arrived-state probes."""
    from appointments.models import Appointment

    return Appointment.objects.create(
        patient_id=setup["patient"]["id"],
        provider_id=setup["provider"]["id"],
        department_id=setup["department"]["id"],
        visit_type_id=setup["visit_type"]["id"],
        scheduled_start=start,
        duration_minutes=30,
        status=getattr(Appointment.Status, status.upper().replace("-", "_")),
        created_by=User.objects.get(username="reception1"),
    )


# --- Duration cap and scheduled_end (judgement calls #2, #3) --------------


@pytest.mark.django_db
def test_duration_above_the_240_cap_is_refused_but_240_is_allowed():
    """D-09 / judgement #2: 240 is the sanity bound; 270 is refused."""
    client = receptionist_client()
    setup = _setup()
    from appointments.models import Appointment

    resp = _book(client, setup, duration_minutes=270)
    assert resp.status_code == 400, resp.content
    assert Appointment.objects.count() == 0
    data = _book_ok(client, setup, duration_minutes=240)
    assert data["duration_minutes"] == 240
    assert _parse(data["scheduled_end"]) == _slot() + timedelta(minutes=240)


@pytest.mark.django_db
def test_create_with_scheduled_end_only_derives_the_duration():
    """Judgement #3: scheduled_end may stand in for duration_minutes."""
    client = receptionist_client()
    setup = _setup()
    payload = {
        "patient": setup["patient"]["id"],
        "provider": setup["provider"]["id"],
        "visit_type": setup["visit_type"]["id"],
        "scheduled_start": _slot().isoformat(),
        "scheduled_end": (_slot() + timedelta(minutes=60)).isoformat(),
    }
    resp = client.post("/api/appointments/", payload, content_type="application/json")
    assert resp.status_code == 201, resp.content
    assert resp.json()["duration_minutes"] == 60
    assert _parse(resp.json()["scheduled_end"]) == _slot() + timedelta(minutes=60)


@pytest.mark.django_db
def test_create_with_disagreeing_end_and_duration_is_refused():
    """Judgement #3: scheduled_end and duration_minutes must agree."""
    client = receptionist_client()
    setup = _setup()
    from appointments.models import Appointment

    resp = _book(
        client,
        setup,
        scheduled_end=(_slot() + timedelta(minutes=60)).isoformat(),
        duration_minutes=30,
    )
    assert resp.status_code == 400, resp.content
    assert Appointment.objects.count() == 0


@pytest.mark.django_db
def test_patch_with_scheduled_end_only_derives_the_new_duration():
    """Judgement #3 on reschedule: PATCH scheduled_end alone re-times
    and re-durations the appointment."""
    client = receptionist_client()
    setup = _setup()
    data = _book_ok(client, setup)
    resp = client.patch(
        f"/api/appointments/{data['id']}/",
        {"scheduled_end": (_slot() + timedelta(minutes=60)).isoformat()},
        content_type="application/json",
    )
    assert resp.status_code == 200, resp.content
    assert resp.json()["duration_minutes"] == 60
    assert _parse(resp.json()["scheduled_end"]) == _slot() + timedelta(minutes=60)


# --- PATCH notes on Arrived / Scheduled (judgement call #5) ------------------


@pytest.mark.django_db
def test_patch_notes_on_arrived_is_allowed_without_rescheduling():
    """Judgement #5: on an Arrived appointment only notes may change —
    no reschedule, no reschedule audit event."""
    client = receptionist_client()
    setup = _setup()
    appt = _arrived_appointment(client, setup)
    resp = client.patch(
        f"/api/appointments/{appt.pk}/",
        {"notes": "Patient prefers the left arm for bloods."},
        content_type="application/json",
    )
    assert resp.status_code == 200, resp.content
    assert resp.json()["status"] == "Arrived"
    assert resp.json()["notes"] == "Patient prefers the left arm for bloods."
    assert not AuditEvent.objects.filter(
        action="appointment.reschedule",
        target_type="Appointment",
        target_id=str(appt.pk),
    ).exists()


@pytest.mark.django_db
def test_patch_notes_only_on_scheduled_updates_notes_without_reschedule_audit():
    """Judgement #5: a notes-only PATCH on a Scheduled appointment is
    an edit, not a reschedule."""
    client = receptionist_client()
    setup = _setup()
    data = _book_ok(client, setup)
    resp = client.patch(
        f"/api/appointments/{data['id']}/",
        {"notes": "Bring previous reports."},
        content_type="application/json",
    )
    assert resp.status_code == 200, resp.content
    assert resp.json()["notes"] == "Bring previous reports."
    assert _parse(resp.json()["scheduled_start"]) == _slot()
    assert not AuditEvent.objects.filter(
        action="appointment.reschedule",
        target_type="Appointment",
        target_id=str(data["id"]),
    ).exists()


# --- US1-7: Merged / Archived patients (T03 tested Inactive only) ------------


@pytest.mark.django_db
def test_merged_and_archived_patients_cannot_be_booked():
    """US1-7: only Active patients can be booked — Merged and Archived
    are refused exactly like Inactive."""
    from appointments.models import Appointment

    admin = admin_client()
    setup = _setup(admin)
    receptionist = receptionist_client()
    loser = _register_patient(receptionist)
    resp = admin.post(
        f"/api/patients/{setup['patient']['id']}/merge/",
        {"losing_patient_id": loser["id"], "reason": "Same person"},
        content_type="application/json",
    )
    assert resp.status_code == 200, resp.content
    resp = _book(receptionist, setup, patient=loser["id"])
    assert resp.status_code == 400, resp.content

    archived = _register_patient(
        receptionist,
        full_name="Sara Malik",
        date_of_birth="1992-07-19",
        sex="Female",
        phone="+923001234570",
        national_id="35202-1112223-4",
    )
    resp = receptionist.post(
        f"/api/patients/{archived['id']}/status/",
        {"status": "Archived", "reason": "Record closed"},
        content_type="application/json",
    )
    assert resp.status_code == 200, resp.content
    resp = _book(receptionist, setup, patient=archived["id"])
    assert resp.status_code == 400, resp.content
    assert Appointment.objects.count() == 0


# --- FR-010: the filters T03 never called -------------------------------------


@pytest.mark.django_db
def test_status_date_range_and_patient_filters():
    """FR-010: ?status=, ?date_from/?date_to, ?patient= (UUID)."""
    client = receptionist_client()
    setup = _setup()
    first = _book_ok(client, setup)  # tomorrow 10:00
    second = _book_ok(
        client, setup,
        scheduled_start=_slot(days=2, hour=11).isoformat(),
        patient=_register_patient(client)["id"],
    )
    third = _book_ok(client, setup, scheduled_start=_slot(days=3, hour=9).isoformat())
    assert client.post(
        f"/api/appointments/{third['id']}/cancel/",
        {"reason": "Called to cancel"},
        content_type="application/json",
    ).status_code == 200

    resp = client.get("/api/appointments/?status=Cancelled")
    assert resp.json()["count"] == 1
    assert resp.json()["results"][0]["id"] == third["id"]
    resp = client.get("/api/appointments/?status=Scheduled")
    assert resp.json()["count"] == 2

    day2 = (timezone.now().date() + timedelta(days=2)).isoformat()
    day3 = (timezone.now().date() + timedelta(days=3)).isoformat()
    resp = client.get(f"/api/appointments/?date_from={day2}&date_to={day3}")
    assert resp.json()["count"] == 2
    assert {row["id"] for row in resp.json()["results"]} == {
        second["id"],
        third["id"],
    }
    resp = client.get(f"/api/appointments/?date_from={day3}")
    assert resp.json()["count"] == 1

    resp = client.get(f"/api/appointments/?patient={second['patient']['id']}")
    assert resp.json()["count"] == 1
    assert resp.json()["results"][0]["id"] == second["id"]


@pytest.mark.django_db
def test_search_with_a_short_term_returns_an_empty_page():
    """FR-010 / Spec 001 search rules: name search needs 3+ chars; a
    2-char term matches nothing (MRN exact needs the full MRN)."""
    client = receptionist_client()
    setup = _setup()
    _book_ok(client, setup)
    resp = client.get("/api/appointments/?search=Ah")
    assert resp.status_code == 200, resp.content
    assert resp.json()["count"] == 0


# --- FR-010: pagination on the appointments list -------------------------------


@pytest.mark.django_db
def test_schedule_pagination_page_2_and_page_size_cap():
    """FR-010: the list paginates at 20; page_size is capped at 100."""
    client = receptionist_client()
    setup = _setup()
    for day in range(1, 22):
        _book_ok(client, setup, scheduled_start=_slot(days=day).isoformat())
    resp = client.get("/api/appointments/")
    assert resp.json()["count"] == 21
    assert len(resp.json()["results"]) == 20
    resp = client.get("/api/appointments/?page=2")
    assert len(resp.json()["results"]) == 1
    resp = client.get("/api/appointments/?page_size=1000")
    assert len(resp.json()["results"]) == 21


# --- FR-015: errors stay clean -------------------------------------------------


@pytest.mark.django_db
def test_error_bodies_carry_no_stack_trace_or_national_id():
    """FR-015: a 400 (past date, then a conflict) exposes no stack
    trace and never echoes the patient's CNIC."""
    client = receptionist_client()
    setup = _setup()
    resp = _book(client, setup, scheduled_start=_slot(days=-1).isoformat())
    assert resp.status_code == 400, resp.content
    assert b"Traceback" not in resp.content
    assert b"35202" not in resp.content
    _book_ok(client, setup)
    resp = _book(client, setup)
    assert resp.status_code == 400, resp.content
    assert b"Traceback" not in resp.content
    assert b"35202" not in resp.content


# --- D-07 / US6-4: completion keeps the link -----------------------------------


@pytest.mark.django_db
def test_completed_appointment_keeps_patient_and_provider_link():
    """US6-4 / D-07: marking Completed closes the scheduling state
    only — the appointment stays linked to the patient and provider."""
    client = receptionist_client()
    setup = _setup()
    appt = _arrived_appointment(client, setup)
    resp = client.post(
        f"/api/appointments/{appt.pk}/complete/", {}, content_type="application/json"
    )
    assert resp.status_code == 200, resp.content
    detail = client.get(f"/api/appointments/{appt.pk}/").json()
    assert detail["status"] == "Completed"
    assert detail["patient"]["mrn"] == setup["patient"]["mrn"]
    assert detail["provider"]["staff_id"] == setup["provider"]["staff_id"]


# --- Reschedule: provider change, patient conflict ------------------------------


@pytest.mark.django_db
def test_reschedule_can_change_provider_to_a_free_one():
    """US3 / judgement #5: PATCH on Scheduled may change any field —
    moving to a free provider works and re-derives the department."""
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
    data = _book_ok(client, setup)
    resp = client.patch(
        f"/api/appointments/{data['id']}/",
        {"provider": provider2["id"]},
        content_type="application/json",
    )
    assert resp.status_code == 200, resp.content
    assert resp.json()["provider"]["staff_id"] == provider2["staff_id"]
    assert resp.json()["department"]["code"] == "OPD"


@pytest.mark.django_db
def test_reschedule_to_a_conflicting_provider_is_refused():
    """US3-2 for the provider half: moving onto a busy provider is
    refused and the original provider/time stand."""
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
    first = _book_ok(client, setup)
    _book_ok(
        client, setup,
        provider=provider2["id"],
        scheduled_start=_slot(minute=30).isoformat(),
        patient=_register_patient(client)["id"],
    )
    resp = client.patch(
        f"/api/appointments/{first['id']}/",
        {"provider": provider2["id"], "scheduled_start": _slot(minute=30).isoformat()},
        content_type="application/json",
    )
    assert resp.status_code == 400, resp.content
    kept = client.get(f"/api/appointments/{first['id']}/").json()
    assert kept["provider"]["staff_id"] == setup["provider"]["staff_id"]
    assert _parse(kept["scheduled_start"]) == _slot()


@pytest.mark.django_db
def test_reschedule_refused_on_a_patient_conflict():
    """US3-2 for the patient half (T03 tested the provider half only):
    moving an appointment onto the patient's other booking is refused."""
    client = receptionist_client()
    setup = _setup()
    admin = admin_client()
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
    _book_ok(client, setup)  # patient, provider1, tomorrow 10:00
    second = _book_ok(
        client, setup,
        provider=provider2["id"],
        scheduled_start=_slot(minute=30).isoformat(),
    )
    resp = client.patch(
        f"/api/appointments/{second['id']}/",
        {"scheduled_start": _slot().isoformat()},
        content_type="application/json",
    )
    assert resp.status_code == 400, resp.content
    kept = client.get(f"/api/appointments/{second['id']}/").json()
    assert _parse(kept["scheduled_start"]) == _slot(minute=30)


# --- Nurse object permission (T03 tested list scoping only) --------------------


@pytest.mark.django_db
def test_nurse_cannot_open_another_departments_appointment_detail():
    """Permissions table: a Nurse's detail access stops at their own
    department — another department's appointment is a 403, not a 404."""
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
    other = _book_ok(
        receptionist, setup,
        provider=provider2["id"],
        scheduled_start=_slot(minute=30).isoformat(),
        patient=_register_patient(receptionist)["id"],
    )
    assert nurse.get(f"/api/appointments/{other['id']}/").status_code == 403


# --- Check-in window edges (D-11) ----------------------------------------------


@pytest.mark.django_db
def test_check_in_window_edges_29_minutes_is_inside_31_is_outside():
    """D-11: the window is 30 minutes either side of the start — 29
    minutes in is allowed, 31 minutes out is refused, both ways."""
    client = receptionist_client()
    setup = _setup()
    now = timezone.now()
    for minutes, allowed in ((29, True), (31, False), (-29, True), (-31, False)):
        appt = _orm_appointment(setup, now + timedelta(minutes=minutes))
        resp = client.post(
            f"/api/appointments/{appt.pk}/check-in/", {}, content_type="application/json"
        )
        if allowed:
            assert resp.status_code == 200, (minutes, resp.content)
            assert resp.json()["status"] == "Arrived"
        else:
            assert resp.status_code == 400, (minutes, resp.content)
            appt.refresh_from_db()
            assert appt.status == "Scheduled"
