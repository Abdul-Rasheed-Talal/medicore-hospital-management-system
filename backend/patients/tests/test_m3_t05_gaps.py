"""Patient Registration tests round (Spec 001, M3-T05): gap analysis.

Written after M3-T03/M3-T04. The T03 suites cover US1–US4, FR-001–FR-014
and the permissions table; this file closes the gaps a re-read of the
spec against the code and the existing tests turned up:

- SC-004: the ``duplicate.detected`` audit event on a blocking 409.
- FR-005: deterministic list ordering (default full_name then mrn) and
  the ``?ordering=`` parameter; page 2 of a paginated list.
- FR-011 / SC-005: a Doctor is denied on the remaining mutations
  (status, merge, duplicate-review) — only create/PATCH were covered.
- FR-013: unauthenticated duplicate-review POST.
- Contract: PUT is 405; PATCH ignores ``status`` (status changes go
  through the status action only).
- D-01: the MRN sequence resets in a new year.
- SC-002: a name search returns all — and only — the matching patients.
- Merge guards: merging a record into itself, and a Merged record as
  the surviving record, are refused.
- Duplicate review: an already-decided warning, and an invalid
  decision value, are refused.
- FR-009: a status change to a value other than Inactive/Archived is
  refused (Active is not a status change here).

Tests only — no behaviour changes.

Run with: backend/.venv/bin/python -m pytest patients/tests/test_m3_t05_gaps.py
"""

from datetime import datetime, timezone as dt_timezone
from unittest import mock

import pytest
from django.core.management import call_command
from django.test import Client

from audit.models import AuditEvent
from patients.models import Patient

