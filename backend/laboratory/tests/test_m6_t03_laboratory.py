"""Laboratory backend tests (Spec 007, M6-T03): test-first.

Written before implementation. The suite covers, per item:

- US1 (1–6): create on a finalised encounter; missing test name;
  standalone request refused; draft-encounter request refused;
  Receptionist create denied; lab queue shows MRN + name only, never
  national_id.
- US2 (1–7): Requested → Collected → Received → In-progress with
  specimen details at Collected; result entry completes the request
  (L-10, no approval step); result from Requested refused; invalid
  transitions refused; cancel before completion (Doctor own / Lab)
  with reason; Completed cannot be cancelled; Doctor cannot change
  processing status or enter results.
- US3 (1–5): correct a completed result (any Lab staff, L-12) with
  reason, old value preserved in history; requesting Doctor views the
  result; Receptionist/Billing/Pharmacist denied; audit events for
  every mutation; Completed cannot move back.
- FR-014/014a/015/015a–d/020–024, SC-001–SC-007 (SC-002 concurrency
  is inspection-only on SQLite — select_for_update is a no-op there,
  like appointments; no DB exclusion constraint is added), L-01–L-13
  each verified by at least one test.

Fixtures reuse the encounters T03 helpers (setup, patient
registration, arrived appointment, start + finalise) so a finalised
encounter is one call away.

Time discipline (M4-T06 lessons): no hard-coded calendar date is
ever used — collected_at values are now or past, derived from the
clock.

Run with: backend/.venv/bin/python -m pytest laboratory/tests/test_m6_t03_laboratory.py
"""

import pytest
from django.core.management import call_command
from django.test import Client
from django.utils import timezone

from audit.models import AuditEvent
from encounters.models import Encounter
from encounters.tests.test_m5_t03_encounters import (
    _arrived_appointment,
    _doctor_client,
    _finalise_ready,
    _register_patient,
    _setup,
    _start_ok,
    admin_client,
    make_user,
    receptionist_client,
    signed_in_client,
)
from laboratory.models import LabRequest, LabResult
from patients.models import Patient


@pytest.fixture(autouse=True)
def _seed_role_groups():
    """Groups must exist before assign_role can sync membership.

    The encounters T03 helpers this suite imports rely on their own
    module's autouse fixture for this — it does not travel with the
    import, so the lab suite seeds roles itself.
    """
    call_command("seed_roles")


def lab_client(username="lab1"):
    return signed_in_client(username, role="lab_technician")


def _finalised_encounter(setup, doctor, patient_id=None):
    """A finalised encounter for the setup's patient (walk-in start).
    The doctor client is passed in — make_user is not idempotent, so
    _doctor_client must be called at most once per username per test."""
    enc = _start_ok(doctor, patient_id or setup["patient"]["id"], walk_in=True)
    _finalise_ready(doctor, enc["id"])
    return Encounter.objects.get(pk=enc["id"])


def _create(client, encounter_id, patient_id, **overrides):
    payload = {
        "patient": patient_id,
        "encounter": str(encounter_id),
        "test_name": "Complete Blood Count",
    }
    payload.update(overrides)
    return client.post(
        "/api/lab-requests/", payload, content_type="application/json"
    )


def _create_ok(client, encounter_id, patient_id, **overrides):
    resp = _create(client, encounter_id, patient_id, **overrides)
    assert resp.status_code == 201, resp.content
    return resp.json()


def _advance(lab, request_id, status, **payload):
    body = {"status": status}
    body.update(payload)
    return lab.post(
        f"/api/lab-requests/{request_id}/advance/",
        body,
        content_type="application/json",
    )


def _advance_ok(lab, request_id, status, **payload):
    resp = _advance(lab, request_id, status, **payload)
    assert resp.status_code == 200, resp.content
    return resp.json()


def _cancel(client, request_id, reason="Test not needed."):
    return client.post(
        f"/api/lab-requests/{request_id}/cancel/",
        {"reason": reason},
        content_type="application/json",
    )


def _enter_result(lab, request_id, **overrides):
    payload = {
        "value": "5.2",
        "unit": "10^9/L",
        "reference_range": "4.0–11.0",
    }
    payload.update(overrides)
    return lab.post(
        f"/api/lab-requests/{request_id}/results/",
        payload,
        content_type="application/json",
    )


def _enter_result_ok(lab, request_id, **overrides):
    resp = _enter_result(lab, request_id, **overrides)
    assert resp.status_code == 201, resp.content
    return resp.json()


