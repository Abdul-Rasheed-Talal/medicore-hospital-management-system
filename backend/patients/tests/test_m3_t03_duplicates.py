"""Patient Registration backend (Spec 001, M3-T03): duplicate review,
corrections, status changes, merge, audit.

Written test-first for M3-T03: each test covers one Spec 001 acceptance
scenario (User Stories 3–4, FR-006–FR-009, FR-012) and must FAIL before
implementation — the duplicate-review, correction, status and merge
endpoints do not exist yet.

Run with: backend/.venv/bin/python -m pytest patients/tests/test_m3_t03_duplicates.py
"""

import pytest
from django.contrib.auth import get_user_model
from django.core.management import call_command
from django.test import Client

from audit.models import AuditEvent
from patients.models import DuplicateCandidate, Patient, PatientCorrection

from test_m3_t03_registration import (
    STRONG_PASSWORD,
    admin_client,
    doctor_client,
    make_user,
    receptionist_client,
    register,
    signed_in_client,
    valid_payload,
)

User = get_user_model()


@pytest.fixture(autouse=True)
def _seed_role_groups():
    """Groups must exist before assign_role can sync membership."""
    call_command("seed_roles")


def _register(client, **overrides):
    resp = register(client, **overrides)
    assert resp.status_code == 201, resp.content
    return resp.json()


def _blocking_attempt(client, **overrides):
    """A registration attempt expected to hit a blocking duplicate (409)."""
    resp = register(client, **overrides)
    assert resp.status_code == 409, resp.content
    return resp.json()


def _resolve(client, patient_id, review_id, decision, reason="Checked with the patient."):
    return client.post(
        f"/api/patients/{patient_id}/duplicate-review/",
        {
            "duplicate_review_id": review_id,
            "decision": decision,
            "reason": reason,
        },
        content_type="application/json",
    )


# --- User Story 3: duplicate review ------------------------------------------


@pytest.mark.django_db
def test_same_name_and_dob_blocks_with_candidates():
    """US3-1 / FR-006 / SC-003: exact name+DOB → 409, candidates listed,
    no second record created."""
    client = receptionist_client()
    existing = _register(client)
    payload = _blocking_attempt(
        client, national_id="35202-9999999-9", phone="+923001111111"
    )
    assert payload["code"] == "duplicate_candidate"
    assert payload["blocking"] is True
    assert payload["duplicate_review_id"]
    assert len(payload["candidates"]) == 1
    candidate = payload["candidates"][0]
    assert candidate["patient_id"] == str(existing["id"])
    assert candidate["mrn"] == existing["mrn"]
    assert candidate["matched_on"] == "name_dob"
    assert Patient.objects.count() == 1
    review = DuplicateCandidate.objects.get(pk=payload["duplicate_review_id"])
    assert review.decision == DuplicateCandidate.Decision.PENDING
    assert review.is_blocking is True


@pytest.mark.django_db
def test_same_cnic_blocks_even_with_different_name_and_dob():
    """US3-7 / D-12: exact national_id match blocks even when name/DOB differ."""
    client = receptionist_client()
    existing = _register(client)
    payload = _blocking_attempt(
        client,
        full_name="Different Person",
        date_of_birth="1980-01-01",
        phone="+923001111111",
    )
    assert payload["code"] == "duplicate_candidate"
    assert payload["blocking"] is True
    assert payload["candidates"][0]["matched_on"] == "national_id"
    assert payload["candidates"][0]["patient_id"] == str(existing["id"])
    assert Patient.objects.count() == 1


