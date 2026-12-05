"""Encounters tests round (Spec 005, M5-T05): gap analysis.

Written after M5-T03/M5-T04. The T03 suite (50 tests) covers US1–US3,
FR-011/FR-012/FR-020–FR-024 and the permissions table; the T04 suites
cover the queue, detail, lib, appointment-start and profile-history
pages. This file closes the gaps a re-read of the spec against the code
and the existing tests turned up:

- Spec edge case: on patient merge, encounters re-point to the
  surviving MRN (like appointments, Spec 004 D-15) — PROBE FIRST: the
  merge service re-points appointments only.
- Spec edge case: an Archived patient's encounters remain readable
  as history; an appointment cancelled after an encounter started
  leaves the encounter linked and unaffected.
- E-05: a new encounter may be started once the previous one is
  finalised.
- FR-024: list ordering is newest first (judgement #9); the
  ?clinician= filter works.
- Permissions: another Doctor is denied on PATCH and on diagnosis
  removal (only finalise/correct were covered); Admin is denied on
  finalise/correct too.
- Contract: PATCH ignores a ``status`` field (status changes only
  via finalize/); a diagnosis entry carrying a ``code`` is refused
  (FR-012a — free text only, no coding in v1).
- Corrections: invalid target, blank new value, and a diagnosis_id
  from another encounter are all refused.
- FR-021: a past encounter_datetime is accepted.
- FR-020: a draft edit records an encounter.update audit event.

Tests only, except for the merge re-pointing fix (see
test_merge_repoints_encounters_to_surviving_record), which is
test-first: the probe failed before the fix and passes after it.

Time discipline (M4-T06 lessons): no hard-coded calendar date is ever
used — encounter datetimes are now or past, derived from the clock.

Run with: backend/.venv/bin/python -m pytest encounters/tests/test_m5_t05_gaps.py
"""

from datetime import timedelta

import pytest
from django.core.management import call_command
from django.utils import timezone

from audit.models import AuditEvent
from encounters.models import Encounter
from encounters.tests.test_m5_t03_encounters import (
    DIAGNOSIS_TEXT,
    NOTE_TEXT,
    OTHER_DIAGNOSIS,
    _arrived_appointment,
    _audit_events,
    _book,
    _doctor_client,
    _finalise_ready,
    _link_doctor,
    _register_patient,
    _setup,
    _start,
    _start_ok,
    admin_client,
    receptionist_client,
)


@pytest.fixture(autouse=True)
def _seed_role_groups():
    """Groups must exist before assign_role can sync membership."""
    call_command("seed_roles")


def _merge(admin, kept_id, losing_id, reason="Same person, duplicate record."):
    return admin.post(
        f"/api/patients/{kept_id}/merge/",
        {"losing_patient_id": losing_id, "reason": reason},
        content_type="application/json",
    )


# --- Spec edge case: patient merge / archive ----------------------------------


@pytest.mark.django_db
def test_merge_repoints_encounters_to_surviving_record():
    """Spec 005 edge case: on merge, existing encounters stay linked
    to the SURVIVING MRN — the same re-pointing appointments get
    (Spec 004 D-15). The losing record's encounter must move to the
    survivor, with an encounter.repointed audit event, and no
    encounter is deleted.

    PROBE (M5-T05): merge_patients re-pointed appointments only, so
    this failed before the fix — the encounter stayed on the Merged
    record. Fixed test-first in encounters/services
    (repoint_encounters_for_merge) and patients/services.
    """
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _start_ok(doctor, setup["patient"]["id"], walk_in=True)
    _finalise_ready(doctor, enc["id"])
    kept = _register_patient(receptionist_client(), index=2)
    admin = admin_client()
    resp = _merge(admin, kept["id"], setup["patient"]["id"])
    assert resp.status_code == 200, resp.content
    encounter = Encounter.objects.get(pk=enc["id"])
    assert str(encounter.patient_id) == kept["id"]
    assert encounter.status == Encounter.Status.FINALIZED
    assert _audit_events(enc["id"], "encounter.repointed").exists()
    # The losing record is Merged, never deleted; the encounter is
    # still readable by its author under the surviving MRN.
    detail = doctor.get(f"/api/encounters/{enc['id']}/").json()
    assert detail["patient"]["mrn"] == kept["mrn"]


