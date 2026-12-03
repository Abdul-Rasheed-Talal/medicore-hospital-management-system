"""Encounters backend (Spec 005, M5-T03): start from an arrived
appointment or an approved walk-in, record reason/notes/diagnosis,
save as draft, finalise, correct traceably.

Written test-first for M5-T03: each test covers one Spec 005 acceptance
scenario (User Stories 1–3, FR-011/FR-012/FR-020–FR-024, SC-001–SC-006,
decisions E-01–E-15) and must FAIL before implementation — the
encounters app and /api/encounters/ endpoints do not exist yet.

Time discipline (M4-T06 lessons): no hard-coded calendar date is ever
used as "tomorrow" or as a target — slots are derived from the current
clock (next :00/:30 slot), and encounter datetimes are now or past.

Run with: backend/.venv/bin/python -m pytest encounters/tests/test_m5_t03_encounters.py
"""

from datetime import timedelta

import pytest
from django.contrib.auth import get_user_model
from django.core.management import call_command
from django.test import Client
from django.utils import timezone

from audit.models import AuditEvent
from organization.models import Department  # noqa: F401  (imported for clarity)

User = get_user_model()

STRONG_PASSWORD = "StrongPass123!"

NOTE_TEXT = "Patient reports fever for three days, no cough."
DIAGNOSIS_TEXT = "Viral fever, likely seasonal."
OTHER_DIAGNOSIS = "Acute pharyngitis."


def make_user(username="staff1", password=STRONG_PASSWORD, role="receptionist", **kwargs):
    user = User.objects.create_user(username=username, password=password, role=role, **kwargs)
    user.assign_role(role)
    return user


@pytest.fixture(autouse=True)
def _seed_role_groups():
    """Groups must exist before assign_role can sync membership."""
    call_command("seed_roles")


def signed_in_client(username, role="receptionist"):
    """A client signed in via the API login, so session/CSRF behave as in prod."""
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


def _next_slot():
    """The next :00/:30 slot after now — always in the future, always
    inside the ±30 min check-in window (D-11). Derived from the clock,
    never hard-coded."""
    now = timezone.now()
    d = now.replace(second=0, microsecond=0)
    if d.minute < 30:
        d = d.replace(minute=30)
    else:
        d = d.replace(minute=0) + timedelta(hours=1)
    return d


def _register_patient(client, index=1):
    """Register one distinct patient (distinct name/DOB/CNIC so the
    duplicate check never fires)."""
    payload = {
        "full_name": f"Test Patient {index}",
        "date_of_birth": f"1990-01-{index:02d}",
        "sex": "Male",
        "phone": f"+9230000000{index:02d}",
        "national_id": f"35202-100000{index}-1",
    }
    resp = client.post("/api/patients/", payload, content_type="application/json")
    assert resp.status_code == 201, resp.content
    return resp.json()


def _setup():
    """Department + doctor provider + visit type + one registered patient."""
    admin = admin_client()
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
    patient = _register_patient(receptionist_client(), index=1)
    return {
        "department": dept,
        "provider": provider,
        "visit_type": visit_type,
        "patient": patient,
    }


def _link_doctor(admin, staff_id, username):
    """Create a Doctor sign-in user linked to a staff profile, and
    return a client signed in as that Doctor."""
    user = make_user(username=username, role="doctor")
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


def _book(receptionist, setup, patient_id=None, start=None):
    payload = {
        "patient": patient_id or setup["patient"]["id"],
        "provider": setup["provider"]["id"],
        "visit_type": setup["visit_type"]["id"],
        "scheduled_start": (start or _next_slot()).isoformat(),
    }
    resp = receptionist.post(
        "/api/appointments/", payload, content_type="application/json"
    )
    assert resp.status_code == 201, resp.content
    return resp.json()


def _arrived_appointment(setup, patient_id=None):
    """Book at the next slot and check in — an Arrived appointment."""
    receptionist = receptionist_client()
    appt = _book(receptionist, setup, patient_id=patient_id)
    resp = receptionist.post(
        f"/api/appointments/{appt['id']}/check-in/",
        content_type="application/json",
    )
    assert resp.status_code == 200, resp.content
    assert resp.json()["status"] == "Arrived"
    return resp.json()


def _doctor_client(setup, username="doctor1"):
    return _link_doctor(admin_client(), setup["provider"]["id"], username)


def _start(client, patient_id, appointment_id=None, walk_in=False, **overrides):
    payload = {
        "patient": patient_id,
        "reason_for_visit": "Fever and body aches",
    }
    if appointment_id is not None:
        payload["appointment"] = appointment_id
    if walk_in:
        payload["walk_in"] = True
    payload.update(overrides)
    return client.post("/api/encounters/", payload, content_type="application/json")


def _start_ok(client, patient_id, appointment_id=None, walk_in=False, **overrides):
    resp = _start(client, patient_id, appointment_id, walk_in, **overrides)
    assert resp.status_code == 201, resp.content
    return resp.json()