@pytest.mark.django_db
def test_different_person_decision_allows_registration_to_proceed():
    """US3-2 / FR-007: Receptionist resolves with a written reason; the
    re-submitted registration (with the review id) is created, and the
    decision is recorded."""
    client = receptionist_client()
    existing = _register(client)
    payload = _blocking_attempt(
        client, national_id="35202-9999999-9", phone="+923001111111"
    )
    review_id = payload["duplicate_review_id"]
    resp = _resolve(client, existing["id"], review_id, "different_person",
                    reason="Father and son share the name; DOBs verified different.")
    assert resp.status_code == 200, resp.content
    assert resp.json()["decision"] == "different_person"
    assert resp.json()["patient_id"] is None

    resp = client.post(
        "/api/patients/",
        {**valid_payload(national_id="35202-9999999-9", phone="+923001111111"),
         "duplicate_review_ids": [review_id]},
        content_type="application/json",
    )
    assert resp.status_code == 201, resp.content
    assert Patient.objects.count() == 2
    review = DuplicateCandidate.objects.get(pk=review_id)
    assert review.decision == DuplicateCandidate.Decision.DIFFERENT_PERSON
    assert review.decided_by.username == "reception1"
    assert review.reason == "Father and son share the name; DOBs verified different."
    assert review.decided_at is not None
    assert AuditEvent.objects.filter(action="duplicate.review").exists()


@pytest.mark.django_db
def test_same_person_decision_blocks_creation_and_points_to_existing():
    """US3-3 / FR-007: 'same person' → no new record; caller gets the
    existing patient's id."""
    client = receptionist_client()
    existing = _register(client)
    payload = _blocking_attempt(
        client, national_id="35202-9999999-9", phone="+923001111111"
    )
    review_id = payload["duplicate_review_id"]
    resp = _resolve(client, existing["id"], review_id, "same_person",
                    reason="Same person, already registered.")
    assert resp.status_code == 200, resp.content
    assert resp.json()["decision"] == "same_person"
    assert resp.json()["patient_id"] == str(existing["id"])
    assert Patient.objects.count() == 1


@pytest.mark.django_db
def test_duplicate_review_requires_reason():
    """FR-007: a decision without a written reason is refused."""
    client = receptionist_client()
    existing = _register(client)
    payload = _blocking_attempt(
        client, national_id="35202-9999999-9", phone="+923001111111"
    )
    resp = client.post(
        f"/api/patients/{existing['id']}/duplicate-review/",
        {"duplicate_review_id": payload["duplicate_review_id"],
         "decision": "different_person", "reason": "  "},
        content_type="application/json",
    )
    assert resp.status_code == 400
    assert "reason" in resp.json()


@pytest.mark.django_db
def test_different_person_not_allowed_for_cnic_match():
    """Judgement call (see report): a CNIC/B-Form number belongs to one
    person, so 'different person' cannot authorise a second record with
    the same number — the hash uniqueness forbids it. The review is
    refused with an actionable message; the existing record must be
    corrected instead."""
    client = receptionist_client()
    existing = _register(client)
    payload = _blocking_attempt(
        client,
        full_name="Different Person",
        date_of_birth="1980-01-01",
        phone="+923001111111",
    )
    resp = _resolve(client, existing["id"], payload["duplicate_review_id"],
                    "different_person", reason="Claims to be a different person.")
    assert resp.status_code == 400, resp.content
    assert Patient.objects.count() == 1


@pytest.mark.django_db
def test_receptionist_cannot_resolve_someone_elses_warning():
    """Api-contract §7.5: a Receptionist resolves only their own warning;
    an Admin may resolve any."""
    first = receptionist_client()
    existing = _register(first)
    payload = _blocking_attempt(
        first, national_id="35202-9999999-9", phone="+923001111111"
    )
    other = signed_in_client("reception2", role="receptionist")
    resp = _resolve(other, existing["id"], payload["duplicate_review_id"],
                    "same_person")
    assert resp.status_code == 403
    admin = admin_client()
    resp = _resolve(admin, existing["id"], payload["duplicate_review_id"],
                    "same_person")
    assert resp.status_code == 200, resp.content


@pytest.mark.django_db
def test_duplicate_history_visible_on_patient():
    """US3-4: the duplicate-review history is visible on the patient."""
    client = receptionist_client()
    existing = _register(client)
    payload = _blocking_attempt(
        client, national_id="35202-9999999-9", phone="+923001111111"
    )
    _resolve(client, existing["id"], payload["duplicate_review_id"], "same_person")
    resp = client.get(f"/api/patients/{existing['id']}/duplicates/")
    assert resp.status_code == 200
    data = resp.json()
    assert data["count"] == 1
    row = data["results"][0]
    assert row["matched_on"] == "name_dob"
    assert row["decision"] == "same_person"
    assert row["decided_by"] == "reception1"