from test_m3_t03_registration import (
    admin_client,
    doctor_client,
    receptionist_client,
    register,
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


# --- SC-004: audit on duplicate detection -------------------------------------


@pytest.mark.django_db
def test_blocking_duplicate_records_detected_audit_event():
    """SC-004 / FR-012: a blocking 409 records a duplicate.detected
    audit event with the matched patient as target."""
    client = receptionist_client()
    existing = _register(client)
    _blocking_attempt(
        client, national_id="35202-9999999-9", phone="+923001111111"
    )
    assert AuditEvent.objects.filter(
        action="duplicate.detected",
        target_type="Patient",
        target_id=str(existing["id"]),
    ).exists()


# --- FR-005: ordering and pagination ------------------------------------------


@pytest.mark.django_db
def test_list_is_sorted_by_name_then_mrn_by_default():
    """FR-005: list results are deterministically ordered — full_name,
    then MRN (two patients with the same name sort by MRN)."""
    client = receptionist_client()
    zara = _register(
        client,
        full_name="Zara Ahmed",
        date_of_birth="1992-02-02",
        national_id="35202-1111111-1",
        phone="+923001111111",
    )
    first_same = _register(
        client,
        full_name="Ahmed Raza",
        date_of_birth="1990-05-14",
        national_id="35202-2222222-2",
        phone="+923001111112",
    )
    second_same = _register(
        client,
        full_name="Ahmed Raza",
        date_of_birth="1988-08-08",
        national_id="35202-3333333-3",
        phone="+923001111113",
    )
    resp = client.get("/api/patients/")
    assert resp.status_code == 200
    mrns = [row["mrn"] for row in resp.json()["results"]]
    assert mrns == [first_same["mrn"], second_same["mrn"], zara["mrn"]]
    names = [row["full_name"] for row in resp.json()["results"]]
    assert names == sorted(names)


@pytest.mark.django_db
def test_list_ordering_parameter_is_honoured():
    """FR-005: ?ordering=-created_at returns the newest patient first."""
    client = receptionist_client()
    first = _register(client)
    second = _register(
        client,
        full_name="Bilal Ahmed",
        national_id="35202-7654321-2",
        phone="+923001234569",
    )
    resp = client.get("/api/patients/?ordering=-created_at")
    assert resp.status_code == 200
    mrns = [row["mrn"] for row in resp.json()["results"]]
    assert mrns == [second["mrn"], first["mrn"]]


@pytest.mark.django_db
def test_second_page_returns_the_remaining_row():
    """FR-005: following the paginated ``next`` link returns the rest."""
    client = receptionist_client()
    for i in range(3):
        _register(
            client,
            full_name=f"Patient {i}",
            national_id=f"35202-000000{i}-1",
            phone=f"+92300000000{i}",
        )
    resp = client.get("/api/patients/?page_size=2")
    assert resp.json()["count"] == 3
    assert len(resp.json()["results"]) == 2
    page2 = client.get(resp.json()["next"])
    assert page2.status_code == 200
    assert len(page2.json()["results"]) == 1
    assert page2.json()["next"] is None


# --- SC-002: search returns only the matches ----------------------------------


@pytest.mark.django_db
def test_name_search_returns_only_matching_patients():
    """SC-002: searching by name returns all — and only — the matching
    patients (Bilal Ahmed, not Ahmed Raza, for 'Bilal')."""
    client = receptionist_client()
    _register(client)
    bilal = _register(
        client,
        full_name="Bilal Ahmed",
        national_id="35202-7654321-2",
        phone="+923001234569",
    )
    resp = client.get("/api/patients/?search=Bilal")
    assert resp.status_code == 200
    data = resp.json()
    assert data["count"] == 1
    assert data["results"][0]["mrn"] == bilal["mrn"]


# --- D-01: MRN sequence resets each year --------------------------------------


@pytest.mark.django_db
def test_mrn_sequence_resets_in_a_new_year():
    """D-01: the 6-digit MRN sequence restarts at 000001 in a new year.

    The second record is created at the model level inside the frozen
    time: freezing ``timezone.now`` globally also freezes the session
    expiry check, so the signed-in API client would be rejected as
    expired — the reset itself lives in ``Patient._next_mrn``.
    """
    from django.contrib.auth import get_user_model
    from django.utils import timezone

    client = receptionist_client()
    first = _register(client)
    assert first["mrn"].endswith("-000001")
    next_year = timezone.now().year + 1
    frozen = datetime(next_year, 1, 5, 9, 0, tzinfo=dt_timezone.utc)
    receptionist = get_user_model().objects.get(username="reception1")
    with mock.patch("django.utils.timezone.now", return_value=frozen):
        second = Patient(
            full_name="Bilal Ahmed",
            date_of_birth="1985-03-02",
            sex="Male",
            phone="+923001234569",
            created_by=receptionist,
        )
        second.set_national_id("3520276543212")
        second.save()
    assert second.mrn == f"MC-{next_year}-000001"


# --- FR-011 / SC-005: Doctor denied on the remaining mutations ----------------


@pytest.mark.django_db
def test_doctor_denied_on_status_merge_and_duplicate_review():
    """FR-011 / SC-005: Doctor is read-only — status change, merge and
    duplicate review are denied by the backend, not just hidden."""
    receptionist = receptionist_client()
    existing = _register(receptionist)
    payload = _blocking_attempt(
        receptionist, national_id="35202-9999999-9", phone="+923001111111"
    )
    doctor = doctor_client()
    resp = doctor.post(
        f"/api/patients/{existing['id']}/status/",
        {"status": "Inactive", "reason": "No longer attending."},
        content_type="application/json",
    )
    assert resp.status_code == 403, resp.content
    resp = doctor.post(
        f"/api/patients/{existing['id']}/merge/",
        {"losing_patient_id": existing["id"], "reason": "Same person."},
        content_type="application/json",
    )
    assert resp.status_code == 403, resp.content
    resp = doctor.post(
        f"/api/patients/{existing['id']}/duplicate-review/",
        {
            "duplicate_review_id": payload["duplicate_review_id"],
            "decision": "same_person",
            "reason": "Same person.",
        },
        content_type="application/json",
    )
    assert resp.status_code == 403, resp.content
    assert Patient.objects.get(pk=existing["id"]).status == "Active"


# --- FR-013: unauthenticated duplicate review ---------------------------------


@pytest.mark.django_db
def test_unauthenticated_duplicate_review_denied():
    """FR-013: the duplicate-review endpoint also rejects anonymous
    requests (it was missing from the endpoint sweep)."""
    client = receptionist_client()
    existing = _register(client)
    payload = _blocking_attempt(
        client, national_id="35202-9999999-9", phone="+923001111111"
    )
    anon = Client()
    resp = anon.post(
        f"/api/patients/{existing['id']}/duplicate-review/",
        {
            "duplicate_review_id": payload["duplicate_review_id"],
            "decision": "same_person",
            "reason": "Same person.",
        },
        content_type="application/json",
    )
    assert resp.status_code in (401, 403), resp.status_code


# --- Contract: PUT, PATCH and status ------------------------------------------


@pytest.mark.django_db
def test_put_is_not_allowed_on_a_patient_record():
    """Api-contract §7: full PUT is not part of the contract — 405;
    corrections are PATCH."""
    client = receptionist_client()
    created = _register(client)
    resp = client.put(
        f"/api/patients/{created['id']}/",
        valid_payload(),
        content_type="application/json",
    )
    assert resp.status_code == 405, resp.content


@pytest.mark.django_db
def test_patch_ignores_status_and_corrects_the_other_fields():
    """Contract: status changes go through the status action, not PATCH
    — a PATCH carrying ``status`` leaves the status alone."""
    client = receptionist_client()
    created = _register(client)
    resp = client.patch(
        f"/api/patients/{created['id']}/",
        {"status": "Inactive", "phone": "+923009999999"},
        content_type="application/json",
    )
    assert resp.status_code == 200, resp.content
    assert resp.json()["phone"] == "+923009999999"
    patient = Patient.objects.get(pk=created["id"])
    assert patient.status == "Active"


@pytest.mark.django_db
def test_status_change_to_active_is_refused():
    """FR-009: only Inactive / Archived here — 'Active' is not a status
    change, and Merged is set by the merge endpoint only."""
    client = receptionist_client()
    created = _register(client)
    resp = client.post(
        f"/api/patients/{created['id']}/status/",
        {"status": "Active", "reason": "Trying to re-activate."},
        content_type="application/json",
    )
    assert resp.status_code == 400, resp.content
    assert "status" in resp.json()


# --- Merge guards --------------------------------------------------------------


@pytest.mark.django_db
def test_merge_into_itself_is_refused():
    """FR-007/FR-009: a patient cannot be merged into itself."""
    client = receptionist_client()
    created = _register(client)
    admin = admin_client()
    resp = admin.post(
        f"/api/patients/{created['id']}/merge/",
        {"losing_patient_id": created["id"], "reason": "Same record."},
        content_type="application/json",
    )
    assert resp.status_code == 400, resp.content
    assert Patient.objects.get(pk=created["id"]).status == "Active"


@pytest.mark.django_db
def test_merged_record_cannot_be_the_surviving_record():
    """FR-007/FR-009: once a record is Merged it cannot be the kept
    side of a later merge."""
    client = receptionist_client()
    first = _register(client)
    second = _register(
        client,
        full_name="Bilal Ahmed",
        national_id="35202-7654321-2",
        phone="+923001234569",
    )
    third = _register(
        client,
        full_name="Sara Khan",
        date_of_birth="1995-07-07",
        national_id="35202-4444444-4",
        phone="+923001234570",
    )
    admin = admin_client()
    resp = admin.post(
        f"/api/patients/{first['id']}/merge/",
        {"losing_patient_id": second["id"], "reason": "Same person."},
        content_type="application/json",
    )
    assert resp.status_code == 200, resp.content
    resp = admin.post(
        f"/api/patients/{second['id']}/merge/",
        {"losing_patient_id": third["id"], "reason": "Survivor is merged."},
        content_type="application/json",
    )
    assert resp.status_code == 400, resp.content


# --- Duplicate review guards ---------------------------------------------------


@pytest.mark.django_db
def test_already_decided_warning_cannot_be_decided_again():
    """FR-007: a duplicate warning records one decision; a second
    decision on the same warning is refused."""
    client = receptionist_client()
    existing = _register(client)
    payload = _blocking_attempt(
        client, national_id="35202-9999999-9", phone="+923001111111"
    )
    body = {
        "duplicate_review_id": payload["duplicate_review_id"],
        "decision": "same_person",
        "reason": "Same person, already registered.",
    }
    resp = client.post(
        f"/api/patients/{existing['id']}/duplicate-review/",
        body,
        content_type="application/json",
    )
    assert resp.status_code == 200, resp.content
    resp = client.post(
        f"/api/patients/{existing['id']}/duplicate-review/",
        body,
        content_type="application/json",
    )
    assert resp.status_code == 400, resp.content


@pytest.mark.django_db
def test_invalid_duplicate_decision_value_is_refused():
    """FR-007: the decision must be 'different_person' or
    'same_person' — anything else is a field error."""
    client = receptionist_client()
    existing = _register(client)
    payload = _blocking_attempt(
        client, national_id="35202-9999999-9", phone="+923001111111"
    )
    resp = client.post(
        f"/api/patients/{existing['id']}/duplicate-review/",
        {
            "duplicate_review_id": payload["duplicate_review_id"],
            "decision": "maybe",
            "reason": "Not sure.",
        },
        content_type="application/json",
    )
    assert resp.status_code == 400, resp.content
    assert "decision" in resp.json()


@pytest.mark.django_db
def test_phone_variants_pk_local_international():
    from patients.services import _phone_variants
    assert "+923001234567" in _phone_variants("03001234567")
    assert "03001234567" in _phone_variants("+923001234567")
    assert "923001234567" in _phone_variants("03001234567")