def _finalise_ready(client, encounter_id):
    """Add notes + one diagnosis to a draft, then finalise it."""
    resp = client.patch(
        f"/api/encounters/{encounter_id}/",
        {"notes": NOTE_TEXT, "diagnoses": [DIAGNOSIS_TEXT]},
        content_type="application/json",
    )
    assert resp.status_code == 200, resp.content
    resp = client.post(
        f"/api/encounters/{encounter_id}/finalize/",
        content_type="application/json",
    )
    assert resp.status_code == 200, resp.content
    return resp.json()


def _audit_events(encounter_id, action=None):
    qs = AuditEvent.objects.filter(
        target_type="Encounter", target_id=str(encounter_id)
    )
    if action:
        qs = qs.filter(action=action)
    return qs


# --- User Story 1: start an encounter and save it as a draft ---------------


@pytest.mark.django_db
def test_doctor_starts_encounter_from_arrived_appointment():
    """US1-1 / FR-011 / SC-001: 201, Draft, linked to patient +
    appointment + clinician, created-by/at recorded, audit event."""
    setup = _setup()
    appt = _arrived_appointment(setup)
    doctor = _doctor_client(setup)
    data = _start_ok(doctor, setup["patient"]["id"], appointment_id=appt["id"])
    assert data["status"] == "Draft"
    assert data["patient"]["id"] == setup["patient"]["id"]
    assert data["patient"]["mrn"] == setup["patient"]["mrn"]
    assert data["appointment"]["id"] == appt["id"]
    assert data["clinician"]["username"] == "doctor1"
    assert data["reason_for_visit"] == "Fever and body aches"
    assert data["created_by"] == "doctor1"
    assert data["created_at"]
    assert _audit_events(data["id"], "encounter.create").exists()


@pytest.mark.django_db
def test_doctor_starts_walk_in_encounter():
    """US1-2 / E-09: walk-in (no appointment) starts a Draft encounter
    with no appointment link; walk-in recording IS the approval."""
    setup = _setup()
    doctor = _doctor_client(setup)
    data = _start_ok(doctor, setup["patient"]["id"], walk_in=True)
    assert data["status"] == "Draft"
    assert data["appointment"] is None
    assert data["patient"]["id"] == setup["patient"]["id"]
    assert _audit_events(data["id"], "encounter.create").exists()


@pytest.mark.django_db
def test_draft_saved_with_reason_only():
    """US1-3 / E-04: a draft may be saved with only a reason for visit;
    the appointment is NOT marked complete by this alone (E-15)."""
    setup = _setup()
    appt = _arrived_appointment(setup)
    doctor = _doctor_client(setup)
    data = _start_ok(doctor, setup["patient"]["id"], appointment_id=appt["id"])
    assert data["reason_for_visit"] == "Fever and body aches"
    assert data["notes"] in (None, "")
    assert data["diagnoses"] == []
    # Reopen later: the draft content is intact.
    again = doctor.get(f"/api/encounters/{data['id']}/").json()
    assert again["reason_for_visit"] == "Fever and body aches"
    assert again["status"] == "Draft"
    # The linked appointment is still Arrived — starting an encounter
    # does not complete it.
    appt_now = receptionist_client().get(f"/api/appointments/{appt['id']}/").json()
    assert appt_now["status"] == "Arrived"


@pytest.mark.django_db
def test_refuses_encounter_from_scheduled_appointment():
    """US1-4 / E-01: an encounter may only start from an arrived
    appointment or an approved walk-in."""
    setup = _setup()
    receptionist = receptionist_client()
    appt = _book(receptionist, setup)  # still Scheduled
    doctor = _doctor_client(setup)
    resp = _start(doctor, setup["patient"]["id"], appointment_id=appt["id"])
    assert resp.status_code == 400, resp.content
    assert "arrived" in resp.content.decode().lower()


@pytest.mark.django_db
def test_refuses_second_open_draft_for_same_patient():
    """US1-5 / E-05: one open (Draft) encounter per patient; the
    refusal points to the existing draft."""
    setup = _setup()
    doctor = _doctor_client(setup)
    first = _start_ok(doctor, setup["patient"]["id"], walk_in=True)
    resp = _start(doctor, setup["patient"]["id"], walk_in=True)
    assert resp.status_code == 400, resp.content
    assert first["id"] in resp.content.decode()


@pytest.mark.django_db
def test_receptionist_cannot_start_encounter():
    """US1-6 / SC-005: Receptionist start is denied by the backend
    (403), not just hidden in the UI."""
    setup = _setup()
    resp = _start(receptionist_client(), setup["patient"]["id"], walk_in=True)
    assert resp.status_code == 403, resp.content


@pytest.mark.django_db
def test_refuses_encounter_without_appointment_or_walk_in():
    """E-01: with neither an appointment nor the walk-in flag, the
    start is refused — the caller must say which path it is."""
    setup = _setup()
    doctor = _doctor_client(setup)
    resp = _start(doctor, setup["patient"]["id"])
    assert resp.status_code == 400, resp.content