@pytest.mark.django_db
def test_merge_refused_when_open_draft_would_collide():
    """One open draft per patient (E-05) outranks the merge: if the
    losing record has an open Draft and the survivor already has one,
    re-pointing would put two open drafts on one patient, so the whole
    merge is refused — the appointments double-booking precedent
    (M4-T03 judgement #7). Both records and both drafts are untouched.
    """
    setup = _setup()
    doctor = _doctor_client(setup)
    loser_draft = _start_ok(doctor, setup["patient"]["id"], walk_in=True)
    kept = _register_patient(receptionist_client(), index=2)
    kept_draft = _start_ok(doctor, kept["id"], walk_in=True)
    admin = admin_client()
    resp = _merge(admin, kept["id"], setup["patient"]["id"])
    assert resp.status_code == 400, resp.content
    assert "draft" in resp.content.decode().lower()
    assert (
        str(Encounter.objects.get(pk=loser_draft["id"]).patient_id)
        == setup["patient"]["id"]
    )
    assert (
        str(Encounter.objects.get(pk=kept_draft["id"]).patient_id)
        == kept["id"]
    )
    from patients.models import Patient

    assert Patient.objects.get(pk=setup["patient"]["id"]).status == "Active"


@pytest.mark.django_db
def test_merge_repoints_open_draft_when_survivor_has_none():
    """The collision rule is only about a clash: a loser's open Draft
    moves to the survivor when the survivor has no open draft of their
    own, and the draft stays editable there."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _start_ok(doctor, setup["patient"]["id"], walk_in=True)
    kept = _register_patient(receptionist_client(), index=2)
    admin = admin_client()
    resp = _merge(admin, kept["id"], setup["patient"]["id"])
    assert resp.status_code == 200, resp.content
    assert str(Encounter.objects.get(pk=enc["id"]).patient_id) == kept["id"]
    # The draft is still a live draft for the survivor — the author can
    # edit it, and a second draft for the survivor is still refused.
    resp = doctor.patch(
        f"/api/encounters/{enc['id']}/",
        {"notes": NOTE_TEXT},
        content_type="application/json",
    )
    assert resp.status_code == 200, resp.content
    resp = _start(doctor, kept["id"], walk_in=True)
    assert resp.status_code == 400, resp.content


@pytest.mark.django_db
def test_archived_patient_encounters_remain_readable():
    """Spec 005 edge case: an Archived patient's encounters remain
    readable as history — archiving a patient does not hide or delete
    their visit records."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _start_ok(doctor, setup["patient"]["id"], walk_in=True)
    _finalise_ready(doctor, enc["id"])
    receptionist = receptionist_client()
    resp = receptionist.post(
        f"/api/patients/{setup['patient']['id']}/status/",
        {"status": "Archived", "reason": "Record closed."},
        content_type="application/json",
    )
    assert resp.status_code == 200, resp.content
    detail = doctor.get(f"/api/encounters/{enc['id']}/").json()
    assert detail["status"] == "Finalized"
    assert detail["notes"] == NOTE_TEXT


@pytest.mark.django_db
def test_encounter_unaffected_when_appointment_cancelled_after_start():
    """Spec 005 edge case: the appointment is cancelled after an
    encounter was started from it. The encounter stays linked to the
    appointment as it was — it is not deleted or finalised by the
    appointment's later status change."""
    setup = _setup()
    appt = _arrived_appointment(setup)
    doctor = _doctor_client(setup)
    enc = _start_ok(doctor, setup["patient"]["id"], appointment_id=appt["id"])
    receptionist = receptionist_client()
    resp = receptionist.post(
        f"/api/appointments/{appt['id']}/cancel/",
        {"reason": "Patient left before the visit."},
        content_type="application/json",
    )
    assert resp.status_code == 200, resp.content
    detail = doctor.get(f"/api/encounters/{enc['id']}/").json()
    assert detail["status"] == "Draft"
    assert detail["appointment"]["id"] == appt["id"]
    assert detail["appointment"]["status"] == "Cancelled"


# --- E-05 / FR-024 --------------------------------------------------------------


@pytest.mark.django_db
def test_new_encounter_allowed_after_previous_finalised():
    """E-05: one open draft at a time — but a new encounter MAY be
    started once the previous one is finalised. The rule blocks a
    second open draft, not a second visit."""
    setup = _setup()
    doctor = _doctor_client(setup)
    first = _start_ok(doctor, setup["patient"]["id"], walk_in=True)
    _finalise_ready(doctor, first["id"])
    second = _start_ok(doctor, setup["patient"]["id"], walk_in=True)
    assert second["status"] == "Draft"
    assert second["id"] != first["id"]


