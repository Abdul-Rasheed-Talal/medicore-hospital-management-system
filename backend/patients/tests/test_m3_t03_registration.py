"""Patient Registration backend (Spec 001, M3-T03): registration, MRN,
validation, search, permissions, CNIC masking/encryption.

Written test-first for M3-T03: each test covers one Spec 001 acceptance
scenario (User Stories 1–2, FR-001–FR-005, FR-011–FR-014) and must FAIL
before implementation — the Patient model and /api/patients/ endpoints
do not exist yet.

Run with: backend/.venv/bin/python -m pytest patients/tests/test_m3_t03_registration.py
"""

import re

import pytest
from django.contrib.auth import get_user_model
from django.core.management import call_command
from django.db import IntegrityError
from django.test import Client

from audit.models import AuditEvent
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
    """A client signed in via the API login, so session/CSRF behave as in prod."""
    make_user(username=username, role=role)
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


def doctor_client():
    return signed_in_client("doctor1", role="doctor")


def nurse_client():
    return signed_in_client("nurse1", role="nurse")


def valid_payload(**overrides):
    payload = {
        "full_name": "Ahmed Raza",
        "date_of_birth": "1990-05-14",
        "sex": "Male",
        "phone": "+923001234567",
        "national_id": "35202-1234567-1",
        "blood_group": "O+",
        "address": "Street 4, Bhakkar",
        "emergency_contact_name": "Sara Raza",
        "emergency_contact_phone": "+923001234568",
    }
    payload.update(overrides)
    return payload


def register(client, **overrides):
    return client.post(
        "/api/patients/",
        valid_payload(**overrides),
        content_type="application/json",
    )


# --- User Story 1: register a new patient -----------------------------------


@pytest.mark.django_db
def test_receptionist_registers_patient_and_receives_mrn():
    """US1-1 / FR-001 / FR-002: 201, unique MRN, status Active, audit fields."""
    client = receptionist_client()
    resp = register(client)
    assert resp.status_code == 201, resp.content
    data = resp.json()
    assert re.fullmatch(r"MC-\d{4}-\d{6}", data["mrn"]), data["mrn"]
    assert data["status"] == "Active"
    assert data["full_name"] == "Ahmed Raza"
    assert data["created_by"] == "reception1"
    assert data["created_at"]
    assert data["visit_history"] == []  # api-contract §7.3: empty in v1
    assert AuditEvent.objects.filter(
        action="patient.create",
        target_type="Patient",
        target_id=str(data["id"]),
    ).exists()


@pytest.mark.django_db
def test_admin_can_register_patient():
    """FR-001 / D-04: Admin may register too."""
    client = admin_client()
    resp = register(client)
    assert resp.status_code == 201, resp.content


@pytest.mark.django_db
def test_mrn_sequence_increments_within_year():
    """D-01: MC-YYYY-NNNNNN, sequence resets each 1 Jan (year part = current year)."""
    from django.utils import timezone

    client = receptionist_client()
    first = register(client).json()
    second = register(
        client,
        full_name="Bilal Ahmed",
        national_id="35202-7654321-2",
        phone="+923001234569",
    ).json()
    year = timezone.now().year
    assert first["mrn"] == f"MC-{year}-000001"
    assert second["mrn"] == f"MC-{year}-000002"


@pytest.mark.django_db
def test_missing_required_field_returns_field_error():
    """US1-2: no record created; the missing field is named."""
    client = receptionist_client()
    for missing in ("full_name", "date_of_birth", "sex", "phone", "national_id"):
        payload = valid_payload()
        del payload[missing]
        resp = client.post("/api/patients/", payload, content_type="application/json")
        assert resp.status_code == 400, (missing, resp.content)
        assert missing in resp.json(), resp.json()
    assert Patient.objects.count() == 0


@pytest.mark.django_db
def test_invalid_values_return_field_errors():
    """US1-3: future DOB, bad phone, short CNIC, bad sex, bad blood group."""
    client = receptionist_client()
    bad = [
        ({"date_of_birth": "2999-01-01"}, "date_of_birth"),
        ({"phone": "123"}, "phone"),
        ({"phone": "+92 300 1234567 89012"}, "phone"),
        ({"national_id": "35202-123456-1"}, "national_id"),
        ({"national_id": "352021234567"}, "national_id"),
        ({"sex": "Unknown"}, "sex"),
        ({"blood_group": "X+"}, "blood_group"),
    ]
    for overrides, field in bad:
        resp = register(client, **overrides)
        assert resp.status_code == 400, (overrides, resp.content)
        assert field in resp.json(), resp.json()
    assert Patient.objects.count() == 0


