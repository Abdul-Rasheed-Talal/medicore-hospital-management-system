"""Patient Registration review (Spec 001, M3-T06): verify the items the
T03/T04/T05 suites left unexercised.

Written for the M3-T06 review: each test exercises one spec point or
judgement call that had no test before it — name matching (case and
fuzzy), the MRN/hash race retry, per-user candidate reuse, one
correction row per changed field, the page_size cap, the empty v1 visit
history, the candidate snapshot privacy, Admin history visibility, and
error responses without secrets. A failing test here is a real gap in
the module, not a test-only wish.

Run with: backend/.venv/bin/python -m pytest patients/tests/test_m3_t06_review.py
"""

import json
from unittest import mock

import pytest
from django.core.management import call_command
from django.db import IntegrityError
from django.test import Client

from patients.crypto import hash_national_id
from patients.models import DuplicateCandidate, Patient, PatientCorrection

from test_m3_t03_registration import (
    admin_client,
    doctor_client,
    receptionist_client,
    register,
    signed_in_client,
    valid_payload,
)


@pytest.fixture(autouse=True)
def _seed_role_groups():
    """Groups must exist before assign_role can sync membership."""
    call_command("seed_roles")


def _register(client, **overrides):
    resp = register(client, **overrides)
    assert resp.status_code == 201, resp.content
    return resp.json()


def _blocking_attempt(client, **overrides):
    resp = register(client, **overrides)
    assert resp.status_code == 409, resp.content
    return resp.json()


# --- D-03: exact name matching — case-insensitive, no fuzzy -----------------


@pytest.mark.django_db
def test_name_match_is_case_insensitive_exact():
    """D-03 / judgement #3: the same name in a different case is the
    same person — registration blocks."""
    client = receptionist_client()
    _register(client)
    resp = register(
        client,
        full_name="AHMED RAZA",
        national_id="35202-9999999-9",
        phone="+923001111111",
    )
    assert resp.status_code == 409, resp.content
    assert resp.json()["candidates"][0]["matched_on"] == "name_dob"
    assert Patient.objects.count() == 1


@pytest.mark.django_db
def test_similar_name_does_not_block():
    """D-03: no fuzzy matching in v1 — a differently spelled name is a
    different registration, even with the same date of birth."""
    client = receptionist_client()
    _register(client)
    resp = register(
        client,
        full_name="Ahmad Raza",
        national_id="35202-9999999-9",
        phone="+923001111111",
    )
    assert resp.status_code == 201, resp.content
    assert Patient.objects.count() == 2


# --- Judgement #6: MRN/hash race retry ---------------------------------------


@pytest.mark.django_db
def test_registration_retries_after_a_transient_collision():
    """US1-4 / judgement #6: a transient IntegrityError (a concurrent
    insert racing the MRN/hash) is retried and the registration then
    succeeds — no partial record, no error to the caller."""
    client = receptionist_client()
    real_save = Patient.save
    calls = {"n": 0}

    def flaky_save(self, *args, **kwargs):
        calls["n"] += 1
        if calls["n"] == 1:
            raise IntegrityError("simulated concurrent insert")
        return real_save(self, *args, **kwargs)

    with mock.patch.object(Patient, "save", flaky_save):
        resp = register(client)
    assert resp.status_code == 201, resp.content
    assert calls["n"] == 2
    assert Patient.objects.count() == 1


@pytest.mark.django_db
def test_registration_gives_up_after_four_collisions():
    """Judgement #6: after MAX_REGISTRATION_ATTEMPTS collisions the
    registration fails safely with an actionable 400 and no record."""
    client = receptionist_client()
    with mock.patch.object(
        Patient, "save", side_effect=IntegrityError("simulated race")
    ):
        resp = register(client)
    assert resp.status_code == 400, resp.content
    assert "Please retry" in resp.json()[0]
    assert Patient.objects.count() == 0


# --- Judgement #10: candidate reuse per receptionist --------------------------