@pytest.mark.django_db
def test_list_ordering_is_newest_first():
    """FR-024 / judgement #9: the list defaults to newest encounter
    first (-encounter_datetime) — a work queue reads latest-first."""
    setup = _setup()
    doctor = _doctor_client(setup)
    now = timezone.now()
    older = _start_ok(
        doctor,
        setup["patient"]["id"],
        walk_in=True,
        encounter_datetime=(now - timedelta(hours=2)).isoformat(),
    )
    _finalise_ready(doctor, older["id"])
    newer_patient = _register_patient(receptionist_client(), index=2)
    newer = _start_ok(
        doctor,
        newer_patient["id"],
        walk_in=True,
        encounter_datetime=(now - timedelta(hours=1)).isoformat(),
    )
    data = doctor.get("/api/encounters/").json()
    assert [e["id"] for e in data["results"]] == [newer["id"], older["id"]]


@pytest.mark.django_db
def test_clinician_filter():
    """FR-024: ?clinician= filters the list to one clinician's
    encounters (the lib passes it through; the view applies it)."""
    setup = _setup()
    doctor = _doctor_client(setup, username="doctor1")
    _start_ok(doctor, setup["patient"]["id"], walk_in=True)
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
    patient2 = _register_patient(receptionist_client(), index=2)
    _start_ok(other, patient2["id"], walk_in=True)
    # The clinician filter takes the Doctor user's id: fetch it from
    # the users list (Admin) rather than guessing.
    receptionist = receptionist_client()
    users = admin.get("/api/users/").json()
    doctor2_id = next(
        u["id"] for u in users["results"] if u["username"] == "doctor2"
    )
    data = receptionist.get(f"/api/encounters/?clinician={doctor2_id}").json()
    assert len(data["results"]) == 1
    assert data["results"][0]["clinician"]["username"] == "doctor2"


# --- Permissions: the mutations T03 did not cover ---------------------------------


@pytest.mark.django_db
def test_other_doctor_cannot_edit_draft():
    """E-07 / SC-005: only the author edits their own draft — a
    second Doctor's PATCH is denied (finalise/correct were covered;
    plain edit was not)."""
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
    resp = other.patch(
        f"/api/encounters/{enc['id']}/",
        {"notes": "Covering doctor's notes"},
        content_type="application/json",
    )
    assert resp.status_code == 403, resp.content
    assert (
        doctor.get(f"/api/encounters/{enc['id']}/").json()["notes"] is None
    )


@pytest.mark.django_db
def test_other_doctor_cannot_remove_diagnosis():
    """E-07: removing a diagnosis entry is an edit — only the author
    may do it."""
    setup = _setup()
    doctor = _doctor_client(setup, username="doctor1")
    enc = _start_ok(doctor, setup["patient"]["id"], walk_in=True)
    data = doctor.patch(
        f"/api/encounters/{enc['id']}/",
        {"diagnoses": [DIAGNOSIS_TEXT]},
        content_type="application/json",
    ).json()
    entry_id = data["diagnoses"][0]["id"]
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
    resp = other.delete(f"/api/encounters/{enc['id']}/diagnoses/{entry_id}/")
    assert resp.status_code == 403, resp.content
    assert len(doctor.get(f"/api/encounters/{enc['id']}/").json()["diagnoses"]) == 1


@pytest.mark.django_db
def test_admin_cannot_finalise_or_correct():
    """E-12: Admin has no clinical access — not even the
    finalise/correct actions (list/detail/create were covered)."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _start_ok(doctor, setup["patient"]["id"], walk_in=True)
    _finalise_ready(doctor, enc["id"])
    admin = admin_client()
    assert admin.post(
        f"/api/encounters/{enc['id']}/finalize/",
        content_type="application/json",
    ).status_code == 403
    assert admin.post(
        f"/api/encounters/{enc['id']}/corrections/",
        {"target": "notes", "new_value": "x", "reason": "y"},
        content_type="application/json",
    ).status_code == 403


# --- Contract / validation --------------------------------------------------------


@pytest.mark.django_db
def test_patch_ignores_status_field():
    """FR-012b: status changes only through finalize/ — a PATCH
    carrying ``status`` must not flip a draft to Finalized (or
    anything else). The field is not part of the update contract."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _start_ok(doctor, setup["patient"]["id"], walk_in=True)
    resp = doctor.patch(
        f"/api/encounters/{enc['id']}/",
        {"status": "Finalized"},
        content_type="application/json",
    )
    assert resp.status_code == 200, resp.content
    assert resp.json()["status"] == "Draft"
    assert (
        Encounter.objects.get(pk=enc["id"]).status == Encounter.Status.DRAFT
    )