@pytest.mark.django_db
def test_national_id_dashes_optional_on_input_digits_only_stored():
    """D-12: '3520212345671' (no dashes) is accepted and stored as 13 digits."""
    client = receptionist_client()
    resp = register(client, national_id="3520212345671")
    assert resp.status_code == 201, resp.content
    patient = Patient.objects.get()
    assert patient.get_national_id() == "3520212345671"


@pytest.mark.django_db
def test_client_supplied_mrn_is_ignored():
    """FR-002: staff never type the MRN; a client-supplied one is ignored."""
    client = receptionist_client()
    resp = register(client, mrn="MC-2026-999999")
    assert resp.status_code == 201, resp.content
    assert resp.json()["mrn"] != "MC-2026-999999"


@pytest.mark.django_db
def test_second_registration_of_same_person_is_blocked_not_duplicated():
    """US1-4: two quick attempts for the same person create one record."""
    client = receptionist_client()
    assert register(client).status_code == 201
    resp = register(client)
    assert resp.status_code == 409, resp.content
    assert Patient.objects.count() == 1


@pytest.mark.django_db
def test_mrn_unique_constraint_at_database_level():
    """US1-4 / D-01: MRN uniqueness is enforced by a database constraint."""
    client = receptionist_client()
    created = register(client).json()
    receptionist = User.objects.get(username="reception1")
    with pytest.raises(IntegrityError):
        Patient.objects.create(
            mrn=created["mrn"],
            full_name="Someone Else",
            date_of_birth="1985-01-01",
            sex="Female",
            phone="+923009999999",
            national_id_encrypted="encrypted-placeholder",
            national_id_hash="0" * 64,
            created_by=receptionist,
        )


# --- User Story 2: search ----------------------------------------------------


@pytest.mark.django_db
def test_search_by_mrn_returns_exact_patient():
    """US2-1 / FR-004: exact MRN lookup."""
    client = receptionist_client()
    created = register(client).json()
    resp = client.get(f"/api/patients/?search={created['mrn']}")
    assert resp.status_code == 200
    data = resp.json()
    assert data["count"] == 1
    assert data["results"][0]["mrn"] == created["mrn"]


@pytest.mark.django_db
def test_search_by_name_minimum_three_characters():
    """US2-2 / D-06: name search needs >= 3 chars; shorter terms match nothing."""
    client = receptionist_client()
    register(client)
    resp = client.get("/api/patients/?search=Ahm")
    assert resp.status_code == 200
    assert resp.json()["count"] == 1
    resp = client.get("/api/patients/?search=Ah")
    assert resp.status_code == 200
    assert resp.json()["count"] == 0


@pytest.mark.django_db
def test_search_by_phone():
    """US2 / FR-004: phone lookup finds the patient."""
    client = receptionist_client()
    register(client)
    resp = client.get("/api/patients/?search=+923001234567")
    assert resp.status_code == 200
    assert resp.json()["count"] == 1


@pytest.mark.django_db
def test_no_cnic_search():
    """US2 / D-06: searching by the CNIC digits finds nothing."""
    client = receptionist_client()
    register(client)
    resp = client.get("/api/patients/?search=3520212345671")
    assert resp.status_code == 200
    assert resp.json()["count"] == 0


@pytest.mark.django_db
def test_search_no_match_returns_empty_page():
    """US2-3: explicit empty result (frontend shows the no-match state)."""
    client = receptionist_client()
    resp = client.get("/api/patients/?search=Nobody Here")
    assert resp.status_code == 200
    assert resp.json() == {"count": 0, "next": None, "previous": None, "results": []}


@pytest.mark.django_db
def test_search_results_are_paginated_and_contain_no_national_id():
    """FR-005 / D-07: paginated; list views never carry national_id."""
    client = receptionist_client()
    for i in range(3):
        register(
            client,
            full_name=f"Patient {i}",
            national_id=f"35202-000000{i}-1",
            phone=f"+92300000000{i}",
        )
    resp = client.get("/api/patients/?page_size=2")
    assert resp.status_code == 200
    data = resp.json()
    assert data["count"] == 3
    assert len(data["results"]) == 2
    assert data["next"] is not None
    for row in data["results"]:
        assert "national_id" not in row
        assert "national_id_hash" not in row
        assert "national_id_masked" not in row