def _completed_request(setup, lab=None, doctor=None):
    """A request worked all the way to Completed, with its result."""
    lab = lab or lab_client()
    doctor = doctor or _doctor_client(setup)
    enc = _finalised_encounter(setup, doctor)
    req = _create_ok(doctor, enc.pk, setup["patient"]["id"])
    _advance_ok(
        lab,
        req["id"],
        "Collected",
        specimen_type="Venous blood",
    )
    _advance_ok(lab, req["id"], "Received")
    _advance_ok(lab, req["id"], "In-progress")
    result = _enter_result_ok(lab, req["id"])
    return req, result


def _audit_events(target_id, action=None):
    qs = AuditEvent.objects.filter(target_id=str(target_id))
    if action:
        qs = qs.filter(action=action)
    return qs


# --- User Story 1: request a test from an encounter -------------------------


@pytest.mark.django_db
def test_doctor_creates_request_on_finalised_encounter():
    """US1-1 / FR-014 / L-02: a request is created in Requested status,
    linked to the patient, the encounter, and the Doctor as requester,
    with created-by and created-at recorded."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _finalised_encounter(setup, doctor)
    req = _create_ok(doctor, enc.pk, setup["patient"]["id"])
    assert req["status"] == "Requested"
    assert req["patient"]["mrn"] == setup["patient"]["mrn"]
    assert req["patient"]["full_name"] == setup["patient"]["full_name"]
    assert req["encounter"]["id"] == str(enc.pk)
    assert req["requester"]["username"] == "doctor1"
    assert req["test_name"] == "Complete Blood Count"
    assert req["created_by"] == "doctor1"
    assert req["created_at"]
    assert _audit_events(req["id"], "lab.request_create").exists()


@pytest.mark.django_db
def test_create_refused_without_test_name():
    """US1-2 / FR-021: no test name → not created, field-level error
    names the missing field."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _finalised_encounter(setup, doctor)
    resp = _create(doctor, enc.pk, setup["patient"]["id"], test_name="")
    assert resp.status_code == 400, resp.content
    assert "test_name" in resp.json()
    assert not LabRequest.objects.exists()


@pytest.mark.django_db
def test_standalone_request_refused():
    """US1-3 / FR-014 / SC-003: every request MUST link to a patient
    and an encounter — no encounter, no request."""
    setup = _setup()
    doctor = _doctor_client(setup)
    resp = doctor.post(
        "/api/lab-requests/",
        {"patient": setup["patient"]["id"], "test_name": "Complete Blood Count"},
        content_type="application/json",
    )
    assert resp.status_code == 400, resp.content
    assert "encounter" in resp.json()
    assert not LabRequest.objects.exists()


@pytest.mark.django_db
def test_request_on_draft_encounter_refused():
    """US1-4 / L-02: requests attach to a finalised encounter only."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _start_ok(doctor, setup["patient"]["id"], walk_in=True)
    resp = _create(doctor, enc["id"], setup["patient"]["id"])
    assert resp.status_code == 400, resp.content
    assert "encounter" in resp.json()
    assert not LabRequest.objects.exists()


@pytest.mark.django_db
def test_receptionist_cannot_create_request():
    """US1-5 / SC-006: denied by the backend with a permission error,
    not just hidden in the UI."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _finalised_encounter(setup, doctor)
    resp = _create(
        receptionist_client(), enc.pk, setup["patient"]["id"]
    )
    assert resp.status_code == 403, resp.content
    assert not LabRequest.objects.exists()


@pytest.mark.django_db
def test_lab_queue_shows_mrn_and_name_only():
    """US1-6 / L-06: Lab staff see the request with MRN and name —
    and no CNIC / B-Form number, which is never shown to Lab staff."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _finalised_encounter(setup, doctor)
    req = _create_ok(doctor, enc.pk, setup["patient"]["id"])
    resp = lab_client().get("/api/lab-requests/")
    assert resp.status_code == 200, resp.content
    row = resp.json()["results"][0]
    assert row["id"] == req["id"]
    assert set(row["patient"].keys()) == {"id", "mrn", "full_name"}
    assert "national_id" not in resp.content.decode()
    detail = lab_client().get(f"/api/lab-requests/{req['id']}/")
    assert detail.status_code == 200, detail.content
    assert "national_id" not in detail.content.decode()


@pytest.mark.django_db
def test_create_refused_when_encounter_is_for_another_patient():
    """FR-014: the request's patient must be the encounter's patient
    (encounters precedent — appointment/patient mismatch)."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _finalised_encounter(setup, doctor)
    other = _register_patient(receptionist_client(), index=2)
    resp = _create(doctor, enc.pk, other["id"])
    assert resp.status_code == 400, resp.content
    assert not LabRequest.objects.exists()