@pytest.mark.django_db
def test_refuses_encounter_from_completed_appointment():
    """E-01: only Arrived appointments may start an encounter — a
    Completed appointment is history, not a visit under way."""
    setup = _setup()
    appt = _arrived_appointment(setup)
    receptionist = receptionist_client()
    resp = receptionist.post(
        f"/api/appointments/{appt['id']}/complete/",
        content_type="application/json",
    )
    assert resp.status_code == 200, resp.content
    doctor = _doctor_client(setup)
    resp = _start(doctor, setup["patient"]["id"], appointment_id=appt["id"])
    assert resp.status_code == 400, resp.content


@pytest.mark.django_db
def test_refuses_encounter_for_mismatched_patient():
    """The appointment's patient and the encounter's patient must be
    the same person."""
    setup = _setup()
    other = _register_patient(receptionist_client(), index=2)
    appt = _arrived_appointment(setup)  # for patient 1
    doctor = _doctor_client(setup)
    resp = _start(doctor, other["id"], appointment_id=appt["id"])
    assert resp.status_code == 400, resp.content


@pytest.mark.django_db
def test_refuses_encounter_for_inactive_patient():
    """Only Active patients can start a new encounter (appointments
    precedent, US1-7)."""
    setup = _setup()
    receptionist = receptionist_client()
    resp = receptionist.post(
        f"/api/patients/{setup['patient']['id']}/status/",
        {"status": "Inactive", "reason": "Moved away"},
        content_type="application/json",
    )
    assert resp.status_code == 200, resp.content
    doctor = _doctor_client(setup)
    resp = _start(doctor, setup["patient"]["id"], walk_in=True)
    assert resp.status_code == 400, resp.content


@pytest.mark.django_db
def test_refuses_second_encounter_from_same_appointment():
    """One encounter per appointment: after the first is finalised, a
    second encounter from the same appointment is refused."""
    setup = _setup()
    appt = _arrived_appointment(setup)
    doctor = _doctor_client(setup)
    first = _start_ok(doctor, setup["patient"]["id"], appointment_id=appt["id"])
    _finalise_ready(doctor, first["id"])
    resp = _start(doctor, setup["patient"]["id"], appointment_id=appt["id"])
    assert resp.status_code == 400, resp.content


@pytest.mark.django_db
def test_walk_in_and_appointment_both_given_is_refused():
    """The start must be one path or the other — never both."""
    setup = _setup()
    appt = _arrived_appointment(setup)
    doctor = _doctor_client(setup)
    resp = _start(
        doctor, setup["patient"]["id"], appointment_id=appt["id"], walk_in=True
    )
    assert resp.status_code == 400, resp.content


# --- User Story 2: notes, diagnosis, finalise -------------------------------


@pytest.mark.django_db
def test_finalise_with_notes_and_diagnosis():
    """US2-1 / SC-002: finalise records finalised-by/at; diagnosis
    entries keep their own author and timestamp; the linked
    appointment status does NOT change (E-15)."""
    setup = _setup()
    appt = _arrived_appointment(setup)
    doctor = _doctor_client(setup)
    enc = _start_ok(doctor, setup["patient"]["id"], appointment_id=appt["id"])
    data = _finalise_ready(doctor, enc["id"])
    assert data["status"] == "Finalized"
    assert data["finalised_by"] == "doctor1"
    assert data["finalised_at"]
    assert len(data["diagnoses"]) == 1
    assert data["diagnoses"][0]["diagnosis_text"] == DIAGNOSIS_TEXT
    assert data["diagnoses"][0]["author"] == "doctor1"
    assert data["diagnoses"][0]["created_at"]
    assert data["notes"] == NOTE_TEXT
    assert _audit_events(enc["id"], "encounter.finalize").exists()
    appt_now = receptionist_client().get(f"/api/appointments/{appt['id']}/").json()
    assert appt_now["status"] == "Arrived"


@pytest.mark.django_db
def test_finalise_refused_without_diagnosis():
    """US2-2 / E-04: a finalised encounter must carry at least one
    diagnosis entry."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _start_ok(doctor, setup["patient"]["id"], walk_in=True)
    resp = doctor.patch(
        f"/api/encounters/{enc['id']}/",
        {"notes": NOTE_TEXT},
        content_type="application/json",
    )
    assert resp.status_code == 200, resp.content
    resp = doctor.post(
        f"/api/encounters/{enc['id']}/finalize/",
        content_type="application/json",
    )
    assert resp.status_code == 400, resp.content
    assert "diagnosis" in resp.content.decode().lower()


@pytest.mark.django_db
def test_finalise_refused_without_notes():
    """E-04: a finalised encounter must carry notes as well."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _start_ok(doctor, setup["patient"]["id"], walk_in=True)
    resp = doctor.patch(
        f"/api/encounters/{enc['id']}/",
        {"diagnoses": [DIAGNOSIS_TEXT]},
        content_type="application/json",
    )
    assert resp.status_code == 200, resp.content
    resp = doctor.post(
        f"/api/encounters/{enc['id']}/finalize/",
        content_type="application/json",
    )
    assert resp.status_code == 400, resp.content
    assert "note" in resp.content.decode().lower()


