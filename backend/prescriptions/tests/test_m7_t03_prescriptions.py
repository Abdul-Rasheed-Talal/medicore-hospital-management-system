"""Prescription backend tests (Spec 006, M7-T03): test-first.

Written before implementation. The suite covers, per item:

- US1 (1-6): create a structured Draft on the Doctor's own
  finalised encounter; each required field missing/blank refused;
  draft-encounter and standalone creation refused; another Doctor's
  encounter refused with 403 and no leak (P-13); Receptionist create
  denied.
- US2 (1-6): prescriber edits a Draft, finalises it, cancels Draft
  or Finalized with a reason; Finalized/Cancelled edits refused;
  Cancelled terminal; another Doctor cannot finalise/cancel (P-07).
- US3 (1-4): own-only list/history with statuses and cancellation
  reason; every non-Doctor role and another Doctor denied;
  audit events for create/finalize/cancel with no medication text
  in metadata.
- FR-013/013a-d, FR-020-024, SC-001-SC-007, P-01-P-13 each verified
  by at least one test. Duplicate medication records are allowed
  with no warning (P-08/P-11); no catalog/safety/print behaviour
  exists to test beyond the plain free-text record (SC-006 review).
- Patient merge: Draft/Finalized/Cancelled prescriptions re-point
  to the surviving patient with one prescription.repointed audit
  event each, encounter link unchanged, merge never refused.

Fixtures reuse the encounters T03 helpers (setup, patient
registration, walk-in start + finalise) so a finalised encounter is
one call away, mirroring the laboratory T03 suite.

Run with: backend/.venv/bin/python -m pytest prescriptions/tests/test_m7_t03_prescriptions.py
"""

import json
from datetime import timedelta

import pytest
from django.core.management import call_command
from django.db import IntegrityError, transaction
from django.test import Client
from django.utils import timezone

from audit.models import AuditEvent
from encounters.models import Encounter
from encounters.tests.test_m5_t03_encounters import (
    _doctor_client,
    _finalise_ready,
    _register_patient,
    _setup,
    _start_ok,
    admin_client,
    receptionist_client,
    signed_in_client,
)
from patients.models import Patient
from prescriptions.models import Prescription

MEDICATION = {
    "medication_name": "Paracetamol",
    "strength": "500 mg",
    "dosage": "1 tablet",
    "route": "Oral",
    "frequency": "twice daily",
    "duration": "7 days",
    "instructions": "Take after food.",
}

REQUIRED_FIELDS = (
    "medication_name",
    "strength",
    "dosage",
    "route",
    "frequency",
    "duration",
)

NON_DOCTOR_ROLES = (
    "admin",
    "receptionist",
    "nurse",
    "lab_technician",
    "pharmacist",
    "billing",
)


@pytest.fixture(autouse=True)
def _seed_role_groups():
    """Groups must exist before assign_role can sync membership
    (the encounters helpers' own autouse fixture does not travel
    with the import — laboratory precedent)."""
    call_command("seed_roles")


def _finalised_encounter(setup, doctor, patient_id=None):
    """A finalised encounter for the setup's patient (walk-in start).
    The doctor client is passed in — _doctor_client must be called
    at most once per username per test."""
    enc = _start_ok(doctor, patient_id or setup["patient"]["id"], walk_in=True)
    _finalise_ready(doctor, enc["id"])
    return Encounter.objects.get(pk=enc["id"])


def _create(client, encounter_id, **overrides):
    payload = {"encounter": str(encounter_id)}
    payload.update(MEDICATION)
    payload.update(overrides)
    return client.post(
        "/api/prescriptions/", payload, content_type="application/json"
    )


def _create_ok(client, encounter_id, **overrides):
    resp = _create(client, encounter_id, **overrides)
    assert resp.status_code == 201, resp.content
    return resp.json()


def _finalize(client, prescription_id):
    return client.post(
        f"/api/prescriptions/{prescription_id}/finalize/",
        {},
        content_type="application/json",
    )


def _cancel(client, prescription_id, reason="No longer needed."):
    return client.post(
        f"/api/prescriptions/{prescription_id}/cancel/",
        {"reason": reason},
        content_type="application/json",
    )


def _audit_events(prescription_id, action=None):
    qs = AuditEvent.objects.filter(
        target_type="Prescription", target_id=str(prescription_id)
    )
    if action:
        qs = qs.filter(action=action)
    return qs