@pytest.mark.django_db
def test_phone_only_match_is_non_blocking_warning():
    """US3-6 / FR-006: same phone, different name+DOB → 201 with a
    'possible match' warning; registration proceeds."""
    client = receptionist_client()
    _register(client)
    resp = register(
        client,
        full_name="Another Person",
        date_of_birth="1985-03-03",
        national_id="35202-9999999-9",
    )
    assert resp.status_code == 201, resp.content
    warnings = resp.json().get("warnings", [])
    assert len(warnings) == 1
    assert warnings[0]["matched_on"] == "phone"
    assert warnings[0]["blocking"] is False
    assert Patient.objects.count() == 2
    candidate = DuplicateCandidate.objects.get(matched_on="phone")
    assert candidate.is_blocking is False


@pytest.mark.django_db
def test_merge_is_admin_only_and_loser_becomes_merged():
    """US3-5 / FR-007 / FR-009: Receptionist merge → 403; Admin merge →
    loser status Merged (never deleted), MRNs recorded, audit written."""
    client = receptionist_client()
    first = _register(client)
    second = _register(
        client,
        full_name="Bilal Ahmed",
        national_id="35202-7654321-2",
        phone="+923001234569",
    )
    resp = client.post(
        f"/api/patients/{first['id']}/merge/",
        {"losing_patient_id": second["id"], "reason": "Same person, two records."},
        content_type="application/json",
    )
    assert resp.status_code == 403

    admin = admin_client()
    resp = admin.post(
        f"/api/patients/{first['id']}/merge/",
        {"losing_patient_id": second["id"], "reason": "Same person, two records."},
        content_type="application/json",
    )
    assert resp.status_code == 200, resp.content
    assert resp.json()["kept_mrn"] == first["mrn"]
    assert resp.json()["archived_mrn"] == second["mrn"]
    loser = Patient.objects.get(pk=second["id"])
    assert loser.status == Patient.Status.MERGED
    assert str(loser.merged_into_id) == str(first["id"])
    assert Patient.objects.count() == 2  # never hard-deleted
    assert AuditEvent.objects.filter(action="patient.merge").exists()


@pytest.mark.django_db
def test_merge_requires_reason_and_refuses_merging_a_merged_record():
    """FR-007/FR-009: merge without a reason is refused; a Merged record
    cannot be merged again."""
    client = receptionist_client()
    first = _register(client)
    second = _register(
        client,
        full_name="Bilal Ahmed",
        national_id="35202-7654321-2",
        phone="+923001234569",
    )
    admin = admin_client()
    resp = admin.post(
        f"/api/patients/{first['id']}/merge/",
        {"losing_patient_id": second["id"], "reason": ""},
        content_type="application/json",
    )
    assert resp.status_code == 400
    admin.post(
        f"/api/patients/{first['id']}/merge/",
        {"losing_patient_id": second["id"], "reason": "Same person."},
        content_type="application/json",
    )
    resp = admin.post(
        f"/api/patients/{first['id']}/merge/",
        {"losing_patient_id": second["id"], "reason": "Again."},
        content_type="application/json",
    )
    assert resp.status_code == 400


# --- User Story 4: corrections ------------------------------------------------


@pytest.mark.django_db
def test_correction_writes_history_row_with_old_and_new_value():
    """US4-1 / FR-008: PATCH updates the value and leaves a correction
    row (old value, new value, author, timestamp)."""
    client = receptionist_client()
    created = _register(client)
    resp = client.patch(
        f"/api/patients/{created['id']}/",
        {"phone": "+923009999999"},
        content_type="application/json",
    )
    assert resp.status_code == 200, resp.content
    assert resp.json()["phone"] == "+923009999999"
    row = PatientCorrection.objects.get(patient_id=created["id"])
    assert row.field == "phone"
    assert row.old_value == "+923001234567"
    assert row.new_value == "+923009999999"
    assert row.author.username == "reception1"
    assert row.created_at is not None
    assert AuditEvent.objects.filter(action="patient.correct").exists()