@pytest.mark.django_db
def test_doctor_can_search_and_view_but_not_create_or_edit():
    """US2-4 / FR-011 / SC-005: Doctor is read-only for patient records."""
    receptionist = receptionist_client()
    created = register(receptionist).json()
    doctor = doctor_client()
    resp = doctor.get(f"/api/patients/?search={created['mrn']}")
    assert resp.status_code == 200
    assert resp.json()["count"] == 1
    resp = doctor.get(f"/api/patients/{created['id']}/")
    assert resp.status_code == 200
    assert resp.json()["mrn"] == created["mrn"]
    assert register(doctor, national_id="35202-1111111-1").status_code == 403
    resp = doctor.patch(
        f"/api/patients/{created['id']}/",
        {"phone": "+923009999999"},
        content_type="application/json",
    )
    assert resp.status_code == 403


@pytest.mark.django_db
def test_nurse_lab_pharmacist_billing_have_no_patient_access():
    """Spec 001 permissions table: no patient search in v1 for these roles."""
    receptionist = receptionist_client()
    created = register(receptionist).json()
    for role in ("nurse", "lab_technician", "pharmacist", "billing"):
        client = signed_in_client(f"{role}1", role=role)
        assert client.get("/api/patients/").status_code == 403, role
        assert client.get(f"/api/patients/{created['id']}/").status_code == 403, role


@pytest.mark.django_db
def test_unauthenticated_access_denied_on_all_patient_endpoints():
    """FR-013: 401/403 for anonymous requests on every patient endpoint."""
    receptionist = receptionist_client()
    created = register(receptionist).json()
    anon = Client()
    for method, path in [
        ("get", "/api/patients/"),
        ("post", "/api/patients/"),
        ("get", f"/api/patients/{created['id']}/"),
        ("patch", f"/api/patients/{created['id']}/"),
        ("get", f"/api/patients/{created['id']}/corrections/"),
        ("get", f"/api/patients/{created['id']}/duplicates/"),
        ("post", f"/api/patients/{created['id']}/status/"),
        ("post", f"/api/patients/{created['id']}/merge/"),
    ]:
        resp = getattr(anon, method)(path, content_type="application/json")
        assert resp.status_code in (401, 403), (method, path, resp.status_code)


# --- CNIC privacy: masking and encryption at rest ----------------------------


@pytest.mark.django_db
def test_national_id_masked_for_doctor_full_for_receptionist_and_admin():
    """D-07/D-12: full value only for Receptionist/Admin; others see last 4."""
    receptionist = receptionist_client()
    created = register(receptionist).json()
    detail = receptionist.get(f"/api/patients/{created['id']}/").json()
    assert detail["national_id"] == "35202-1234567-1"
    assert detail["national_id_masked"] == "*********5671"
    assert "national_id_hash" not in detail

    doctor = doctor_client()
    detail = doctor.get(f"/api/patients/{created['id']}/").json()
    assert "national_id" not in detail
    assert detail["national_id_masked"] == "*********5671"

    admin = admin_client()
    detail = admin.get(f"/api/patients/{created['id']}/").json()
    assert detail["national_id"] == "35202-1234567-1"


@pytest.mark.django_db
def test_national_id_encrypted_at_rest_and_hash_unique():
    """D-07/D-12: stored value is not the plaintext; hash enforces uniqueness."""
    client = receptionist_client()
    register(client)
    patient = Patient.objects.get()
    assert patient.national_id_encrypted != "3520212345671"
    assert patient.national_id_encrypted != "35202-1234567-1"
    assert patient.get_national_id() == "3520212345671"
    assert len(patient.national_id_hash) == 64  # HMAC-SHA256 hex
    receptionist = User.objects.get(username="reception1")
    with pytest.raises(IntegrityError):
        Patient.objects.create(
            mrn="MC-2026-999999",
            full_name="Someone Else",
            date_of_birth="1985-01-01",
            sex="Female",
            phone="+923009999999",
            national_id_encrypted="encrypted-placeholder",
            national_id_hash=patient.national_id_hash,
            created_by=receptionist,
        )


@pytest.mark.django_db
def test_national_id_never_in_audit_metadata_or_logs():
    """D-07: audit metadata must not contain the full national ID."""
    client = receptionist_client()
    created = register(client).json()
    events = AuditEvent.objects.filter(target_type="Patient")
    assert events.exists()
    for event in events:
        assert "3520212345671" not in str(event.metadata)
        assert "35202-1234567-1" not in str(event.metadata)
