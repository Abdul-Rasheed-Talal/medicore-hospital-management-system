"""Prescription gap tests (Spec 006, M7-T05): permission/coverage probes.

Gap analysis against Spec 006 US1-US3, FR-013-FR-013d, FR-020-FR-024,
SC-001-SC-007, the permissions table, and P-01-P-13. T03 already
covers: create happy path, each required field missing/blank,
optional instructions, draft/standalone/unknown encounter refusal,
P-13 403 no-leak (Finalized and Draft), untrusted client fields,
duplicate medication (P-08/P-11), archived-patient create refusal,
Draft edit, PATCH linkage immutability, blank-on-edit, finalise,
Finalized/Cancelled edit refusal, cancel from both states with
reason, terminal Cancelled, other-Doctor denial on every action,
own-only list + filters + ordering + pagination, malformed filter
400, every non-Doctor role denied on every action, unauthenticated
list/detail/create, no PUT/DELETE, representation privacy, audit
events + metadata limits, status constraint, merge re-pointing all
statuses, archived history readable.

This file adds only what T03 missed:

- unauthenticated PATCH/finalize/cancel;
- unknown/malformed prescription id on detail/edit/finalize/cancel
  (404, no leak, no stack trace — FR-023);
- unrecognised/lowercase status filter ignored (judgement #9),
  combined filters, ordering by status, bogus ordering ignored;
- PATCH null required field, empty PATCH no-op, instructions
  cleared via null, create with instructions null;
- structured fields stored stripped; cancel reason stored stripped;
- catalog/safety/print-shaped extra fields ignored and absent from
  the representation, whose exact key set is pinned (SC-006,
  P-06/P-08/P-10);
- Draft edit writes no audit event (judgement #4); refused actions
  write no audit event (FR-020 outcome honesty);
- encounter correction after a Finalized prescription leaves the
  prescription untouched (spec edge case);
- create refused for an Inactive patient (judgement #3, the
  non-Active arm T03 did not pin);
- merge leaves the surviving patient's own prescriptions untouched
  with no repointed event, and another Doctor stays denied after
  merge (P-12);
- two Doctors' lists are symmetrically isolated (P-12).

Run with: backend/.venv/bin/python -m pytest prescriptions/tests/test_m7_t05_gaps.py
"""

import pytest
from django.core.management import call_command
from django.test import Client

from audit.models import AuditEvent
from encounters.tests.test_m5_t03_encounters import (
    _doctor_client,
    _register_patient,
    _setup,
    admin_client,
    receptionist_client,
)
from prescriptions.models import Prescription
from prescriptions.tests.test_m7_t03_prescriptions import (
    MEDICATION,
    _audit_events,
    _cancel,
    _create,
    _create_ok,
    _finalised_encounter,
    _finalize,
)

UNKNOWN_ID = "00000000-0000-4000-8000-000000000000"

REPRESENTATION_KEYS = {
    "id",
    "patient",
    "encounter",
    "prescriber",
    "medication_name",
    "strength",
    "dosage",
    "route",
    "frequency",
    "duration",
    "instructions",
    "status",
    "created_by",
    "created_at",
    "updated_at",
    "finalised_by",
    "finalised_at",
    "cancelled_by",
    "cancelled_at",
    "cancellation_reason",
}


@pytest.fixture(autouse=True)
def _seed_role_groups():
    call_command("seed_roles")


def _rx(setup=None):
    """Setup + doctor + finalised encounter + one Draft prescription."""
    setup = setup or _setup()
    doctor = _doctor_client(setup)
    enc = _finalised_encounter(setup, doctor)
    rx = _create_ok(doctor, enc.pk)
    return setup, doctor, enc, rx


# --- Unauthenticated / unknown id probes (FR-023) ---------------------------