@pytest.mark.django_db
def test_repeated_blocking_attempt_reuses_own_candidate():
    """Judgement #10: a repeated attempt by the same Receptionist does
    not pile up identical warnings — the Pending candidate is reused."""
    client = receptionist_client()
    existing = _register(client)
    _blocking_attempt(client)
    _blocking_attempt(client)
    rows = DuplicateCandidate.objects.filter(
        candidate_patient_id=existing["id"],
        matched_on="name_dob",
        decision="pending",
    )
    assert rows.count() == 1


@pytest.mark.django_db
def test_second_receptionist_gets_their_own_candidate():
    """Judgement #10: candidate reuse is per user — a different
    Receptionist's attempt creates their own warning to resolve."""
    first = receptionist_client()
    existing = _register(first)
    _blocking_attempt(first)
    second = signed_in_client("reception2", role="receptionist")
    _blocking_attempt(second)
    rows = DuplicateCandidate.objects.filter(
        candidate_patient_id=existing["id"],
        matched_on="name_dob",
        decision="pending",
    )
    assert rows.count() == 2
    assert {row.created_by.username for row in rows} == {
        "reception1",
        "reception2",
    }


# --- Judgement #15: one correction row per changed field -----------------------


@pytest.mark.django_db
def test_multi_field_correction_writes_one_row_per_field():
    """FR-008 / judgement #15: correcting two fields writes two
    correction rows — one per changed field, never grouped."""
    client = receptionist_client()
    created = _register(client)
    resp = client.patch(
        f"/api/patients/{created['id']}/",
        {"phone": "+923009999999", "address": "New Street 9"},
        content_type="application/json",
    )
    assert resp.status_code == 200, resp.content
    rows = PatientCorrection.objects.filter(patient_id=created["id"])
    assert rows.count() == 2
    assert {row.field for row in rows} == {"phone", "address"}
    phone_row = rows.get(field="phone")
    assert phone_row.old_value == "+923001234567"
    assert phone_row.new_value == "+923009999999"


# --- Judgement #9: pagination cap ----------------------------------------------


@pytest.mark.django_db
def test_page_size_is_capped_at_100():
    """FR-005 / judgement #9: MediCorePagination caps page_size at 100 —
    asking for 1000 rows returns 100, not the whole register."""
    from django.contrib.auth import get_user_model

    receptionist = receptionist_client()
    creator = get_user_model().objects.get(username="reception1")
    patients = []
    for i in range(105):
        patient = Patient(
            mrn=f"MC-2026-{i + 1:06d}",
            full_name=f"Patient {i:03d}",
            date_of_birth="1990-01-01",
            sex="Male",
            phone=f"+92300000{i:04d}",
            created_by=creator,
        )
        patient.set_national_id(f"35202-{i:07d}-1")
        patients.append(patient)
    Patient.objects.bulk_create(patients)
    resp = receptionist.get("/api/patients/?page_size=1000")
    assert resp.status_code == 200
    data = resp.json()
    assert data["count"] == 105
    assert len(data["results"]) == 100
    assert data["next"] is not None


# --- FR-010: visit history is empty in v1 --------------------------------------


@pytest.mark.django_db
def test_detail_visit_history_is_empty_in_v1():
    """FR-010: in v1 the patient summary carries an empty visit history
    (appointments/encounters fill it once those features exist)."""
    client = receptionist_client()
    created = _register(client)
    detail = client.get(f"/api/patients/{created['id']}/").json()
    assert detail["visit_history"] == []


# --- D-07 / FR-014: snapshot privacy, error hygiene ----------------------------


@pytest.mark.django_db
def test_duplicate_candidate_snapshot_stores_no_plaintext_national_id():
    """D-07 / data-model OQ-6: the stored snapshot carries the masked
    form and the hash only — never the 13 digits in plaintext."""
    client = receptionist_client()
    _register(client)
    payload = _blocking_attempt(client)
    candidate = DuplicateCandidate.objects.get(
        pk=payload["duplicate_review_id"]
    )
    snapshot = candidate.new_registration_data
    assert "national_id" not in snapshot
    assert snapshot["national_id_masked"] == "*********5671"
    assert (
        snapshot["national_id_hash"]
        == hash_national_id("3520212345671")
    )
    assert "3520212345671" not in json.dumps(snapshot)
    assert "35202-1234567-1" not in json.dumps(snapshot)