@pytest.mark.django_db
def test_diagnosis_with_code_is_refused():
    """FR-012a / E-03: diagnosis entries are free text only — a
    coded entry (an object carrying a ``code``) is not accepted in
    v1. The API takes plain strings, never objects."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _start_ok(doctor, setup["patient"]["id"], walk_in=True)
    resp = doctor.patch(
        f"/api/encounters/{enc['id']}/",
        {"diagnoses": [{"diagnosis_text": "Viral fever", "code": "B34.9"}]},
        content_type="application/json",
    )
    assert resp.status_code == 400, resp.content
    assert doctor.get(f"/api/encounters/{enc['id']}/").json()["diagnoses"] == []


@pytest.mark.django_db
def test_correction_invalid_target_refused():
    """FR-012d: the correction target is one of reason_for_visit,
    notes, diagnosis — anything else is refused."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _start_ok(doctor, setup["patient"]["id"], walk_in=True)
    _finalise_ready(doctor, enc["id"])
    resp = doctor.post(
        f"/api/encounters/{enc['id']}/corrections/",
        {"target": "status", "new_value": "Draft", "reason": "Reopen it."},
        content_type="application/json",
    )
    assert resp.status_code == 400, resp.content


@pytest.mark.django_db
def test_correction_blank_new_value_refused():
    """FR-012d: a correction must actually correct something — a
    blank new value is refused (the reason check was covered; this
    one was not)."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _start_ok(doctor, setup["patient"]["id"], walk_in=True)
    _finalise_ready(doctor, enc["id"])
    resp = doctor.post(
        f"/api/encounters/{enc['id']}/corrections/",
        {"target": "notes", "new_value": "   ", "reason": "Empty fix."},
        content_type="application/json",
    )
    assert resp.status_code == 400, resp.content


@pytest.mark.django_db
def test_correction_with_other_encounters_diagnosis_refused():
    """FR-012d: a diagnosis correction names an entry of THIS
    encounter — an entry id from another encounter is refused, not
    silently applied to the wrong record."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _start_ok(doctor, setup["patient"]["id"], walk_in=True)
    data = _finalise_ready(doctor, enc["id"])
    entry_id = data["diagnoses"][0]["id"]
    patient2 = _register_patient(receptionist_client(), index=2)
    other_enc = _start_ok(doctor, patient2["id"], walk_in=True)
    _finalise_ready(doctor, other_enc["id"])
    resp = doctor.post(
        f"/api/encounters/{other_enc['id']}/corrections/",
        {
            "target": "diagnosis",
            "diagnosis_id": entry_id,
            "new_value": OTHER_DIAGNOSIS,
            "reason": "Wrong entry on purpose.",
        },
        content_type="application/json",
    )
    assert resp.status_code == 400, resp.content
    # The first encounter's diagnosis is untouched.
    assert (
        doctor.get(f"/api/encounters/{enc['id']}/").json()["diagnoses"][0][
            "diagnosis_text"
        ]
        == DIAGNOSIS_TEXT
    )


@pytest.mark.django_db
def test_past_encounter_datetime_is_accepted():
    """FR-021: only the future is refused — a visit that happened an
    hour ago is a valid encounter time."""
    setup = _setup()
    doctor = _doctor_client(setup)
    past = (timezone.now() - timedelta(hours=1)).isoformat()
    data = _start_ok(
        doctor, setup["patient"]["id"], walk_in=True, encounter_datetime=past
    )
    assert data["encounter_datetime"]


@pytest.mark.django_db
def test_covering_doctor_may_start_from_anothers_appointment():
    """Judgement call #13: the encounter clinician need not be the
    appointment's provider — a covering Doctor may accept the visit.
    The spec never requires them to match; only the author rules
    (E-07) bind the encounter to its own clinician."""
    setup = _setup()
    appt = _arrived_appointment(setup)  # provider is doctor1's profile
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
    covering = _link_doctor(admin, provider2["id"], "doctor2")
    data = _start_ok(
        covering, setup["patient"]["id"], appointment_id=appt["id"]
    )
    assert data["status"] == "Draft"
    assert data["clinician"]["username"] == "doctor2"
    assert data["appointment"]["id"] == appt["id"]


@pytest.mark.django_db
def test_draft_edit_records_update_audit_event():
    """FR-020 / SC-004: a draft edit is an audited mutation too
    (encounter.update) — create/finalize/correct were asserted, the
    plain edit was not."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _start_ok(doctor, setup["patient"]["id"], walk_in=True)
    resp = doctor.patch(
        f"/api/encounters/{enc['id']}/",
        {"notes": NOTE_TEXT},
        content_type="application/json",
    )
    assert resp.status_code == 200, resp.content
    events = _audit_events(enc["id"], "encounter.update")
    assert events.exists()
    assert "notes" in events.first().metadata.get("changed", [])
    assert NOTE_TEXT not in str(events.first().metadata)