@pytest.mark.django_db
def test_unauthenticated_patch_finalize_cancel_denied():
    """T03 pinned anonymous list/detail/create; the mutations are
    denied too and change nothing."""
    setup, doctor, enc, rx = _rx()
    client = Client()
    resp = client.patch(
        f"/api/prescriptions/{rx['id']}/",
        {"dosage": "2 tablets"},
        content_type="application/json",
    )
    assert resp.status_code in (401, 403)
    assert _finalize(client, rx["id"]).status_code in (401, 403)
    assert _cancel(client, rx["id"]).status_code in (401, 403)
    stored = Prescription.objects.get(pk=rx["id"])
    assert stored.status == "Draft"
    assert stored.dosage == MEDICATION["dosage"]


@pytest.mark.django_db
@pytest.mark.parametrize("bad_id", [UNKNOWN_ID, "not-a-uuid"])
def test_unknown_prescription_id_is_404_no_leak(bad_id):
    """FR-023: detail/edit/finalize/cancel on an id that does not
    exist (or is malformed) is a plain 404 — no patient data, no
    stack trace."""
    setup, doctor, enc, rx = _rx()
    responses = [
        doctor.get(f"/api/prescriptions/{bad_id}/"),
        doctor.patch(
            f"/api/prescriptions/{bad_id}/",
            {"dosage": "2 tablets"},
            content_type="application/json",
        ),
        _finalize(doctor, bad_id),
        _cancel(doctor, bad_id),
    ]
    for resp in responses:
        assert resp.status_code == 404, resp.content
        body = resp.content.decode()
        assert "Traceback" not in body
        assert setup["patient"]["mrn"] not in body
        assert MEDICATION["medication_name"] not in body


# --- List filter/ordering probes (FR-024, judgement #8/#9) ------------------


@pytest.mark.django_db
@pytest.mark.parametrize("status_value", ["Bogus", "draft", "DRAFT", ""])
def test_unrecognised_status_filter_is_ignored(status_value):
    """Judgement #9: an unrecognised status filter value is ignored
    (laboratory precedent), returning the own-only list unfiltered
    rather than erroring or emptying."""
    setup, doctor, enc, rx = _rx()
    listed = doctor.get(f"/api/prescriptions/?status={status_value}").json()
    assert listed["count"] == 1
    assert listed["results"][0]["id"] == rx["id"]


@pytest.mark.django_db
def test_combined_filters_narrow_together():
    """FR-024: encounter + status (and patient + status) intersect."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _finalised_encounter(setup, doctor)
    draft = _create_ok(doctor, enc.pk, medication_name="Draft Med")
    finalised = _create_ok(doctor, enc.pk, medication_name="Final Med")
    assert _finalize(doctor, finalised["id"]).status_code == 200
    by_encounter_status = doctor.get(
        f"/api/prescriptions/?encounter={enc.pk}&status=Finalized"
    ).json()
    assert [r["id"] for r in by_encounter_status["results"]] == [finalised["id"]]
    by_patient_status = doctor.get(
        f"/api/prescriptions/?patient={setup['patient']['id']}&status=Draft"
    ).json()
    assert [r["id"] for r in by_patient_status["results"]] == [draft["id"]]


@pytest.mark.django_db
def test_ordering_by_status_and_bogus_ordering_ignored():
    """Judgement #8: ?ordering= may use created_at or status only;
    anything else falls back to the newest-first default."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _finalised_encounter(setup, doctor)
    cancelled = _create_ok(doctor, enc.pk, medication_name="Cancelled Med")
    assert _cancel(doctor, cancelled["id"]).status_code == 200
    draft = _create_ok(doctor, enc.pk, medication_name="Draft Med")
    by_status = doctor.get("/api/prescriptions/?ordering=status").json()
    assert [r["status"] for r in by_status["results"]] == ["Cancelled", "Draft"]
    bogus = doctor.get("/api/prescriptions/?ordering=medication_name").json()
    assert bogus["count"] == 2
    assert bogus["results"][0]["id"] == draft["id"]  # newest first