@pytest.mark.django_db
def test_error_responses_contain_no_stack_trace_or_secrets():
    """FR-014: a failed registration returns a field error, not a stack
    trace, and never echoes the submitted national_id."""
    client = receptionist_client()
    resp = register(client, phone="123")
    assert resp.status_code == 400
    assert b"Traceback" not in resp.content
    assert b"3520212345671" not in resp.content
    assert b"35202-1234567-1" not in resp.content


# --- Spec permissions table vs api-contract §7.5 ------------------------------


@pytest.mark.django_db
def test_doctor_can_view_duplicate_history():
    """Spec 001 permissions table: a Doctor may view correction /
    duplicate history for patients they may view. (api-contract §7.5
    lists only Receptionist/Admin for the duplicates endpoint — the
    spec governs, and the contract is amended by this review.)"""
    receptionist = receptionist_client()
    existing = _register(receptionist)
    payload = _blocking_attempt(receptionist)
    receptionist.post(
        f"/api/patients/{existing['id']}/duplicate-review/",
        {
            "duplicate_review_id": payload["duplicate_review_id"],
            "decision": "same_person",
            "reason": "Same person, confirmed at the desk.",
        },
        content_type="application/json",
    )
    doctor = doctor_client()
    resp = doctor.get(f"/api/patients/{existing['id']}/duplicates/")
    assert resp.status_code == 200, resp.content
    assert resp.json()["count"] == 1


# --- D-13 / FR-003: optional fields and validation completeness ----------------


@pytest.mark.django_db
def test_registration_without_optional_fields_succeeds():
    """D-13: blood group, address and emergency contact are optional —
    omitting them all still registers the patient."""
    client = receptionist_client()
    payload = valid_payload()
    for field in (
        "blood_group",
        "address",
        "emergency_contact_name",
        "emergency_contact_phone",
    ):
        del payload[field]
    resp = client.post(
        "/api/patients/", payload, content_type="application/json"
    )
    assert resp.status_code == 201, resp.content
    assert resp.json()["blood_group"] is None


@pytest.mark.django_db
def test_invalid_emergency_contact_phone_returns_field_error():
    """FR-003: the emergency-contact phone is validated like the main
    phone (9–15 digits, optional leading +)."""
    client = receptionist_client()
    resp = register(client, emergency_contact_phone="123")
    assert resp.status_code == 400, resp.content
    assert "emergency_contact_phone" in resp.json()
    assert Patient.objects.count() == 0


# --- US3-4 / US4-2: Admin reviews the histories --------------------------------


@pytest.mark.django_db
def test_admin_can_view_duplicate_and_correction_history():
    """US3-4 / US4-2: an Admin later reviewing the patient sees the
    duplicate-review history and the full correction history."""
    receptionist = receptionist_client()
    existing = _register(receptionist)
    payload = _blocking_attempt(receptionist)
    receptionist.post(
        f"/api/patients/{existing['id']}/duplicate-review/",
        {
            "duplicate_review_id": payload["duplicate_review_id"],
            "decision": "same_person",
            "reason": "Same person, confirmed at the desk.",
        },
        content_type="application/json",
    )
    receptionist.patch(
        f"/api/patients/{existing['id']}/",
        {"phone": "+923009999999"},
        content_type="application/json",
    )
    admin = admin_client()
    dups = admin.get(f"/api/patients/{existing['id']}/duplicates/").json()
    assert dups["count"] == 1
    assert dups["results"][0]["decision"] == "same_person"
    assert dups["results"][0]["decided_by"] == "reception1"
    corrections = admin.get(
        f"/api/patients/{existing['id']}/corrections/"
    ).json()
    assert corrections["count"] == 1
    assert corrections["results"][0]["field"] == "phone"
    assert corrections["results"][0]["author"] == "reception1"