# --- US1: create a structured draft ---------------------------------------


@pytest.mark.django_db
def test_doctor_creates_draft_on_own_finalised_encounter():
    """US1-1 / FR-013 / SC-001/SC-003: 201 Draft, linked to
    encounter + patient + prescriber, structured fields intact,
    created-by/at recorded, audit event written."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _finalised_encounter(setup, doctor)
    data = _create_ok(doctor, enc.pk)
    assert data["status"] == "Draft"
    assert data["encounter"]["id"] == str(enc.pk)
    assert data["encounter"]["status"] == "Finalized"
    assert data["patient"]["id"] == setup["patient"]["id"]
    assert data["patient"]["mrn"] == setup["patient"]["mrn"]
    assert data["prescriber"]["username"] == "doctor1"
    for field, value in MEDICATION.items():
        assert data[field] == value
    assert data["created_by"] == "doctor1"
    assert data["created_at"]
    assert data["finalised_by"] is None
    assert data["finalised_at"] is None
    assert data["cancelled_by"] is None
    assert data["cancelled_at"] is None
    assert data["cancellation_reason"] == ""
    assert _audit_events(data["id"], "prescription.create").exists()


@pytest.mark.django_db
@pytest.mark.parametrize("field", REQUIRED_FIELDS)
def test_create_missing_required_field_refused(field):
    """US1-2 / FR-013a / P-01: each required structured field
    missing is a field-level 400 and creates nothing."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _finalised_encounter(setup, doctor)
    payload = {"encounter": str(enc.pk)}
    payload.update(MEDICATION)
    del payload[field]
    resp = doctor.post(
        "/api/prescriptions/", payload, content_type="application/json"
    )
    assert resp.status_code == 400, resp.content
    assert field in resp.json()
    assert Prescription.objects.count() == 0


@pytest.mark.django_db
@pytest.mark.parametrize("field", REQUIRED_FIELDS)
def test_create_blank_required_field_refused(field):
    """US1-2 / P-01: a blank/whitespace required field is refused
    the same way — no ambiguous free-text-only prescription."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _finalised_encounter(setup, doctor)
    resp = _create(doctor, enc.pk, **{field: "   "})
    assert resp.status_code == 400, resp.content
    assert field in resp.json()
    assert Prescription.objects.count() == 0


@pytest.mark.django_db
def test_instructions_are_optional():
    """P-01: instructions may be omitted and default to empty."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _finalised_encounter(setup, doctor)
    payload = {"encounter": str(enc.pk)}
    payload.update({k: v for k, v in MEDICATION.items() if k != "instructions"})
    resp = doctor.post(
        "/api/prescriptions/", payload, content_type="application/json"
    )
    assert resp.status_code == 201, resp.content
    assert resp.json()["instructions"] == ""


@pytest.mark.django_db
def test_create_on_draft_encounter_refused():
    """US1-3 / FR-013c / P-02: prescriptions attach to a finalised
    encounter only."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _start_ok(doctor, setup["patient"]["id"], walk_in=True)
    resp = _create(doctor, enc["id"])
    assert resp.status_code == 400, resp.content
    assert "encounter" in resp.json()
    assert Prescription.objects.count() == 0


@pytest.mark.django_db
def test_standalone_prescription_refused():
    """US1-4 / FR-013 / SC-003: no encounter, no prescription."""
    setup = _setup()
    doctor = _doctor_client(setup)
    resp = doctor.post(
        "/api/prescriptions/", MEDICATION, content_type="application/json"
    )
    assert resp.status_code == 400, resp.content
    assert "encounter" in resp.json()
    assert Prescription.objects.count() == 0


@pytest.mark.django_db
def test_create_on_unknown_encounter_refused():
    """FR-021/FR-023: an encounter id that does not exist is an
    understandable 400, not a 500 or a stack trace."""
    setup = _setup()
    doctor = _doctor_client(setup)
    resp = _create(doctor, "00000000-0000-4000-8000-000000000000")
    assert resp.status_code == 400, resp.content
    assert b"Traceback" not in resp.content
    assert Prescription.objects.count() == 0


@pytest.mark.django_db
def test_create_on_other_doctors_finalised_encounter_403_no_leak():
    """US1-5 / P-13 / SC-005: another Doctor's finalised encounter
    is refused with 403; the body names neither the other Doctor
    nor the patient/encounter details."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _finalised_encounter(setup, doctor)
    other = _doctor_client(setup, username="doctor2")
    resp = _create(other, enc.pk)
    assert resp.status_code == 403, resp.content
    body = resp.content.decode()
    assert "doctor1" not in body
    assert setup["patient"]["mrn"] not in body
    assert setup["patient"]["full_name"] not in body
    assert Prescription.objects.count() == 0