@pytest.mark.django_db
def test_two_doctors_lists_are_symmetrically_isolated():
    """P-12: each Doctor sees exactly their own prescriptions,
    neither sees the other's."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _finalised_encounter(setup, doctor)
    mine = _create_ok(doctor, enc.pk, medication_name="Doctor One Med")
    other = _doctor_client(setup, username="doctor2")
    other_enc = _finalised_encounter(setup, other)
    theirs = _create_ok(other, other_enc.pk, medication_name="Doctor Two Med")
    assert [r["id"] for r in doctor.get("/api/prescriptions/").json()["results"]] == [
        mine["id"]
    ]
    assert [r["id"] for r in other.get("/api/prescriptions/").json()["results"]] == [
        theirs["id"]
    ]


# --- Field handling probes (P-01, P-06, P-08, P-10, SC-006) -----------------


@pytest.mark.django_db
def test_patch_null_required_field_refused():
    """P-01: null is not a way around the non-blank rule on edit."""
    setup, doctor, enc, rx = _rx()
    resp = doctor.patch(
        f"/api/prescriptions/{rx['id']}/",
        {"strength": None},
        content_type="application/json",
    )
    assert resp.status_code == 400, resp.content
    assert Prescription.objects.get(pk=rx["id"]).strength == MEDICATION["strength"]


@pytest.mark.django_db
def test_patch_empty_body_is_a_no_op():
    """PATCH partial semantics: an empty body changes nothing and
    still returns the Draft."""
    setup, doctor, enc, rx = _rx()
    resp = doctor.patch(
        f"/api/prescriptions/{rx['id']}/", {}, content_type="application/json"
    )
    assert resp.status_code == 200, resp.content
    data = resp.json()
    assert data["status"] == "Draft"
    assert data["medication_name"] == MEDICATION["medication_name"]


@pytest.mark.django_db
def test_instructions_null_on_create_and_cleared_via_null_on_patch():
    """P-01: instructions are genuinely optional — null on create
    stores empty; null on PATCH clears existing instructions."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _finalised_encounter(setup, doctor)
    rx = _create_ok(doctor, enc.pk, instructions=None)
    assert rx["instructions"] == ""
    rx2 = _create_ok(doctor, enc.pk)
    assert rx2["instructions"] == MEDICATION["instructions"]
    resp = doctor.patch(
        f"/api/prescriptions/{rx2['id']}/",
        {"instructions": None},
        content_type="application/json",
    )
    assert resp.status_code == 200, resp.content
    assert resp.json()["instructions"] == ""


@pytest.mark.django_db
def test_structured_fields_and_cancel_reason_stored_stripped():
    """P-01: surrounding whitespace is not part of the instruction;
    the cancellation reason is stored stripped too."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _finalised_encounter(setup, doctor)
    rx = _create_ok(
        doctor,
        enc.pk,
        medication_name="  Paracetamol  ",
        strength=" 500 mg ",
        instructions="  Take after food.  ",
    )
    assert rx["medication_name"] == "Paracetamol"
    assert rx["strength"] == "500 mg"
    assert rx["instructions"] == "Take after food."
    resp = _cancel(doctor, rx["id"], reason="  Changed plan.  ")
    assert resp.status_code == 200, resp.content
    assert resp.json()["cancellation_reason"] == "Changed plan."


@pytest.mark.django_db
def test_catalog_safety_print_fields_do_not_exist():
    """SC-006 / P-06 / P-08 / P-10: catalog-, safety-, dispensing-,
    and print-shaped inputs are ignored, and the representation's
    exact key set carries no such field — there is no suggestion,
    warning, or print state anywhere in the record."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _finalised_encounter(setup, doctor)
    rx = _create_ok(
        doctor,
        enc.pk,
        catalog_id=42,
        medication_code="PARA500",
        interaction_warning="none",
        allergy_check="passed",
        suggested_dose="2 tablets",
        dispensed=True,
        printed=True,
    )
    assert set(rx) == REPRESENTATION_KEYS
    detail = doctor.get(f"/api/prescriptions/{rx['id']}/").json()
    assert set(detail) == REPRESENTATION_KEYS
    listed = doctor.get("/api/prescriptions/").json()["results"][0]
    assert set(listed) == REPRESENTATION_KEYS


# --- Audit honesty probes (FR-020, judgement #4) ----------------------------