@pytest.mark.django_db
def test_other_doctor_cannot_finalise():
    """US2-3 / SC-005: only the authoring Doctor finalises their own
    encounter."""
    setup = _setup()
    doctor = _doctor_client(setup, username="doctor1")
    enc = _start_ok(doctor, setup["patient"]["id"], walk_in=True)
    doctor.patch(
        f"/api/encounters/{enc['id']}/",
        {"notes": NOTE_TEXT, "diagnoses": [DIAGNOSIS_TEXT]},
        content_type="application/json",
    )
    # A second Doctor needs their own staff profile to be a distinct
    # clinician; link a second profile instead.
    admin = admin_client()
    dept = setup["department"]
    provider2 = admin.post(
        "/api/staff/",
        {
            "full_name": "Dr Bilal Ahmed",
            "job_title": "Medical Officer",
            "department": dept["id"],
            "role": "doctor",
        },
        content_type="application/json",
    ).json()
    other = _link_doctor(admin, provider2["id"], "doctor2")
    resp = other.post(
        f"/api/encounters/{enc['id']}/finalize/",
        content_type="application/json",
    )
    assert resp.status_code == 403, resp.content


@pytest.mark.django_db
def test_finalised_encounter_cannot_be_edited_in_place():
    """US2-4 / FR-012b: a finalised encounter changes only through a
    recorded correction."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _start_ok(doctor, setup["patient"]["id"], walk_in=True)
    _finalise_ready(doctor, enc["id"])
    resp = doctor.patch(
        f"/api/encounters/{enc['id']}/",
        {"notes": "Changed after finalisation"},
        content_type="application/json",
    )
    assert resp.status_code == 400, resp.content


@pytest.mark.django_db
def test_doctor_views_own_finalised_encounter():
    """US2-5: the author sees notes, diagnosis entries, author, and
    created / finalised timestamps — and no other patient's encounters."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _start_ok(doctor, setup["patient"]["id"], walk_in=True)
    data = _finalise_ready(doctor, enc["id"])
    assert data["notes"] == NOTE_TEXT
    assert data["diagnoses"][0]["diagnosis_text"] == DIAGNOSIS_TEXT
    assert data["created_by"] == "doctor1"
    assert data["created_at"] and data["finalised_at"]


@pytest.mark.django_db
def test_doctor_cannot_view_other_doctors_encounter():
    """E-12: a Doctor sees only their own encounters in v1."""
    setup = _setup()
    doctor = _doctor_client(setup, username="doctor1")
    enc = _start_ok(doctor, setup["patient"]["id"], walk_in=True)
    admin = admin_client()
    provider2 = admin.post(
        "/api/staff/",
        {
            "full_name": "Dr Bilal Ahmed",
            "job_title": "Medical Officer",
            "department": setup["department"]["id"],
            "role": "doctor",
        },
        content_type="application/json",
    ).json()
    other = _link_doctor(admin, provider2["id"], "doctor2")
    resp = other.get(f"/api/encounters/{enc['id']}/")
    assert resp.status_code == 403, resp.content


@pytest.mark.django_db
def test_doctor_list_shows_only_own_encounters():
    """E-12 / FR-024: the list is scoped to the caller's own
    encounters for a Doctor."""
    setup = _setup()
    doctor = _doctor_client(setup, username="doctor1")
    enc = _start_ok(doctor, setup["patient"]["id"], walk_in=True)
    admin = admin_client()
    provider2 = admin.post(
        "/api/staff/",
        {
            "full_name": "Dr Bilal Ahmed",
            "job_title": "Medical Officer",
            "department": setup["department"]["id"],
            "role": "doctor",
        },
        content_type="application/json",
    ).json()
    other = _link_doctor(admin, provider2["id"], "doctor2")
    # The second Doctor has a different patient (one open draft each).
    patient2 = _register_patient(receptionist_client(), index=2)
    _start_ok(other, patient2["id"], walk_in=True)
    mine = doctor.get("/api/encounters/").json()
    assert [e["id"] for e in mine["results"]] == [enc["id"]]
    theirs = other.get("/api/encounters/").json()
    assert all(e["clinician"]["username"] == "doctor2" for e in theirs["results"])
    assert enc["id"] not in [e["id"] for e in theirs["results"]]