@pytest.mark.django_db
def test_create_on_other_doctors_draft_encounter_also_403():
    """P-13 ownership is checked before encounter status, so a
    Doctor cannot probe another Doctor's encounter state through
    the error code (judgement call, M7-T06)."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _start_ok(doctor, setup["patient"]["id"], walk_in=True)
    other = _doctor_client(setup, username="doctor2")
    resp = _create(other, enc["id"])
    assert resp.status_code == 403, resp.content
    assert Prescription.objects.count() == 0


@pytest.mark.django_db
def test_client_supplied_patient_prescriber_status_not_trusted():
    """FR-021: patient, prescriber, status, and timestamps are
    server-derived; client-supplied values are ignored."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _finalised_encounter(setup, doctor)
    other_patient = _register_patient(receptionist_client(), index=2)
    data = _create_ok(
        doctor,
        enc.pk,
        patient=other_patient["id"],
        prescriber=999999,
        status="Finalized",
        created_at="2020-01-01T00:00:00Z",
        finalised_at="2020-01-01T00:00:00Z",
    )
    assert data["patient"]["id"] == setup["patient"]["id"]
    assert data["prescriber"]["username"] == "doctor1"
    assert data["status"] == "Draft"
    assert not data["created_at"].startswith("2020-")
    assert data["finalised_at"] is None


@pytest.mark.django_db
def test_duplicate_medication_records_allowed():
    """Edge case / P-08 / P-11: the same medication twice for one
    encounter is two records, no block and no warning."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _finalised_encounter(setup, doctor)
    first = _create_ok(doctor, enc.pk)
    second = _create_ok(doctor, enc.pk)
    assert first["id"] != second["id"]
    assert Prescription.objects.count() == 2


@pytest.mark.django_db
def test_create_for_archived_patient_refused():
    """New clinical records are refused for a non-Active patient
    (appointments/encounters/laboratory precedent; judgement call
    for M7-T06). Existing prescriptions stay readable (below)."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _finalised_encounter(setup, doctor)
    admin = admin_client()
    resp = admin.post(
        f"/api/patients/{setup['patient']['id']}/status/",
        {"status": "Archived", "reason": "No longer attending."},
        content_type="application/json",
    )
    assert resp.status_code == 200, resp.content
    resp = _create(doctor, enc.pk)
    assert resp.status_code == 400, resp.content
    assert Prescription.objects.count() == 0


# --- US2: edit draft, finalise, cancel ------------------------------------


@pytest.mark.django_db
def test_prescriber_edits_draft():
    """US2-2: a Draft's structured fields and instructions can be
    edited; untouched fields keep their values."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _finalised_encounter(setup, doctor)
    rx = _create_ok(doctor, enc.pk)
    resp = doctor.patch(
        f"/api/prescriptions/{rx['id']}/",
        {"dosage": "2 tablets", "instructions": ""},
        content_type="application/json",
    )
    assert resp.status_code == 200, resp.content
    data = resp.json()
    assert data["dosage"] == "2 tablets"
    assert data["instructions"] == ""
    assert data["medication_name"] == MEDICATION["medication_name"]
    assert data["status"] == "Draft"


@pytest.mark.django_db
def test_patch_cannot_change_encounter_patient_prescriber_status():
    """Plan API contract: PATCH changes medication fields and
    instructions only; linkage/status values in the body are
    ignored."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _finalised_encounter(setup, doctor)
    rx = _create_ok(doctor, enc.pk)
    other_patient = _register_patient(receptionist_client(), index=2)
    resp = doctor.patch(
        f"/api/prescriptions/{rx['id']}/",
        {
            "status": "Finalized",
            "patient": other_patient["id"],
            "encounter": "00000000-0000-4000-8000-000000000000",
            "prescriber": 999999,
        },
        content_type="application/json",
    )
    assert resp.status_code == 200, resp.content
    data = resp.json()
    assert data["status"] == "Draft"
    assert data["patient"]["id"] == setup["patient"]["id"]
    assert data["encounter"]["id"] == str(enc.pk)
    assert data["prescriber"]["username"] == "doctor1"