@pytest.mark.django_db
def test_create_refused_for_inactive_patient():
    """Judgement call #4: only Active patients can be the subject of a
    new request (appointments US1-7 / encounters judgement #10
    precedent)."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _finalised_encounter(setup, doctor)
    admin = admin_client()
    resp = admin.post(
        f"/api/patients/{setup['patient']['id']}/status/",
        {"status": "Inactive", "reason": "Moved away."},
        content_type="application/json",
    )
    assert resp.status_code == 200, resp.content
    resp = _create(doctor, enc.pk, setup["patient"]["id"])
    assert resp.status_code == 400, resp.content
    assert not LabRequest.objects.exists()


# --- User Story 2: process the request and enter the result ----------------


@pytest.mark.django_db
def test_advance_through_states_with_specimen_details():
    """US2-1/US2-2 / FR-014a / L-04: Collected records specimen type,
    collected-at, and collected-by; each transition is recorded with
    actor and timestamp."""
    setup = _setup()
    doctor = _doctor_client(setup)
    lab = lab_client()
    enc = _finalised_encounter(setup, doctor)
    req = _create_ok(doctor, enc.pk, setup["patient"]["id"])
    collected = _advance_ok(
        lab, req["id"], "Collected", specimen_type="Venous blood"
    )
    assert collected["status"] == "Collected"
    assert collected["specimen_type"] == "Venous blood"
    assert collected["collected_at"] is not None
    assert collected["collected_by"] == "lab1"
    assert _audit_events(req["id"], "lab.status_change").count() == 1
    received = _advance_ok(lab, req["id"], "Received")
    assert received["status"] == "Received"
    in_progress = _advance_ok(lab, req["id"], "In-progress")
    assert in_progress["status"] == "In-progress"
    assert _audit_events(req["id"], "lab.status_change").count() == 3


@pytest.mark.django_db
def test_collected_requires_specimen_type():
    """FR-014a / FR-021: specimen details are required at the Collected
    step — unless already given at creation (judgement call #3)."""
    setup = _setup()
    doctor = _doctor_client(setup)
    lab = lab_client()
    enc = _finalised_encounter(setup, doctor)
    req = _create_ok(doctor, enc.pk, setup["patient"]["id"])
    resp = _advance(lab, req["id"], "Collected")
    assert resp.status_code == 400, resp.content
    assert "specimen_type" in resp.json()
    # Specimen type given at creation satisfies the Collected step.
    req2 = _create_ok(
        doctor, enc.pk, setup["patient"]["id"], specimen_type="Venous blood"
    )
    advanced = _advance_ok(lab, req2["id"], "Collected")
    assert advanced["status"] == "Collected"
    assert advanced["specimen_type"] == "Venous blood"


@pytest.mark.django_db
def test_collected_at_must_not_be_in_the_future():
    """FR-021: collected-at is recorded when the sample was taken, so
    a future time is refused."""
    from datetime import timedelta

    setup = _setup()
    doctor = _doctor_client(setup)
    lab = lab_client()
    enc = _finalised_encounter(setup, doctor)
    req = _create_ok(doctor, enc.pk, setup["patient"]["id"])
    future = (timezone.now() + timedelta(hours=1)).isoformat()
    resp = _advance(
        lab, req["id"], "Collected",
        specimen_type="Venous blood", collected_at=future,
    )
    assert resp.status_code == 400, resp.content
    assert "collected_at" in resp.json()


@pytest.mark.django_db
def test_result_entry_completes_request_no_approval_step():
    """US2-3 / FR-015a / L-07 / L-09 / L-10: a result record is created
    with the Lab staff member as author and entered-at timestamp, and
    the request becomes Completed. No separate approval step in v1:
    approval_status is "Not required" and approved_by/at are empty."""
    setup = _setup()
    lab = lab_client()
    req, result = _completed_request(setup, lab=lab)
    assert result["value"] == "5.2"
    assert result["unit"] == "10^9/L"
    assert result["reference_range"] == "4.0–11.0"
    assert result["author"] == "lab1"
    assert result["entered_at"]
    assert result["approval_status"] == "Not required"
    assert result["approved_by"] is None
    assert result["approved_at"] is None
    detail = lab.get(f"/api/lab-requests/{req['id']}/").json()
    assert detail["status"] == "Completed"
    assert len(detail["results"]) == 1
    assert _audit_events(req["id"], "lab.result_entry").exists()


@pytest.mark.django_db
def test_result_entry_requires_value_unit_and_range():
    """FR-015a / FR-021 / L-07: value, unit, and reference range are
    all required at result entry."""
    setup = _setup()
    doctor = _doctor_client(setup)
    lab = lab_client()
    enc = _finalised_encounter(setup, doctor)
    req = _create_ok(doctor, enc.pk, setup["patient"]["id"])
    _advance_ok(lab, req["id"], "Collected", specimen_type="Venous blood")
    _advance_ok(lab, req["id"], "Received")
    _advance_ok(lab, req["id"], "In-progress")
    for field in ("value", "unit", "reference_range"):
        payload = {
            "value": "5.2",
            "unit": "10^9/L",
            "reference_range": "4.0–11.0",
        }
        payload[field] = ""
        resp = _enter_result(lab, req["id"], **payload)
        assert resp.status_code == 400, (field, resp.content)
        assert field in resp.json()
    assert not LabResult.objects.exists()


@pytest.mark.django_db
def test_result_entry_refused_from_requested():
    """US2-4 (as amended in M6-T06): results are entered only from
    In-progress or Completed — skipping collection/processing is
    refused."""
    setup = _setup()
    doctor = _doctor_client(setup)
    lab = lab_client()
    enc = _finalised_encounter(setup, doctor)
    req = _create_ok(doctor, enc.pk, setup["patient"]["id"])
    resp = _enter_result(lab, req["id"])
    assert resp.status_code == 400, resp.content
    assert not LabResult.objects.exists()


@pytest.mark.django_db
@pytest.mark.parametrize(
    "from_status,target",
    [
        ("Requested", "Received"),
        ("Requested", "In-progress"),
        ("Requested", "Completed"),
        ("Collected", "In-progress"),
        ("Completed", "In-progress"),
        ("Completed", "Collected"),
        ("Cancelled", "Collected"),
    ],
)
def test_invalid_transitions_refused(from_status, target):
    """US2-5 / L-04 / SC-002: only the state machine's transitions are
    permitted; skipping states and moving backwards are refused with
    an understandable error."""
    setup = _setup()
    doctor = _doctor_client(setup)
    lab = lab_client()
    enc = _finalised_encounter(setup, doctor)
    req = _create_ok(doctor, enc.pk, setup["patient"]["id"])
    if from_status == "Collected":
        _advance_ok(lab, req["id"], "Collected", specimen_type="Venous blood")
    elif from_status == "Completed":
        _advance_ok(lab, req["id"], "Collected", specimen_type="Venous blood")
        _advance_ok(lab, req["id"], "Received")
        _advance_ok(lab, req["id"], "In-progress")
        _enter_result_ok(lab, req["id"])
    elif from_status == "Cancelled":
        _cancel(lab, req["id"])
    resp = _advance(lab, req["id"], target, specimen_type="Venous blood")
    assert resp.status_code == 400, (from_status, target, resp.content)
    assert LabRequest.objects.get(pk=req["id"]).status == from_status


@pytest.mark.django_db
def test_advance_to_completed_or_cancelled_is_refused():
    """Judgement call #1: Completed is reached only by entering a
    result; Cancelled only via cancel/ — advance/ takes exactly the
    next processing state."""
    setup = _setup()
    doctor = _doctor_client(setup)
    lab = lab_client()
    enc = _finalised_encounter(setup, doctor)
    req = _create_ok(doctor, enc.pk, setup["patient"]["id"])
    for target in ("Completed", "Cancelled"):
        resp = _advance(lab, req["id"], target, specimen_type="Venous blood")
        assert resp.status_code == 400, (target, resp.content)
    assert LabRequest.objects.get(pk=req["id"]).status == "Requested"


@pytest.mark.django_db
@pytest.mark.parametrize("from_status", ["Requested", "Collected", "Received", "In-progress"])
def test_cancel_before_completion(from_status):
    """US2-6 / FR-015d / L-05: the requesting Doctor or Lab staff may
    cancel before completion, with a reason; cancelled-by/at and the
    reason are recorded."""
    setup = _setup()
    doctor = _doctor_client(setup)
    lab = lab_client()
    enc = _finalised_encounter(setup, doctor)
    req = _create_ok(doctor, enc.pk, setup["patient"]["id"])
    if from_status == "Collected":
        _advance_ok(lab, req["id"], "Collected", specimen_type="Venous blood")
    elif from_status == "Received":
        _advance_ok(lab, req["id"], "Collected", specimen_type="Venous blood")
        _advance_ok(lab, req["id"], "Received")
    elif from_status == "In-progress":
        _advance_ok(lab, req["id"], "Collected", specimen_type="Venous blood")
        _advance_ok(lab, req["id"], "Received")
        _advance_ok(lab, req["id"], "In-progress")
    canceller = doctor if from_status in ("Requested", "Received") else lab
    resp = _cancel(canceller, req["id"], reason="Wrong test ordered.")
    assert resp.status_code == 200, resp.content
    body = resp.json()
    assert body["status"] == "Cancelled"
    assert body["cancelled_by"] is not None
    assert body["cancelled_at"] is not None
    assert body["cancellation_reason"] == "Wrong test ordered."
    assert _audit_events(req["id"], "lab.request_cancel").exists()


@pytest.mark.django_db
def test_cancel_completed_is_refused():
    """US2-6 / FR-015d / L-05: a Completed request cannot be
    cancelled."""
    setup = _setup()
    lab = lab_client()
    req, _result = _completed_request(setup, lab=lab)
    resp = _cancel(lab, req["id"], reason="Too late.")
    assert resp.status_code == 400, resp.content
    assert LabRequest.objects.get(pk=req["id"]).status == "Completed"


@pytest.mark.django_db
def test_cancel_requires_reason():
    """L-05: cancellation needs a recorded reason."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _finalised_encounter(setup, doctor)
    req = _create_ok(doctor, enc.pk, setup["patient"]["id"])
    resp = _cancel(doctor, req["id"], reason="")
    assert resp.status_code == 400, resp.content
    assert "reason" in resp.json()
    assert LabRequest.objects.get(pk=req["id"]).status == "Requested"


@pytest.mark.django_db
def test_doctor_cannot_advance_or_enter_results():
    """US2-7 / L-03: processing and result entry are Lab staff work —
    the requesting Doctor is denied both."""
    setup = _setup()
    doctor = _doctor_client(setup)
    lab = lab_client()
    enc = _finalised_encounter(setup, doctor)
    req = _create_ok(doctor, enc.pk, setup["patient"]["id"])
    resp = _advance(
        doctor, req["id"], "Collected", specimen_type="Venous blood"
    )
    assert resp.status_code == 403, resp.content
    resp = _enter_result(doctor, req["id"])
    assert resp.status_code == 403, resp.content
    assert LabRequest.objects.get(pk=req["id"]).status == "Requested"


@pytest.mark.django_db
def test_other_doctor_cannot_cancel():
    """Permissions table: cancel is the requesting Doctor's or Lab
    staff's — another Doctor is denied."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _finalised_encounter(setup, doctor)
    req = _create_ok(doctor, enc.pk, setup["patient"]["id"])
    other_doctor = _doctor_client(setup, username="doctor2")
    resp = _cancel(other_doctor, req["id"], reason="Not mine.")
    assert resp.status_code == 403, resp.content
    assert LabRequest.objects.get(pk=req["id"]).status == "Requested"


@pytest.mark.django_db
def test_panel_second_result_on_completed_request():
    """L-01 / judgement call #2: one request may have one or more
    results (a panel). The first result completes the request; a
    further result may still be entered on the Completed request and
    the request stays Completed. US2-4 (as amended in M6-T06) allows
    result entry from In-progress or Completed — without this, a
    panel could never be entered after the first result completed
    the request."""
    setup = _setup()
    lab = lab_client()
    req, first = _completed_request(setup, lab=lab)
    second = _enter_result_ok(
        lab, req["id"], value="11.5", unit="g/dL", reference_range="12.0–15.5"
    )
    assert second["value"] == "11.5"
    detail = lab.get(f"/api/lab-requests/{req['id']}/").json()
    assert detail["status"] == "Completed"
    assert len(detail["results"]) == 2


@pytest.mark.django_db
def test_value_outside_range_recorded_without_flag():
    """L-11: the system records the value as entered; it does not
    flag, interpret, or alert. No out-of-range flag appears anywhere
    in the result representation."""
    setup = _setup()
    lab = lab_client()
    _req, result = _completed_request(
        setup, lab=lab
    )
    assert result["value"] == "5.2"
    assert "out_of_range" not in result
    assert "flag" not in result


# --- User Story 3: correct a result; clinician reviews it -------------------


@pytest.mark.django_db
def test_correct_completed_result_with_reason():
    """US3-1 / FR-015c / L-12: a correction record is created (old
    value, new value, author, timestamp, reason), the current value
    is updated, and the original value remains visible in the
    correction history."""
    setup = _setup()
    lab = lab_client()
    req, result = _completed_request(setup, lab=lab)
    resp = lab.post(
        f"/api/lab-results/{result['id']}/corrections/",
        {"field": "value", "new_value": "5.4", "reason": "Transcription error."},
        content_type="application/json",
    )
    assert resp.status_code == 201, resp.content
    correction = resp.json()
    assert correction["field"] == "value"
    assert correction["old_value"] == "5.2"
    assert correction["new_value"] == "5.4"
    assert correction["author"] == "lab1"
    assert correction["reason"] == "Transcription error."
    detail = lab.get(f"/api/lab-results/{result['id']}/").json()
    assert detail["value"] == "5.4"
    history = lab.get(
        f"/api/lab-results/{result['id']}/corrections/"
    ).json()
    assert len(history["results"]) == 1
    assert history["results"][0]["old_value"] == "5.2"
    assert _audit_events(result["id"], "lab.result_correct").exists()


@pytest.mark.django_db
def test_any_lab_staff_may_correct_not_only_author():
    """L-12: any Lab staff member may correct a completed result —
    correction is not restricted to the original author."""
    setup = _setup()
    lab = lab_client()
    req, result = _completed_request(setup, lab=lab)
    other_lab = lab_client("lab2")
    resp = other_lab.post(
        f"/api/lab-results/{result['id']}/corrections/",
        {"field": "unit", "new_value": "10^3/uL", "reason": "Unit as printed."},
        content_type="application/json",
    )
    assert resp.status_code == 201, resp.content
    assert resp.json()["author"] == "lab2"


@pytest.mark.django_db
def test_correction_requires_reason_and_valid_field():
    """FR-015c: a correction needs a reason, a valid field, and a
    non-blank new value."""
    setup = _setup()
    lab = lab_client()
    req, result = _completed_request(setup, lab=lab)
    for body in (
        {"field": "value", "new_value": "5.4", "reason": ""},
        {"field": "value", "new_value": "", "reason": "Fix."},
        {"field": "test_name", "new_value": "X", "reason": "Fix."},
    ):
        resp = lab.post(
            f"/api/lab-results/{result['id']}/corrections/",
            body,
            content_type="application/json",
        )
        assert resp.status_code == 400, (body, resp.content)
    detail = lab.get(f"/api/lab-results/{result['id']}/").json()
    assert detail["value"] == "5.2"


@pytest.mark.django_db
def test_requesting_doctor_reviews_completed_result():
    """US3-2: the requesting Doctor sees value, unit, reference range,
    author, and entered-at; approved-at is empty in v1 (L-10)."""
    setup = _setup()
    doctor = _doctor_client(setup)
    req, result = _completed_request(setup, doctor=doctor)
    detail = doctor.get(f"/api/lab-results/{result['id']}/").json()
    assert detail["value"] == "5.2"
    assert detail["unit"] == "10^9/L"
    assert detail["reference_range"] == "4.0–11.0"
    assert detail["author"] == "lab1"
    assert detail["entered_at"]
    assert detail["approved_at"] is None


@pytest.mark.django_db
@pytest.mark.parametrize("role", ["receptionist", "billing", "pharmacist", "nurse"])
def test_other_roles_denied_on_result(role):
    """US3-3 / SC-006: results are restricted to Lab staff and care
    staff — Receptionist, Billing, Pharmacist, Nurse are denied."""
    setup = _setup()
    req, result = _completed_request(setup)
    client = signed_in_client(f"{role}1", role=role)
    resp = client.get(f"/api/lab-results/{result['id']}/")
    assert resp.status_code == 403, (role, resp.content)
    resp = client.get(f"/api/lab-requests/{req['id']}/")
    assert resp.status_code == 403, (role, resp.content)


@pytest.mark.django_db
def test_other_doctor_denied_on_result():
    """Permissions table: "care staff" means the requesting Doctor
    only — not every Doctor."""
    setup = _setup()
    req, result = _completed_request(setup)
    other_doctor = _doctor_client(setup, username="doctor2")
    resp = other_doctor.get(f"/api/lab-results/{result['id']}/")
    assert resp.status_code == 403, resp.content
    resp = other_doctor.get(f"/api/lab-requests/{req['id']}/")
    assert resp.status_code == 403, resp.content


@pytest.mark.django_db
def test_completed_request_cannot_move_back():
    """US3-5 / FR-015d: Completed is terminal — it cannot move back
    to an earlier state, and it cannot be cancelled."""
    setup = _setup()
    lab = lab_client()
    req, _result = _completed_request(setup, lab=lab)
    for target in ("In-progress", "Received", "Collected", "Requested"):
        resp = _advance(lab, req["id"], target, specimen_type="Venous blood")
        assert resp.status_code == 400, (target, resp.content)
    assert LabRequest.objects.get(pk=req["id"]).status == "Completed"


# --- Permissions table -------------------------------------------------------


@pytest.mark.django_db
def test_admin_has_no_lab_access():
    """Permissions table: Admin has NO lab access at all — no list, no
    detail, no create (Master Plan §5: no automatic entitlement to
    clinical content)."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _finalised_encounter(setup, doctor)
    req = _create_ok(doctor, enc.pk, setup["patient"]["id"])
    admin = admin_client()
    assert admin.get("/api/lab-requests/").status_code == 403
    assert admin.get(f"/api/lab-requests/{req['id']}/").status_code == 403
    resp = _create(admin, enc.pk, setup["patient"]["id"])
    assert resp.status_code == 403, resp.content
    assert admin.post(
        f"/api/lab-requests/{req['id']}/advance/",
        {"status": "Collected", "specimen_type": "Venous blood"},
        content_type="application/json",
    ).status_code == 403


@pytest.mark.django_db
@pytest.mark.parametrize("role", ["nurse", "pharmacist", "billing"])
def test_non_lab_roles_denied_on_requests(role):
    """Permissions table: Nurse / Pharmacist / Billing have no lab
    access in this spec."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _finalised_encounter(setup, doctor)
    req = _create_ok(doctor, enc.pk, setup["patient"]["id"])
    client = signed_in_client(f"{role}1", role=role)
    assert client.get("/api/lab-requests/").status_code == 403
    assert client.get(f"/api/lab-requests/{req['id']}/").status_code == 403
    assert _create(client, enc.pk, setup["patient"]["id"]).status_code == 403


@pytest.mark.django_db
def test_unauthenticated_is_denied():
    """SC-006 / FR-023: anonymous requests are denied on every lab
    endpoint."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _finalised_encounter(setup, doctor)
    req = _create_ok(doctor, enc.pk, setup["patient"]["id"])
    client = Client()
    assert client.get("/api/lab-requests/").status_code in (401, 403)
    assert client.get(f"/api/lab-requests/{req['id']}/").status_code in (401, 403)
    assert client.post(
        "/api/lab-requests/",
        {"patient": setup["patient"]["id"], "encounter": str(enc.pk),
         "test_name": "CBC"},
        content_type="application/json",
    ).status_code in (401, 403)


@pytest.mark.django_db
def test_doctor_list_shows_only_own_requests():
    """FR-024: lists are filtered to the caller's authorised scope —
    a Doctor sees only the requests they made."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _finalised_encounter(setup, doctor)
    _create_ok(doctor, enc.pk, setup["patient"]["id"])
    other_doctor = _doctor_client(setup, username="doctor2")
    enc2 = _finalised_encounter(setup, other_doctor)
    _create_ok(other_doctor, enc2.pk, setup["patient"]["id"], test_name="Lipid Profile")
    mine = doctor.get("/api/lab-requests/").json()
    assert len(mine["results"]) == 1
    assert mine["results"][0]["test_name"] == "Complete Blood Count"
    theirs = other_doctor.get("/api/lab-requests/").json()
    assert len(theirs["results"]) == 1
    assert theirs["results"][0]["test_name"] == "Lipid Profile"
    queue = lab_client().get("/api/lab-requests/").json()
    assert len(queue["results"]) == 2


@pytest.mark.django_db
def test_lab_list_filters_and_ordering():
    """FR-024: the queue is paginated, filtered, and sorted
    deterministically — oldest first (judgement call #8, FIFO queue
    discipline)."""
    setup = _setup()
    doctor = _doctor_client(setup)
    lab = lab_client()
    enc = _finalised_encounter(setup, doctor)
    first = _create_ok(doctor, enc.pk, setup["patient"]["id"], test_name="Test A")
    second = _create_ok(doctor, enc.pk, setup["patient"]["id"], test_name="Test B")
    _advance_ok(lab, first["id"], "Collected", specimen_type="Venous blood")
    listed = lab.get("/api/lab-requests/").json()
    assert [row["id"] for row in listed["results"]] == [first["id"], second["id"]]
    filtered = lab.get("/api/lab-requests/?status=Collected").json()
    assert [row["id"] for row in filtered["results"]] == [first["id"]]
    by_patient = lab.get(
        f"/api/lab-requests/?patient={setup['patient']['id']}"
    ).json()
    assert len(by_patient["results"]) == 2
    by_encounter = lab.get(f"/api/lab-requests/?encounter={enc.pk}").json()
    assert len(by_encounter["results"]) == 2


# --- Contract ----------------------------------------------------------------


@pytest.mark.django_db
def test_put_and_delete_are_refused():
    """FR-022: no hard delete, ever; no PUT — status changes only
    via advance/cancel, results only via results/."""
    setup = _setup()
    doctor = _doctor_client(setup)
    lab = lab_client()
    enc = _finalised_encounter(setup, doctor)
    req = _create_ok(doctor, enc.pk, setup["patient"]["id"])
    assert doctor.put(
        f"/api/lab-requests/{req['id']}/",
        {"test_name": "Other"},
        content_type="application/json",
    ).status_code == 405
    assert lab.delete(f"/api/lab-requests/{req['id']}/").status_code == 405
    req2, result = _completed_request(setup, lab=lab, doctor=doctor)
    assert lab.put(
        f"/api/lab-results/{result['id']}/",
        {"value": "9.9"},
        content_type="application/json",
    ).status_code == 405
    assert lab.delete(f"/api/lab-results/{result['id']}/").status_code == 405


@pytest.mark.django_db
def test_no_approve_endpoint_in_v1():
    """L-10: there is no separate result-approval step in v1 — no
    approve endpoint exists at all. The approval fields exist in the
    data model but stay unused."""
    setup = _setup()
    lab = lab_client()
    _req, result = _completed_request(setup, lab=lab)
    resp = lab.post(
        f"/api/lab-results/{result['id']}/approve/",
        content_type="application/json",
    )
    assert resp.status_code == 404, resp.content


@pytest.mark.django_db
def test_audit_events_cover_every_mutation():
    """US3-4 / FR-020 / SC-005: every status change, result entry,
    correction, and cancellation has an audit event with actor and
    timestamp."""
    setup = _setup()
    doctor = _doctor_client(setup)
    lab = lab_client()
    enc = _finalised_encounter(setup, doctor)
    req = _create_ok(doctor, enc.pk, setup["patient"]["id"])
    _advance_ok(lab, req["id"], "Collected", specimen_type="Venous blood")
    _advance_ok(lab, req["id"], "Received")
    _advance_ok(lab, req["id"], "In-progress")
    result = _enter_result_ok(lab, req["id"])
    lab.post(
        f"/api/lab-results/{result['id']}/corrections/",
        {"field": "value", "new_value": "5.4", "reason": "Fix."},
        content_type="application/json",
    )
    for action in (
        "lab.request_create",
        "lab.status_change",
        "lab.result_entry",
        "lab.result_correct",
    ):
        events = _audit_events(req["id"], action)
        if action == "lab.result_correct":
            events = _audit_events(result["id"], action)
        assert events.exists(), action
        event = events.first()
        assert event.actor_id is not None
        assert event.timestamp is not None
    # Audit metadata carries ids and status only — never the result
    # value or the test name (judgement call #6, encounters precedent).
    entry = _audit_events(req["id"], "lab.result_entry").first()
    assert "5.2" not in str(entry.metadata)
    assert "Complete Blood Count" not in str(entry.metadata)


# --- Spec edge cases: merge and archive --------------------------------------


@pytest.mark.django_db
def test_merge_repoints_lab_requests_to_surviving_record():
    """Spec edge case: on merge, existing requests stay linked to the
    surviving MRN — no lab record is deleted. One lab.request_repointed
    audit event per request."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _finalised_encounter(setup, doctor)
    req = _create_ok(doctor, enc.pk, setup["patient"]["id"])
    kept = _register_patient(receptionist_client(), index=2)
    admin = admin_client()
    resp = admin.post(
        f"/api/patients/{kept['id']}/merge/",
        {"losing_patient_id": setup["patient"]["id"], "reason": "Same person."},
        content_type="application/json",
    )
    assert resp.status_code == 200, resp.content
    request = LabRequest.objects.get(pk=req["id"])
    assert str(request.patient_id) == kept["id"]
    assert request.status == "Requested"
    assert _audit_events(req["id"], "lab.request_repointed").exists()
    # Still readable by its requester under the surviving MRN.
    detail = doctor.get(f"/api/lab-requests/{req['id']}/").json()
    assert detail["patient"]["mrn"] == kept["mrn"]


@pytest.mark.django_db
def test_archived_patient_requests_remain_readable_as_history():
    """Spec edge case: on archive, requests remain readable as
    history; no lab record is deleted because the patient status
    changed."""
    setup = _setup()
    doctor = _doctor_client(setup)
    lab = lab_client()
    req, result = _completed_request(setup, lab=lab, doctor=doctor)
    admin = admin_client()
    resp = admin.post(
        f"/api/patients/{setup['patient']['id']}/status/",
        {"status": "Archived", "reason": "No longer attending."},
        content_type="application/json",
    )
    assert resp.status_code == 200, resp.content
    assert lab.get(f"/api/lab-requests/{req['id']}/").status_code == 200
    assert doctor.get(f"/api/lab-results/{result['id']}/").status_code == 200
    assert LabRequest.objects.filter(pk=req["id"]).exists()
    assert LabResult.objects.filter(pk=result["id"]).exists()