@pytest.mark.django_db
def test_finalise_twice_is_refused():
    """E-11: Finalized is terminal — finalising again is refused."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _start_ok(doctor, setup["patient"]["id"], walk_in=True)
    _finalise_ready(doctor, enc["id"])
    resp = doctor.post(
        f"/api/encounters/{enc['id']}/finalize/",
        content_type="application/json",
    )
    assert resp.status_code == 400, resp.content


@pytest.mark.django_db
def test_doctor_work_queue_lists_open_drafts():
    """E-14: the author sees their open drafts in their work queue
    (?status=Draft)."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _start_ok(doctor, setup["patient"]["id"], walk_in=True)
    data = doctor.get("/api/encounters/?status=Draft").json()
    assert [e["id"] for e in data["results"]] == [enc["id"]]
    data = doctor.get("/api/encounters/?status=Finalized").json()
    assert data["results"] == []


# --- User Story 3: traceable corrections -------------------------------------


@pytest.mark.django_db
def test_correct_diagnosis_on_finalised_encounter():
    """US3-1 / SC-003: a correction record is created (old, new,
    author, timestamp, reason), the current value is updated, and the
    original stays visible in the correction history."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _start_ok(doctor, setup["patient"]["id"], walk_in=True)
    data = _finalise_ready(doctor, enc["id"])
    entry_id = data["diagnoses"][0]["id"]
    resp = doctor.post(
        f"/api/encounters/{enc['id']}/corrections/",
        {
            "target": "diagnosis",
            "diagnosis_id": entry_id,
            "new_value": OTHER_DIAGNOSIS,
            "reason": "Wrong wording — the throat was inflamed, not viral.",
        },
        content_type="application/json",
    )
    assert resp.status_code == 201, resp.content
    corr = resp.json()
    assert corr["field"] == "diagnosis"
    assert corr["old_value"] == DIAGNOSIS_TEXT
    assert corr["new_value"] == OTHER_DIAGNOSIS
    assert corr["author"] == "doctor1"
    assert corr["reason"].startswith("Wrong wording")
    assert corr["created_at"]
    assert _audit_events(enc["id"], "encounter.correct").exists()
    # The current view shows the corrected value.
    now = doctor.get(f"/api/encounters/{enc['id']}/").json()
    assert now["diagnoses"][0]["diagnosis_text"] == OTHER_DIAGNOSIS
    # The original is still visible in the history.
    history = doctor.get(f"/api/encounters/{enc['id']}/corrections/").json()
    assert history["results"][0]["old_value"] == DIAGNOSIS_TEXT
    assert history["results"][0]["new_value"] == OTHER_DIAGNOSIS


@pytest.mark.django_db
def test_correct_notes_on_finalised_encounter():
    """US3-1 for notes: the same traceable path updates the note."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _start_ok(doctor, setup["patient"]["id"], walk_in=True)
    _finalise_ready(doctor, enc["id"])
    resp = doctor.post(
        f"/api/encounters/{enc['id']}/corrections/",
        {
            "target": "notes",
            "new_value": "Patient reports fever for four days, with a sore throat.",
            "reason": "Duration was three days at first telling.",
        },
        content_type="application/json",
    )
    assert resp.status_code == 201, resp.content
    assert resp.json()["old_value"] == NOTE_TEXT
    now = doctor.get(f"/api/encounters/{enc['id']}/").json()
    assert now["notes"] == "Patient reports fever for four days, with a sore throat."


@pytest.mark.django_db
def test_correction_history_is_chronological():
    """US3-2: the full correction history is visible in chronological
    order."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _start_ok(doctor, setup["patient"]["id"], walk_in=True)
    data = _finalise_ready(doctor, enc["id"])
    entry_id = data["diagnoses"][0]["id"]
    doctor.post(
        f"/api/encounters/{enc['id']}/corrections/",
        {
            "target": "notes",
            "new_value": "Corrected notes, first.",
            "reason": "First correction.",
        },
        content_type="application/json",
    )
    doctor.post(
        f"/api/encounters/{enc['id']}/corrections/",
        {
            "target": "diagnosis",
            "diagnosis_id": entry_id,
            "new_value": OTHER_DIAGNOSIS,
            "reason": "Second correction.",
        },
        content_type="application/json",
    )
    history = doctor.get(f"/api/encounters/{enc['id']}/corrections/").json()
    assert [c["reason"] for c in history["results"]] == [
        "First correction.",
        "Second correction.",
    ]
    # The detail also carries the history.
    detail = doctor.get(f"/api/encounters/{enc['id']}/").json()
    assert len(detail["corrections"]) == 2


@pytest.mark.django_db
def test_other_doctor_cannot_correct():
    """US3-3 / E-13: only the author corrects their own finalised
    encounter."""
    setup = _setup()
    doctor = _doctor_client(setup, username="doctor1")
    enc = _start_ok(doctor, setup["patient"]["id"], walk_in=True)
    data = _finalise_ready(doctor, enc["id"])
    admin = admin_client()
    provider2 = admin.post(
        "/api/staff/",
        {
            "full_name": "Dr Bilal Ahmed",
            "job_title": "Medical Officer",
            "department": setup["department"]["id"],
            "role": "doctor",
        },
        content_type="application/json",
    ).json()
    other = _link_doctor(admin, provider2["id"], "doctor2")
    resp = other.post(
        f"/api/encounters/{enc['id']}/corrections/",
        {
            "target": "diagnosis",
            "diagnosis_id": data["diagnoses"][0]["id"],
            "new_value": OTHER_DIAGNOSIS,
            "reason": "Covering doctor fixing it.",
        },
        content_type="application/json",
    )
    assert resp.status_code == 403, resp.content


@pytest.mark.django_db
def test_draft_edit_needs_no_correction():
    """US3-4: a draft's edit is stored directly — no correction record
    is created, because a draft is not yet the visit record."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _start_ok(doctor, setup["patient"]["id"], walk_in=True)
    resp = doctor.patch(
        f"/api/encounters/{enc['id']}/",
        {"notes": NOTE_TEXT, "reason_for_visit": "Fever, updated"},
        content_type="application/json",
    )
    assert resp.status_code == 200, resp.content
    assert resp.json()["notes"] == NOTE_TEXT
    history = doctor.get(f"/api/encounters/{enc['id']}/corrections/").json()
    assert history["results"] == []