@pytest.mark.django_db
@pytest.mark.parametrize("field", REQUIRED_FIELDS)
def test_patch_blank_required_field_refused(field):
    """P-01 holds on edit too: a required field cannot be blanked."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _finalised_encounter(setup, doctor)
    rx = _create_ok(doctor, enc.pk)
    resp = doctor.patch(
        f"/api/prescriptions/{rx['id']}/",
        {field: "  "},
        content_type="application/json",
    )
    assert resp.status_code == 400, resp.content
    assert field in resp.json()
    assert getattr(Prescription.objects.get(pk=rx["id"]), field) == MEDICATION[field]


@pytest.mark.django_db
def test_prescriber_finalises_draft():
    """US2-1 / FR-013b: Draft → Finalized with finalised-by/at
    recorded and an audit event."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _finalised_encounter(setup, doctor)
    rx = _create_ok(doctor, enc.pk)
    resp = _finalize(doctor, rx["id"])
    assert resp.status_code == 200, resp.content
    data = resp.json()
    assert data["status"] == "Finalized"
    assert data["finalised_by"] == "doctor1"
    assert data["finalised_at"]
    assert _audit_events(rx["id"], "prescription.finalize").exists()


@pytest.mark.django_db
def test_finalised_prescription_cannot_be_edited():
    """US2-3 / P-03: a Finalized prescription changes only by
    cancellation and reissue."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _finalised_encounter(setup, doctor)
    rx = _create_ok(doctor, enc.pk)
    assert _finalize(doctor, rx["id"]).status_code == 200
    resp = doctor.patch(
        f"/api/prescriptions/{rx['id']}/",
        {"dosage": "2 tablets"},
        content_type="application/json",
    )
    assert resp.status_code == 400, resp.content
    assert Prescription.objects.get(pk=rx["id"]).dosage == MEDICATION["dosage"]


@pytest.mark.django_db
def test_finalize_twice_refused():
    """FR-013b: Finalized → Finalized is not a transition."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _finalised_encounter(setup, doctor)
    rx = _create_ok(doctor, enc.pk)
    assert _finalize(doctor, rx["id"]).status_code == 200
    assert _finalize(doctor, rx["id"]).status_code == 400


@pytest.mark.django_db
@pytest.mark.parametrize("finalise_first", [False, True])
def test_prescriber_cancels_with_reason(finalise_first):
    """US2-4 / FR-013b: Draft → Cancelled and Finalized →
    Cancelled, with cancelled-by/at and the reason recorded; the
    record is retained, never deleted (FR-022)."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _finalised_encounter(setup, doctor)
    rx = _create_ok(doctor, enc.pk)
    if finalise_first:
        assert _finalize(doctor, rx["id"]).status_code == 200
    resp = _cancel(doctor, rx["id"], reason="Changed treatment plan.")
    assert resp.status_code == 200, resp.content
    data = resp.json()
    assert data["status"] == "Cancelled"
    assert data["cancelled_by"] == "doctor1"
    assert data["cancelled_at"]
    assert data["cancellation_reason"] == "Changed treatment plan."
    assert Prescription.objects.filter(pk=rx["id"]).exists()
    assert _audit_events(rx["id"], "prescription.cancel").exists()


@pytest.mark.django_db
@pytest.mark.parametrize("reason", ["", "   ", None])
def test_cancel_without_reason_refused(reason):
    """US2-4: cancellation requires a non-blank reason."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _finalised_encounter(setup, doctor)
    rx = _create_ok(doctor, enc.pk)
    resp = _cancel(doctor, rx["id"], reason=reason)
    assert resp.status_code == 400, resp.content
    assert Prescription.objects.get(pk=rx["id"]).status == "Draft"