@pytest.mark.django_db
def test_draft_edit_writes_no_audit_event():
    """Judgement #4: FR-020 names create/finalize/cancel; editing a
    Draft (not yet the instruction of record) writes no event."""
    setup, doctor, enc, rx = _rx()
    before = _audit_events(rx["id"]).count()
    resp = doctor.patch(
        f"/api/prescriptions/{rx['id']}/",
        {"dosage": "2 tablets"},
        content_type="application/json",
    )
    assert resp.status_code == 200, resp.content
    assert _audit_events(rx["id"]).count() == before


@pytest.mark.django_db
def test_refused_actions_write_no_audit_event():
    """FR-020: a refused finalise/cancel/create records no success
    event — the trail only claims what actually happened."""
    setup, doctor, enc, rx = _rx()
    assert _finalize(doctor, rx["id"]).status_code == 200
    assert _finalize(doctor, rx["id"]).status_code == 400
    assert _audit_events(rx["id"], "prescription.finalize").count() == 1
    assert _cancel(doctor, rx["id"], reason="").status_code == 400
    assert _audit_events(rx["id"], "prescription.cancel").count() == 0
    other = _doctor_client(setup, username="doctor2")
    assert _create(other, enc.pk).status_code == 403
    creates = AuditEvent.objects.filter(action="prescription.create")
    assert creates.count() == 1  # only the original successful create


# --- Edge cases: encounter correction, Inactive patient, merge --------------


@pytest.mark.django_db
def test_encounter_correction_leaves_finalised_prescription_unaffected():
    """Spec edge case: correcting the encounter after finalisation
    does not change the prescription — it records the instruction
    as given; changing it is cancel-and-reissue by the prescriber."""
    setup, doctor, enc, rx = _rx()
    assert _finalize(doctor, rx["id"]).status_code == 200
    encounter = doctor.get(f"/api/encounters/{enc.pk}/").json()
    entry_id = encounter["diagnoses"][0]["id"]
    resp = doctor.post(
        f"/api/encounters/{enc.pk}/corrections/",
        {
            "target": "diagnosis",
            "diagnosis_id": entry_id,
            "new_value": "Corrected diagnosis wording",
            "reason": "Wording corrected after review.",
        },
        content_type="application/json",
    )
    assert resp.status_code == 201, resp.content
    detail = doctor.get(f"/api/prescriptions/{rx['id']}/").json()
    assert detail["status"] == "Finalized"
    for field, value in MEDICATION.items():
        assert detail[field] == value


@pytest.mark.django_db
def test_create_for_inactive_patient_refused():
    """Judgement #3: only Active patients get new prescriptions —
    the Inactive arm (T03 pinned Archived)."""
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
    resp = _create(doctor, enc.pk)
    assert resp.status_code == 400, resp.content
    assert Prescription.objects.count() == 0


@pytest.mark.django_db
def test_merge_leaves_survivors_own_prescriptions_untouched():
    """Plan merge contract: only the losing record's prescriptions
    re-point; the survivor's own keep their patient and get no
    prescription.repointed event. Another Doctor stays denied on
    the re-pointed record afterwards (P-12)."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _finalised_encounter(setup, doctor)
    losing_rx = _create_ok(doctor, enc.pk, medication_name="Losing Med")
    kept = _register_patient(receptionist_client(), index=2)
    kept_enc = _finalised_encounter(setup, doctor, patient_id=kept["id"])
    kept_rx = _create_ok(doctor, kept_enc.pk, medication_name="Kept Med")
    admin = admin_client()
    resp = admin.post(
        f"/api/patients/{kept['id']}/merge/",
        {"losing_patient_id": setup["patient"]["id"], "reason": "Same person."},
        content_type="application/json",
    )
    assert resp.status_code == 200, resp.content
    assert str(Prescription.objects.get(pk=losing_rx["id"]).patient_id) == kept["id"]
    assert _audit_events(losing_rx["id"], "prescription.repointed").count() == 1
    assert str(Prescription.objects.get(pk=kept_rx["id"]).patient_id) == kept["id"]
    assert _audit_events(kept_rx["id"], "prescription.repointed").count() == 0
    other = _doctor_client(setup, username="doctor2")
    assert other.get(f"/api/prescriptions/{losing_rx['id']}/").status_code == 403