@pytest.mark.django_db
def test_audit_events_contain_no_clinical_content():
    """US3-5 / SC-004 / E-06: audit events record actor, action,
    target, timestamp, outcome — and no clinical note or diagnosis
    text anywhere in them."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _start_ok(doctor, setup["patient"]["id"], walk_in=True)
    data = _finalise_ready(doctor, enc["id"])
    doctor.post(
        f"/api/encounters/{enc['id']}/corrections/",
        {
            "target": "diagnosis",
            "diagnosis_id": data["diagnoses"][0]["id"],
            "new_value": OTHER_DIAGNOSIS,
            "reason": "Wording fix.",
        },
        content_type="application/json",
    )
    events = _audit_events(enc["id"])
    assert {e.action for e in events} >= {
        "encounter.create",
        "encounter.finalize",
        "encounter.correct",
    }
    for event in events:
        blob = str(event.metadata)
        assert NOTE_TEXT not in blob
        assert DIAGNOSIS_TEXT not in blob
        assert OTHER_DIAGNOSIS not in blob
        assert event.actor.username == "doctor1"


@pytest.mark.django_db
def test_correction_requires_reason():
    """FR-012d: a correction without a reason is refused."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _start_ok(doctor, setup["patient"]["id"], walk_in=True)
    _finalise_ready(doctor, enc["id"])
    resp = doctor.post(
        f"/api/encounters/{enc['id']}/corrections/",
        {"target": "notes", "new_value": "New notes, no reason."},
        content_type="application/json",
    )
    assert resp.status_code == 400, resp.content


@pytest.mark.django_db
def test_correction_on_draft_is_refused():
    """E-11: corrections exist only for finalised encounters; a draft
    is edited directly instead."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _start_ok(doctor, setup["patient"]["id"], walk_in=True)
    resp = doctor.post(
        f"/api/encounters/{enc['id']}/corrections/",
        {
            "target": "notes",
            "new_value": "Too early.",
            "reason": "Drafts do not take corrections.",
        },
        content_type="application/json",
    )
    assert resp.status_code == 400, resp.content


@pytest.mark.django_db
def test_correct_reason_for_visit():
    """The reason for visit is correctable like any other field —
    through a recorded correction, never silently."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _start_ok(doctor, setup["patient"]["id"], walk_in=True)
    _finalise_ready(doctor, enc["id"])
    resp = doctor.post(
        f"/api/encounters/{enc['id']}/corrections/",
        {
            "target": "reason_for_visit",
            "new_value": "Fever and sore throat",
            "reason": "The throat complaint was missed at first.",
        },
        content_type="application/json",
    )
    assert resp.status_code == 201, resp.content
    assert resp.json()["old_value"] == "Fever and body aches"
    now = doctor.get(f"/api/encounters/{enc['id']}/").json()
    assert now["reason_for_visit"] == "Fever and sore throat"


# --- Functional requirements / permissions / validation ----------------------


@pytest.mark.django_db
def test_unauthenticated_is_denied():
    """FR-020 / SC-005: no anonymous access to encounter endpoints."""
    client = Client()
    assert client.get("/api/encounters/").status_code in (401, 403)
    assert client.post(
        "/api/encounters/", {}, content_type="application/json"
    ).status_code in (401, 403)