@pytest.mark.django_db
def test_cancelled_is_terminal():
    """US2-5 / FR-013b: a Cancelled prescription cannot be
    finalised, edited, or cancelled again."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _finalised_encounter(setup, doctor)
    rx = _create_ok(doctor, enc.pk)
    assert _cancel(doctor, rx["id"]).status_code == 200
    assert _finalize(doctor, rx["id"]).status_code == 400
    assert _cancel(doctor, rx["id"]).status_code == 400
    resp = doctor.patch(
        f"/api/prescriptions/{rx['id']}/",
        {"dosage": "2 tablets"},
        content_type="application/json",
    )
    assert resp.status_code == 400, resp.content


@pytest.mark.django_db
def test_other_doctor_cannot_view_edit_finalise_or_cancel():
    """US2-6 / US3-3 / P-07 / P-12 / SC-005: another Doctor gets
    403 on detail, edit, finalise, and cancel."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _finalised_encounter(setup, doctor)
    rx = _create_ok(doctor, enc.pk)
    other = _doctor_client(setup, username="doctor2")
    assert other.get(f"/api/prescriptions/{rx['id']}/").status_code == 403
    resp = other.patch(
        f"/api/prescriptions/{rx['id']}/",
        {"dosage": "2 tablets"},
        content_type="application/json",
    )
    assert resp.status_code == 403
    assert _finalize(other, rx["id"]).status_code == 403
    assert _cancel(other, rx["id"]).status_code == 403
    assert Prescription.objects.get(pk=rx["id"]).status == "Draft"


# --- US3: own-only history, list scope, filters, pagination ----------------


@pytest.mark.django_db
def test_list_shows_own_prescriptions_in_all_states():
    """US3-1/US3-2: the prescriber's list carries Draft, Finalized,
    and Cancelled records with the cancellation reason visible."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _finalised_encounter(setup, doctor)
    draft = _create_ok(doctor, enc.pk, medication_name="Draft Med")
    finalised = _create_ok(doctor, enc.pk, medication_name="Final Med")
    assert _finalize(doctor, finalised["id"]).status_code == 200
    cancelled = _create_ok(doctor, enc.pk, medication_name="Cancelled Med")
    assert _cancel(doctor, cancelled["id"], reason="Duplicate entry.").status_code == 200
    listed = doctor.get("/api/prescriptions/").json()
    assert listed["count"] == 3
    by_id = {row["id"]: row for row in listed["results"]}
    assert by_id[draft["id"]]["status"] == "Draft"
    assert by_id[finalised["id"]]["status"] == "Finalized"
    assert by_id[cancelled["id"]]["status"] == "Cancelled"
    assert by_id[cancelled["id"]]["cancellation_reason"] == "Duplicate entry."


@pytest.mark.django_db
def test_list_is_own_only_and_filters_cannot_widen():
    """P-12 / FR-024: another Doctor's list is empty for this
    patient/encounter even when filtering by them directly."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _finalised_encounter(setup, doctor)
    _create_ok(doctor, enc.pk)
    other = _doctor_client(setup, username="doctor2")
    assert other.get("/api/prescriptions/").json()["count"] == 0
    resp = other.get(f"/api/prescriptions/?patient={setup['patient']['id']}")
    assert resp.json()["count"] == 0
    resp = other.get(f"/api/prescriptions/?encounter={enc.pk}")
    assert resp.json()["count"] == 0


@pytest.mark.django_db
def test_list_filters_by_encounter_patient_and_status():
    """FR-024: encounter/patient/status filters narrow the
    prescriber's own list."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _finalised_encounter(setup, doctor)
    keep = _create_ok(doctor, enc.pk, medication_name="Keep Med")
    other_rx = _create_ok(doctor, enc.pk, medication_name="Other Med")
    assert _finalize(doctor, other_rx["id"]).status_code == 200
    by_status = doctor.get("/api/prescriptions/?status=Draft").json()
    assert [row["id"] for row in by_status["results"]] == [keep["id"]]
    by_encounter = doctor.get(f"/api/prescriptions/?encounter={enc.pk}").json()
    assert by_encounter["count"] == 2
    by_patient = doctor.get(
        f"/api/prescriptions/?patient={setup['patient']['id']}"
    ).json()
    assert by_patient["count"] == 2
    nobody = _register_patient(receptionist_client(), index=2)
    empty = doctor.get(f"/api/prescriptions/?patient={nobody['id']}").json()
    assert empty["count"] == 0


@pytest.mark.django_db
def test_list_default_ordering_newest_first():
    """FR-024: deterministic newest-first default ordering;
    ?ordering=created_at reverses it."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _finalised_encounter(setup, doctor)
    ids = [
        _create_ok(doctor, enc.pk, medication_name=f"Med {i}")["id"]
        for i in range(3)
    ]
    base = timezone.now()
    for offset, rx_id in enumerate(ids):
        Prescription.objects.filter(pk=rx_id).update(
            created_at=base + timedelta(minutes=offset)
        )
    listed = doctor.get("/api/prescriptions/").json()
    assert [row["id"] for row in listed["results"]] == list(reversed(ids))
    ascending = doctor.get("/api/prescriptions/?ordering=created_at").json()
    assert [row["id"] for row in ascending["results"]] == ids