@pytest.mark.django_db
def test_correction_history_visible_in_chronological_order():
    """US4-2: full correction history visible, oldest first."""
    client = receptionist_client()
    created = _register(client)
    client.patch(f"/api/patients/{created['id']}/",
                 {"phone": "+923009999999"}, content_type="application/json")
    client.patch(f"/api/patients/{created['id']}/",
                 {"address": "New Street 9"}, content_type="application/json")
    resp = client.get(f"/api/patients/{created['id']}/corrections/")
    assert resp.status_code == 200
    rows = resp.json()["results"]
    assert [row["field"] for row in rows] == ["phone", "address"]
    assert rows[0]["old_value"] == "+923001234567"


@pytest.mark.django_db
def test_unchanged_field_writes_no_correction_row():
    """FR-008: a PATCH that changes nothing records no correction."""
    client = receptionist_client()
    created = _register(client)
    resp = client.patch(
        f"/api/patients/{created['id']}/",
        {"phone": "+923001234567"},
        content_type="application/json",
    )
    assert resp.status_code == 200
    assert PatientCorrection.objects.count() == 0


@pytest.mark.django_db
def test_national_id_change_rechecks_uniqueness_and_masks_history():
    """Api-contract §7.5: changing national_id is allowed but re-checks
    uniqueness; correction history stores the masked form only."""
    client = receptionist_client()
    first = _register(client)
    _register(
        client,
        full_name="Bilal Ahmed",
        national_id="35202-7654321-2",
        phone="+923001234569",
    )
    resp = client.patch(
        f"/api/patients/{first['id']}/",
        {"national_id": "35202-7654321-2"},
        content_type="application/json",
    )
    assert resp.status_code == 400
    assert "national_id" in resp.json()

    resp = client.patch(
        f"/api/patients/{first['id']}/",
        {"national_id": "35202-0000000-0"},
        content_type="application/json",
    )
    assert resp.status_code == 200, resp.content
    row = PatientCorrection.objects.get(patient_id=first["id"], field="national_id")
    assert row.old_value == "*********5671"
    assert row.new_value == "*********0000"
    assert "35202" not in row.old_value + row.new_value


@pytest.mark.django_db
def test_doctor_can_view_correction_history():
    """Spec 001 permissions table: Doctor may view correction history."""
    client = receptionist_client()
    created = _register(client)
    client.patch(f"/api/patients/{created['id']}/",
                 {"phone": "+923009999999"}, content_type="application/json")
    doctor = doctor_client()
    resp = doctor.get(f"/api/patients/{created['id']}/corrections/")
    assert resp.status_code == 200
    assert resp.json()["count"] == 1


# --- Status changes and deletion ----------------------------------------------


@pytest.mark.django_db
def test_status_change_requires_reason_and_is_audited():
    """FR-009: status change with a recorded reason; audit event written."""
    client = receptionist_client()
    created = _register(client)
    resp = client.post(
        f"/api/patients/{created['id']}/status/",
        {"status": "Inactive", "reason": "Patient moved away."},
        content_type="application/json",
    )
    assert resp.status_code == 200, resp.content
    assert resp.json()["status"] == "Inactive"
    patient = Patient.objects.get(pk=created["id"])
    assert patient.status_reason == "Patient moved away."
    assert AuditEvent.objects.filter(action="patient.status_change").exists()


@pytest.mark.django_db
def test_status_change_without_reason_refused_and_merged_not_settable():
    """FR-009: no reason → 400; Merged is set only by the merge endpoint."""
    client = receptionist_client()
    created = _register(client)
    resp = client.post(
        f"/api/patients/{created['id']}/status/",
        {"status": "Inactive", "reason": ""},
        content_type="application/json",
    )
    assert resp.status_code == 400
    resp = client.post(
        f"/api/patients/{created['id']}/status/",
        {"status": "Merged", "reason": "Trying to merge by hand."},
        content_type="application/json",
    )
    assert resp.status_code == 400


@pytest.mark.django_db
def test_patients_are_never_hard_deleted():
    """FR-009: no DELETE endpoint exists on /api/patients/."""
    client = receptionist_client()
    created = _register(client)
    resp = client.delete(f"/api/patients/{created['id']}/")
    assert resp.status_code == 405
    assert Patient.objects.count() == 1