@pytest.mark.django_db
def test_admin_has_no_encounter_access():
    """E-12: Admin has no clinical access — no list, no detail, no
    create, even for administration."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _start_ok(doctor, setup["patient"]["id"], walk_in=True)
    admin = admin_client()
    assert admin.get("/api/encounters/").status_code == 403
    assert admin.get(f"/api/encounters/{enc['id']}/").status_code == 403
    assert admin.post(
        "/api/encounters/",
        {
            "patient": setup["patient"]["id"],
            "walk_in": True,
            "reason_for_visit": "Admin trying.",
        },
        content_type="application/json",
    ).status_code == 403


@pytest.mark.django_db
@pytest.mark.parametrize("role", ["nurse", "lab_technician", "pharmacist", "billing"])
def test_other_roles_have_no_encounter_access(role):
    """Permissions table: Nurse / Lab / Pharmacist / Billing have no
    encounter access in this spec."""
    setup = _setup()
    client = signed_in_client(f"{role}1", role=role)
    assert client.get("/api/encounters/").status_code == 403


@pytest.mark.django_db
def test_receptionist_list_sees_schedule_context_only():
    """Permissions table + edge case: a Receptionist sees schedule
    context (patient identity, appointment, status) — no clinical
    content: no reason for visit, no notes, no diagnosis."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _start_ok(doctor, setup["patient"]["id"], walk_in=True)
    receptionist = receptionist_client()
    data = receptionist.get("/api/encounters/").json()
    assert len(data["results"]) == 1
    row = data["results"][0]
    assert row["id"] == enc["id"]
    assert row["patient"]["mrn"] == setup["patient"]["mrn"]
    assert "reason_for_visit" not in row
    assert "notes" not in row
    assert "diagnoses" not in row
    assert "corrections" not in row
    detail = receptionist.get(f"/api/encounters/{enc['id']}/").json()
    assert "reason_for_visit" not in detail
    assert "notes" not in detail


@pytest.mark.django_db
def test_receptionist_cannot_mutate_encounters():
    """Permissions table: Receptionist is read-only schedule context —
    no edit, finalise, or correct."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _start_ok(doctor, setup["patient"]["id"], walk_in=True)
    receptionist = receptionist_client()
    assert receptionist.patch(
        f"/api/encounters/{enc['id']}/",
        {"notes": "Front desk notes"},
        content_type="application/json",
    ).status_code == 403
    assert receptionist.post(
        f"/api/encounters/{enc['id']}/finalize/",
        content_type="application/json",
    ).status_code == 403
    assert receptionist.post(
        f"/api/encounters/{enc['id']}/corrections/",
        {"target": "notes", "new_value": "x", "reason": "y"},
        content_type="application/json",
    ).status_code == 403


@pytest.mark.django_db
def test_future_encounter_datetime_is_refused():
    """FR-021: encounter date/time must not be in the future."""
    setup = _setup()
    doctor = _doctor_client(setup)
    future = (timezone.now() + timedelta(days=1)).isoformat()
    resp = _start(
        doctor, setup["patient"]["id"], walk_in=True, encounter_datetime=future
    )
    assert resp.status_code == 400, resp.content


@pytest.mark.django_db
def test_reason_for_visit_is_required():
    """FR-021: reason for visit is required to save a draft."""
    setup = _setup()
    doctor = _doctor_client(setup)
    resp = doctor.post(
        "/api/encounters/",
        {"patient": setup["patient"]["id"], "walk_in": True},
        content_type="application/json",
    )
    assert resp.status_code == 400, resp.content
    assert "reason_for_visit" in resp.content.decode()


@pytest.mark.django_db
def test_encounter_datetime_defaults_to_now():
    """A Doctor starting an encounter mid-visit need not type the
    current time — it defaults to now."""
    setup = _setup()
    doctor = _doctor_client(setup)
    before = timezone.now()
    data = _start_ok(doctor, setup["patient"]["id"], walk_in=True)
    after = timezone.now()
    from datetime import datetime

    got = datetime.fromisoformat(data["encounter_datetime"].replace("Z", "+00:00"))
    assert before <= got <= after


@pytest.mark.django_db
def test_pagination_and_page_size_cap():
    """FR-024: lists are paginated (default 20, max 100)."""
    setup = _setup()
    doctor = _doctor_client(setup)
    for index in range(2, 5):
        patient = _register_patient(receptionist_client(), index=index)
        enc = _start_ok(doctor, patient["id"], walk_in=True)
        _finalise_ready(doctor, enc["id"])
    # Three encounters total (patients 2, 3, 4 — patient 1 has none
    # in this test). Use the Receptionist's schedule view, which sees
    # all of them.
    receptionist = receptionist_client()
    page1 = receptionist.get("/api/encounters/?page_size=2").json()
    assert len(page1["results"]) == 2
    assert page1["count"] == 3
    page2 = receptionist.get("/api/encounters/?page_size=2&page=2").json()
    assert len(page2["results"]) == 1
    capped = receptionist.get("/api/encounters/?page_size=500").json()
    assert len(capped["results"]) == 3


@pytest.mark.django_db
def test_put_and_delete_are_not_supported():
    """FR-022 / appointments precedent: no PUT (PATCH only) and no
    encounter delete in v1."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _start_ok(doctor, setup["patient"]["id"], walk_in=True)
    assert doctor.put(
        f"/api/encounters/{enc['id']}/",
        {"reason_for_visit": "PUT attempt"},
        content_type="application/json",
    ).status_code == 405
    assert doctor.delete(f"/api/encounters/{enc['id']}/").status_code == 405