@pytest.mark.django_db
def test_list_pagination():
    """FR-024: MediCorePagination — 20 per page by default."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _finalised_encounter(setup, doctor)
    for i in range(21):
        _create_ok(doctor, enc.pk, medication_name=f"Med {i}")
    page1 = doctor.get("/api/prescriptions/").json()
    assert page1["count"] == 21
    assert len(page1["results"]) == 20
    page2 = doctor.get("/api/prescriptions/?page=2").json()
    assert len(page2["results"]) == 1


@pytest.mark.django_db
def test_list_invalid_uuid_filter_is_400_not_500():
    """FR-023: a malformed patient/encounter filter is an
    understandable error, never a stack trace."""
    setup = _setup()
    doctor = _doctor_client(setup)
    resp = doctor.get("/api/prescriptions/?patient=not-a-uuid")
    assert resp.status_code == 400, resp.content
    assert b"Traceback" not in resp.content


# --- Permissions: every non-Doctor role, unauthenticated --------------------


@pytest.mark.django_db
@pytest.mark.parametrize("role", NON_DOCTOR_ROLES)
def test_non_doctor_roles_have_no_prescription_access(role):
    """US1-6 / US3-3 / permissions table / P-09 / SC-005: Admin,
    Receptionist, Nurse, Lab Technician, Pharmacist, and Billing
    are denied create/list/detail/edit/finalise/cancel."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _finalised_encounter(setup, doctor)
    rx = _create_ok(doctor, enc.pk)
    client = signed_in_client(f"{role}1", role=role)
    assert _create(client, enc.pk).status_code == 403
    assert client.get("/api/prescriptions/").status_code == 403
    assert client.get(f"/api/prescriptions/{rx['id']}/").status_code == 403
    resp = client.patch(
        f"/api/prescriptions/{rx['id']}/",
        {"dosage": "2 tablets"},
        content_type="application/json",
    )
    assert resp.status_code == 403
    assert _finalize(client, rx["id"]).status_code == 403
    assert _cancel(client, rx["id"]).status_code == 403
    assert Prescription.objects.get(pk=rx["id"]).status == "Draft"


@pytest.mark.django_db
def test_unauthenticated_is_denied():
    """FR-023: anonymous requests are denied on every endpoint."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _finalised_encounter(setup, doctor)
    rx = _create_ok(doctor, enc.pk)
    client = Client()
    assert client.get("/api/prescriptions/").status_code in (401, 403)
    assert client.get(f"/api/prescriptions/{rx['id']}/").status_code in (401, 403)
    payload = {"encounter": str(enc.pk)}
    payload.update(MEDICATION)
    resp = client.post(
        "/api/prescriptions/", payload, content_type="application/json"
    )
    assert resp.status_code in (401, 403)


@pytest.mark.django_db
def test_no_put_or_delete():
    """FR-022: no PUT and no DELETE — prescriptions are never
    hard-deleted or replaced wholesale."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _finalised_encounter(setup, doctor)
    rx = _create_ok(doctor, enc.pk)
    payload = json.dumps(MEDICATION)
    assert doctor.put(
        f"/api/prescriptions/{rx['id']}/", payload,
        content_type="application/json",
    ).status_code == 405
    assert doctor.delete(f"/api/prescriptions/{rx['id']}/").status_code == 405
    assert doctor.delete("/api/prescriptions/").status_code == 405
    assert Prescription.objects.filter(pk=rx["id"]).exists()


# --- Privacy and audit ------------------------------------------------------


@pytest.mark.django_db
def test_representation_has_no_national_id_or_encounter_clinical_content():
    """Plan API contract: patient is id/MRN/name only, encounter is
    id/status/datetime only — no national_id, notes, or diagnoses
    in list or detail."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _finalised_encounter(setup, doctor)
    rx = _create_ok(doctor, enc.pk)
    patient = Patient.objects.get(pk=setup["patient"]["id"])
    for resp in (
        doctor.get(f"/api/prescriptions/{rx['id']}/"),
        doctor.get("/api/prescriptions/"),
    ):
        body = resp.content.decode()
        assert "national_id" not in body
        assert patient.get_national_id() not in body
        assert "notes" not in body
        assert "diagnoses" not in body
    detail = doctor.get(f"/api/prescriptions/{rx['id']}/").json()
    assert set(detail["patient"]) == {"id", "mrn", "full_name"}
    assert set(detail["encounter"]) == {"id", "status", "encounter_datetime"}
    assert set(detail["prescriber"]) == {"id", "username", "full_name"}


@pytest.mark.django_db
def test_audit_events_and_metadata_limits():
    """US3-4 / FR-020 / SC-004: create/finalize/cancel each write
    an audit event with actor; metadata carries no medication
    fields, instructions, or cancellation reason."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _finalised_encounter(setup, doctor)
    rx = _create_ok(doctor, enc.pk)
    assert _finalize(doctor, rx["id"]).status_code == 200
    assert _cancel(doctor, rx["id"], reason="Secret reason text.").status_code == 200
    for action in (
        "prescription.create",
        "prescription.finalize",
        "prescription.cancel",
    ):
        event = _audit_events(rx["id"], action).first()
        assert event is not None, action
        assert event.actor.username == "doctor1"
        metadata = str(event.metadata)
        assert "Paracetamol" not in metadata
        assert "500 mg" not in metadata
        assert "Take after food" not in metadata
        assert "Secret reason text" not in metadata


@pytest.mark.django_db
def test_status_check_constraint():
    """FR-013b: the database itself refuses a status outside
    Draft/Finalized/Cancelled."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _finalised_encounter(setup, doctor)
    rx = _create_ok(doctor, enc.pk)
    with pytest.raises(IntegrityError):
        with transaction.atomic():
            Prescription.objects.filter(pk=rx["id"]).update(status="Bogus")


# --- Patient merge and archive ----------------------------------------------


@pytest.mark.django_db
def test_merge_repoints_prescriptions_all_statuses():
    """Spec edge case + plan merge contract: Draft, Finalized, and
    Cancelled prescriptions re-point to the surviving patient in
    the merge transaction; encounter link, status, fields, and
    history unchanged; one prescription.repointed audit event
    each; readable under the surviving MRN; merge not refused."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _finalised_encounter(setup, doctor)
    draft = _create_ok(doctor, enc.pk, medication_name="Draft Med")
    finalised = _create_ok(doctor, enc.pk, medication_name="Final Med")
    assert _finalize(doctor, finalised["id"]).status_code == 200
    cancelled = _create_ok(doctor, enc.pk, medication_name="Cancelled Med")
    assert _cancel(doctor, cancelled["id"], reason="Entered in error.").status_code == 200
    kept = _register_patient(receptionist_client(), index=2)
    admin = admin_client()
    resp = admin.post(
        f"/api/patients/{kept['id']}/merge/",
        {"losing_patient_id": setup["patient"]["id"], "reason": "Same person."},
        content_type="application/json",
    )
    assert resp.status_code == 200, resp.content
    expected = {
        draft["id"]: "Draft",
        finalised["id"]: "Finalized",
        cancelled["id"]: "Cancelled",
    }
    for rx_id, status in expected.items():
        rx = Prescription.objects.get(pk=rx_id)
        assert str(rx.patient_id) == kept["id"]
        assert rx.encounter_id == enc.pk
        assert rx.status == status
        events = _audit_events(rx_id, "prescription.repointed")
        assert events.count() == 1
        assert events.first().metadata == {
            "kept_mrn": kept["mrn"],
            "archived_mrn": setup["patient"]["mrn"],
        }
        detail = doctor.get(f"/api/prescriptions/{rx_id}/").json()
        assert detail["patient"]["mrn"] == kept["mrn"]
    cancelled_rx = Prescription.objects.get(pk=cancelled["id"])
    assert cancelled_rx.cancellation_reason == "Entered in error."
    assert cancelled_rx.cancelled_by.username == "doctor1"


@pytest.mark.django_db
def test_archived_patient_prescriptions_remain_readable():
    """Spec edge case: archiving the patient deletes nothing; the
    prescriber still reads the prescription as history."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _finalised_encounter(setup, doctor)
    rx = _create_ok(doctor, enc.pk)
    admin = admin_client()
    resp = admin.post(
        f"/api/patients/{setup['patient']['id']}/status/",
        {"status": "Archived", "reason": "No longer attending."},
        content_type="application/json",
    )
    assert resp.status_code == 200, resp.content
    assert doctor.get(f"/api/prescriptions/{rx['id']}/").status_code == 200
    assert Prescription.objects.filter(pk=rx["id"]).exists()