@pytest.mark.django_db
def test_diagnoses_append_via_patch():
    """Draft diagnosis entries are separate rows, each with its own
    author and timestamp; PATCH appends, never merges into one block."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _start_ok(doctor, setup["patient"]["id"], walk_in=True)
    resp = doctor.patch(
        f"/api/encounters/{enc['id']}/",
        {"diagnoses": [DIAGNOSIS_TEXT]},
        content_type="application/json",
    )
    assert resp.status_code == 200, resp.content
    resp = doctor.patch(
        f"/api/encounters/{enc['id']}/",
        {"diagnoses": [OTHER_DIAGNOSIS]},
        content_type="application/json",
    )
    assert resp.status_code == 200, resp.content
    data = resp.json()
    assert [d["diagnosis_text"] for d in data["diagnoses"]] == [
        DIAGNOSIS_TEXT,
        OTHER_DIAGNOSIS,
    ]
    assert all(d["author"] == "doctor1" for d in data["diagnoses"])
    assert all(d["created_at"] for d in data["diagnoses"])


@pytest.mark.django_db
def test_remove_diagnosis_from_draft_only():
    """A diagnosis entry can be removed from a draft; once finalised
    it changes only through a correction."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _start_ok(doctor, setup["patient"]["id"], walk_in=True)
    data = doctor.patch(
        f"/api/encounters/{enc['id']}/",
        {"diagnoses": [DIAGNOSIS_TEXT]},
        content_type="application/json",
    ).json()
    entry_id = data["diagnoses"][0]["id"]
    resp = doctor.delete(f"/api/encounters/{enc['id']}/diagnoses/{entry_id}/")
    assert resp.status_code == 204, resp.content
    assert doctor.get(f"/api/encounters/{enc['id']}/").json()["diagnoses"] == []
    # Re-add, finalise, then removal is refused.
    doctor.patch(
        f"/api/encounters/{enc['id']}/",
        {"notes": NOTE_TEXT, "diagnoses": [DIAGNOSIS_TEXT]},
        content_type="application/json",
    )
    _finalise_ready(doctor, enc["id"])
    detail = doctor.get(f"/api/encounters/{enc['id']}/").json()
    entry_id = detail["diagnoses"][0]["id"]
    resp = doctor.delete(f"/api/encounters/{enc['id']}/diagnoses/{entry_id}/")
    assert resp.status_code == 400, resp.content


@pytest.mark.django_db
def test_patch_cannot_clear_reason_for_visit():
    """FR-021: reason for visit stays required — a draft cannot be
    saved with it blanked."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _start_ok(doctor, setup["patient"]["id"], walk_in=True)
    resp = doctor.patch(
        f"/api/encounters/{enc['id']}/",
        {"reason_for_visit": ""},
        content_type="application/json",
    )
    assert resp.status_code == 400, resp.content


@pytest.mark.django_db
def test_encounter_list_filters():
    """FR-024: ?patient=, ?status=, ?date_from/?date_to filter the
    caller's authorised scope."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _start_ok(doctor, setup["patient"]["id"], walk_in=True)
    patient2 = _register_patient(receptionist_client(), index=2)
    _start_ok(doctor, patient2["id"], walk_in=True)
    by_patient = doctor.get(
        f"/api/encounters/?patient={setup['patient']['id']}"
    ).json()
    assert [e["id"] for e in by_patient["results"]] == [enc["id"]]
    by_status = doctor.get("/api/encounters/?status=Finalized").json()
    assert by_status["results"] == []
    today = timezone.now().date().isoformat()
    by_date = doctor.get(f"/api/encounters/?date_from={today}").json()
    assert len(by_date["results"]) == 2
    past = doctor.get("/api/encounters/?date_to=2020-01-01").json()
    assert past["results"] == []


@pytest.mark.django_db
def test_empty_diagnosis_text_is_refused():
    """FR-021: a diagnosis entry with no text is a validation error,
    not an empty row."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _start_ok(doctor, setup["patient"]["id"], walk_in=True)
    resp = doctor.patch(
        f"/api/encounters/{enc['id']}/",
        {"diagnoses": ["  "]},
        content_type="application/json",
    )
    assert resp.status_code == 400, resp.content


@pytest.mark.django_db
def test_encounter_create_returns_clean_error_bodies():
    """FR-023: errors are understandable, with no stack trace and no
    national_id anywhere in the body."""
    setup = _setup()
    doctor = _doctor_client(setup)
    resp = _start(doctor, setup["patient"]["id"], walk_in=True,
                  encounter_datetime=(timezone.now() + timedelta(days=1)).isoformat())
    assert resp.status_code == 400
    body = resp.content.decode()
    assert "Traceback" not in body
    assert "35202" not in body
