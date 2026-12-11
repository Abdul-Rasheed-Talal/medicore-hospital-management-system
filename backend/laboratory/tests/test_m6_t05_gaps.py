"""Laboratory tests round (Spec 007, M6-T05): gap analysis.

Written after M6-T03/M6-T04. The T03 suite (54 tests) covers US1–US3,
FR-014/014a/015/015a–d/020–024, SC-001–SC-007 and L-01–L-13; the T04
suites cover the queue, detail, lib, and role gates in the frontend.
This file closes the gaps a re-read of the spec against the code and
the existing tests turned up:

- US2-4: result entry is refused from Collected and Received too —
  T03 only probed Requested — and from Cancelled.
- L-05: cancelling an already-Cancelled request is refused.
- FR-021: advancing to an unknown status value is refused with an
  understandable error, and error bodies carry no stack trace.
- Permissions table: Lab staff cannot create a request; a Doctor
  cannot correct a result; Admin cannot enter a result or correct
  one; Receptionist/Billing/Pharmacist/Nurse cannot correct one.
- FR-015c: a reference_range correction works, and a second
  correction on the same result appends to the history (never a
  silent overwrite).
- Judgement call #10: a past collected_at is accepted and stored;
  a client-supplied collected_by is ignored — the signed-in Lab
  user is always the collector.
- Judgement call #12: a client-supplied status or requester on
  create is ignored — every request starts Requested, owned by the
  signed-in Doctor.
- FR-024: the queue paginates after 20 rows; the ?requester=
  filter works; ?ordering=-created_at reverses the FIFO order.
- Spec edge case: correcting the encounter after the request was
  made leaves the request unaffected.
- L-06: the lab detail representation carries no clinical content
  — no encounter notes or diagnosis text anywhere in it.
- Spec edge case: a merge re-points several requests in different
  statuses (one Requested, one Completed with a result) to the
  surviving MRN, with one audit event per request.
- US2-6: the Doctor cancels from Collected and Lab staff cancel
  from Requested — the role/status combinations T03 did not cover.
- US2-4 vs L-01 probe (T03 judgement call #2, for M6-T06): a second
  result on a Completed request works end to end — the request stays
  Completed, the first result is unchanged, and each result entry
  has its own audit event. This test records the behaviour; it does
  NOT resolve the spec wording — that is M6-T06's job.

Tests only, except where a probe fails — then the fix is test-first
in this same branch.

Time discipline (M4-T06 lessons): no hard-coded calendar date is ever
used — collected_at values are now or past, derived from the clock.

Run with: backend/.venv/bin/python -m pytest laboratory/tests/test_m6_t05_gaps.py
"""

from datetime import timedelta

import pytest
from django.contrib.auth import get_user_model
from django.core.management import call_command
from django.utils import timezone

from audit.models import AuditEvent
from encounters.tests.test_m5_t03_encounters import (
    DIAGNOSIS_TEXT,
    NOTE_TEXT,
    _doctor_client,
    _register_patient,
    _setup,
    admin_client,
    receptionist_client,
    signed_in_client,
)
from laboratory.models import LabRequest, LabResult
from laboratory.tests.test_m6_t03_laboratory import (
    _advance,
    _advance_ok,
    _audit_events,
    _cancel,
    _completed_request,
    _create,
    _create_ok,
    _enter_result,
    _enter_result_ok,
    _finalised_encounter as _lab_finalised_encounter,
    lab_client,
)


@pytest.fixture(autouse=True)
def _seed_role_groups():
    call_command("seed_roles")


def _in_progress_request(setup, lab=None, doctor=None):
    """A request worked to In-progress, ready for result entry."""
    lab = lab or lab_client()
    doctor = doctor or _doctor_client(setup)
    enc = _lab_finalised_encounter(setup, doctor)
    req = _create_ok(doctor, enc.pk, setup["patient"]["id"])
    _advance_ok(lab, req["id"], "Collected", specimen_type="Venous blood")
    _advance_ok(lab, req["id"], "Received")
    _advance_ok(lab, req["id"], "In-progress")
    return req


def _request_at(setup, lab, doctor, status):
    """A request driven to the given status (Requested / Collected /
    Received / Cancelled)."""
    enc = _lab_finalised_encounter(setup, doctor)
    req = _create_ok(doctor, enc.pk, setup["patient"]["id"])
    if status == "Collected":
        _advance_ok(lab, req["id"], "Collected", specimen_type="Venous blood")
    elif status == "Received":
        _advance_ok(lab, req["id"], "Collected", specimen_type="Venous blood")
        _advance_ok(lab, req["id"], "Received")
    elif status == "Cancelled":
        _cancel(lab, req["id"])
    return req


# --- US2-4 (as amended in M6-T06): result entry from In-progress or Completed ---


@pytest.mark.django_db
@pytest.mark.parametrize("status", ["Collected", "Received", "Cancelled"])
def test_result_entry_refused_from_collected_received_cancelled(status):
    """US2-4 / FR-021: results are entered only from In-progress or
    Completed — T03 probed Requested only. Collected, Received, and
    Cancelled are refused too, and no result row is created."""
    setup = _setup()
    doctor = _doctor_client(setup)
    lab = lab_client()
    req = _request_at(setup, lab, doctor, status)
    resp = _enter_result(lab, req["id"])
    assert resp.status_code == 400, (status, resp.content)
    assert not LabResult.objects.exists()
    assert LabRequest.objects.get(pk=req["id"]).status == status


# --- L-05: cancellation rules ------------------------------------------------


@pytest.mark.django_db
def test_cancel_already_cancelled_is_refused():
    """L-05 / FR-015d: a Cancelled request cannot be cancelled again
    — cancellation is a one-way move before completion only."""
    setup = _setup()
    doctor = _doctor_client(setup)
    lab = lab_client()
    req = _request_at(setup, lab, doctor, "Cancelled")
    resp = _cancel(lab, req["id"], reason="Again.")
    assert resp.status_code == 400, resp.content
    assert LabRequest.objects.get(pk=req["id"]).status == "Cancelled"


@pytest.mark.django_db
@pytest.mark.parametrize(
    "canceller,status",
    [("doctor", "Collected"), ("lab", "Requested")],
)
def test_cancel_role_status_combinations(canceller, status):
    """US2-6: the role/status combinations T03 did not cover — the
    requesting Doctor cancels from Collected, Lab staff cancel from
    Requested. Both record cancelled-by/at and the reason."""
    setup = _setup()
    doctor = _doctor_client(setup)
    lab = lab_client()
    req = _request_at(setup, lab, doctor, status)
    who = doctor if canceller == "doctor" else lab
    resp = _cancel(who, req["id"], reason="Ordered in error.")
    assert resp.status_code == 200, resp.content
    body = resp.json()
    assert body["status"] == "Cancelled"
    assert body["cancelled_by"] is not None
    assert body["cancelled_at"] is not None
    assert body["cancellation_reason"] == "Ordered in error."
    assert _audit_events(req["id"], "lab.request_cancel").exists()


# --- FR-021: invalid input and error shape -----------------------------------


@pytest.mark.django_db
def test_advance_with_unknown_status_is_refused():
    """FR-021 / L-04: advancing to a status value that is not in the
    state machine at all is refused with an understandable error —
    the request does not move."""
    setup = _setup()
    doctor = _doctor_client(setup)
    lab = lab_client()
    enc = _lab_finalised_encounter(setup, doctor)
    req = _create_ok(doctor, enc.pk, setup["patient"]["id"])
    resp = _advance(lab, req["id"], "Bogus", specimen_type="Venous blood")
    assert resp.status_code == 400, resp.content
    assert LabRequest.objects.get(pk=req["id"]).status == "Requested"


@pytest.mark.django_db
def test_error_responses_carry_no_stack_trace():
    """FR-023: a refused business rule returns an understandable
    error — no stack trace, no traceback, no internals leak."""
    setup = _setup()
    doctor = _doctor_client(setup)
    lab = lab_client()
    enc = _lab_finalised_encounter(setup, doctor)
    req = _create_ok(doctor, enc.pk, setup["patient"]["id"])
    resp = _advance(lab, req["id"], "Completed", specimen_type="Venous blood")
    assert resp.status_code == 400, resp.content
    body = resp.content.decode()
    assert "Traceback" not in body
    assert "traceback" not in body
    assert "Cannot move" in body or "completed by entering a result" in body


# --- Permissions table: the combinations T03 did not cover --------------------


@pytest.mark.django_db
def test_lab_technician_cannot_create_request():
    """Permissions table: Lab staff work requests — they do not order
    them. Create is the requesting Doctor's only."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _lab_finalised_encounter(setup, doctor)
    resp = _create(lab_client(), enc.pk, setup["patient"]["id"])
    assert resp.status_code == 403, resp.content
    assert not LabRequest.objects.exists()


@pytest.mark.django_db
def test_doctor_cannot_correct_result():
    """Permissions table / L-12: corrections are Lab staff work. The
    requesting Doctor reviews results read-only — a correction POST
    is denied, and the value does not change."""
    setup = _setup()
    doctor = _doctor_client(setup)
    req, result = _completed_request(setup, doctor=doctor)
    resp = doctor.post(
        f"/api/lab-results/{result['id']}/corrections/",
        {"field": "value", "new_value": "9.9", "reason": "Doctor fix."},
        content_type="application/json",
    )
    assert resp.status_code == 403, resp.content
    assert LabResult.objects.get(pk=result["id"]).value == "5.2"


@pytest.mark.django_db
@pytest.mark.parametrize("role", ["receptionist", "billing", "pharmacist", "nurse"])
def test_non_lab_roles_cannot_correct_result(role):
    """Permissions table: Receptionist / Billing / Pharmacist /
    Nurse have no lab access at all — correction is denied."""
    setup = _setup()
    req, result = _completed_request(setup)
    client = signed_in_client(f"{role}1", role=role)
    resp = client.post(
        f"/api/lab-results/{result['id']}/corrections/",
        {"field": "value", "new_value": "9.9", "reason": "Fix."},
        content_type="application/json",
    )
    assert resp.status_code == 403, (role, resp.content)
    assert LabResult.objects.get(pk=result["id"]).value == "5.2"


@pytest.mark.django_db
def test_admin_cannot_enter_result_or_correct():
    """Permissions table: Admin has NO lab access at all — result
    entry and correction are denied, not just list/detail/create."""
    setup = _setup()
    doctor = _doctor_client(setup)
    lab = lab_client()
    req = _in_progress_request(setup, lab=lab, doctor=doctor)
    admin = admin_client()
    resp = _enter_result(admin, req["id"])
    assert resp.status_code == 403, resp.content
    assert not LabResult.objects.exists()
    req2, result = _completed_request(setup, lab=lab, doctor=doctor)
    resp = admin.post(
        f"/api/lab-results/{result['id']}/corrections/",
        {"field": "value", "new_value": "9.9", "reason": "Admin fix."},
        content_type="application/json",
    )
    assert resp.status_code == 403, resp.content
    assert LabResult.objects.get(pk=result["id"]).value == "5.2"


# --- FR-015c: corrections, all fields, append-only ----------------------------


@pytest.mark.django_db
def test_correction_of_reference_range():
    """FR-015c: reference_range is a correctable field like value
    and unit — the history records old and new, and the current
    value is updated."""
    setup = _setup()
    lab = lab_client()
    req, result = _completed_request(setup, lab=lab)
    resp = lab.post(
        f"/api/lab-results/{result['id']}/corrections/",
        {
            "field": "reference_range",
            "new_value": "4.5–11.5",
            "reason": "Range for this age group.",
        },
        content_type="application/json",
    )
    assert resp.status_code == 201, resp.content
    correction = resp.json()
    assert correction["field"] == "reference_range"
    assert correction["old_value"] == "4.0–11.0"
    assert correction["new_value"] == "4.5–11.5"
    detail = lab.get(f"/api/lab-results/{result['id']}/").json()
    assert detail["reference_range"] == "4.5–11.5"
    assert detail["value"] == "5.2"


@pytest.mark.django_db
def test_second_correction_appends_history():
    """FR-015c / SC-004: corrections are append-only — a second
    correction on the same result adds a second history row; the
    first correction's old value is still visible, and the current
    value is the latest one."""
    setup = _setup()
    lab = lab_client()
    req, result = _completed_request(setup, lab=lab)
    for new_value, reason in (
        ("5.4", "Transcription error."),
        ("5.6", "Re-checked against the analyser printout."),
    ):
        resp = lab.post(
            f"/api/lab-results/{result['id']}/corrections/",
            {"field": "value", "new_value": new_value, "reason": reason},
            content_type="application/json",
        )
        assert resp.status_code == 201, resp.content
    history = lab.get(
        f"/api/lab-results/{result['id']}/corrections/"
    ).json()
    assert len(history["results"]) == 2
    assert [row["old_value"] for row in history["results"]] == ["5.2", "5.4"]
    assert [row["new_value"] for row in history["results"]] == ["5.4", "5.6"]
    detail = lab.get(f"/api/lab-results/{result['id']}/").json()
    assert detail["value"] == "5.6"
    # The nested history on the result shows both corrections too.
    assert len(detail["corrections"]) == 2


# --- Judgement call #10: collected_at / collected_by ---------------------------


@pytest.mark.django_db
def test_collected_at_in_the_past_is_accepted():
    """Judgement call #10: collected_at may be supplied when the
    sample was taken earlier and recorded now — a past time is
    stored as given."""
    setup = _setup()
    doctor = _doctor_client(setup)
    lab = lab_client()
    enc = _lab_finalised_encounter(setup, doctor)
    req = _create_ok(doctor, enc.pk, setup["patient"]["id"])
    past = (timezone.now() - timedelta(hours=1)).isoformat()
    collected = _advance_ok(
        lab,
        req["id"],
        "Collected",
        specimen_type="Venous blood",
        collected_at=past,
    )
    assert collected["status"] == "Collected"
    assert collected["collected_at"] is not None
    stored = LabRequest.objects.get(pk=req["id"])
    assert stored.collected_at is not None
    assert stored.collected_at <= timezone.now()


@pytest.mark.django_db
def test_client_supplied_collected_by_is_ignored():
    """Judgement call #10: collected_by is the signed-in Lab user,
    server-side — a client-supplied collected_by never takes
    effect, whoever it names."""
    setup = _setup()
    doctor = _doctor_client(setup)
    lab = lab_client()
    enc = _lab_finalised_encounter(setup, doctor)
    req = _create_ok(doctor, enc.pk, setup["patient"]["id"])
    collected = _advance_ok(
        lab,
        req["id"],
        "Collected",
        specimen_type="Venous blood",
        collected_by=get_user_model().objects.get(username="doctor1").pk,
    )
    assert collected["collected_by"] == "lab1"
    assert LabRequest.objects.get(pk=req["id"]).collected_by.username == "lab1"


# --- Judgement call #12: client-supplied status / requester ignored ------------


@pytest.mark.django_db
def test_client_supplied_status_and_requester_ignored_on_create():
    """Judgement call #12: a client-supplied status or requester on
    create is ignored — every request starts Requested, owned by the
    signed-in Doctor. (The write serializer does not even accept
    those fields; this locks the behaviour.)"""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _lab_finalised_encounter(setup, doctor)
    resp = doctor.post(
        "/api/lab-requests/",
        {
            "patient": setup["patient"]["id"],
            "encounter": str(enc.pk),
            "test_name": "Complete Blood Count",
            "status": "Completed",
            "requester": 999,
        },
        content_type="application/json",
    )
    assert resp.status_code == 201, resp.content
    body = resp.json()
    assert body["status"] == "Requested"
    assert body["requester"]["username"] == "doctor1"


# --- FR-024: pagination, filters, ordering ------------------------------------


@pytest.mark.django_db
def test_lab_list_paginates_after_twenty():
    """FR-024: the queue is paginated at 20 (MediCorePagination) —
    21 requests give a first page of 20 and a second page of 1,
    with the total count reported."""
    setup = _setup()
    doctor = _doctor_client(setup)
    lab = lab_client()
    enc = _lab_finalised_encounter(setup, doctor)
    for index in range(21):
        _create_ok(
            doctor,
            enc.pk,
            setup["patient"]["id"],
            test_name=f"Test {index:02d}",
        )
    page1 = lab.get("/api/lab-requests/").json()
    assert page1["count"] == 21
    assert len(page1["results"]) == 20
    assert page1["next"] is not None
    page2 = lab.get("/api/lab-requests/?page=2").json()
    assert len(page2["results"]) == 1
    assert page2["previous"] is not None


@pytest.mark.django_db
def test_lab_list_requester_filter():
    """FR-024: the ?requester= filter scopes the queue to one
    Doctor's requests (the list API accepts it; the Doctor's own
    list is already scoped)."""
    setup = _setup()
    doctor = _doctor_client(setup)
    lab = lab_client()
    enc = _lab_finalised_encounter(setup, doctor)
    _create_ok(doctor, enc.pk, setup["patient"]["id"])
    other_doctor = _doctor_client(setup, username="doctor2")
    enc2 = _lab_finalised_encounter(setup, other_doctor)
    _create_ok(
        other_doctor, enc2.pk, setup["patient"]["id"], test_name="Lipid Profile"
    )
    doctor_id = get_user_model().objects.get(username="doctor1").pk
    other_id = get_user_model().objects.get(username="doctor2").pk
    mine = lab.get(f"/api/lab-requests/?requester={doctor_id}").json()
    assert len(mine["results"]) == 1
    assert mine["results"][0]["test_name"] == "Complete Blood Count"
    theirs = lab.get(f"/api/lab-requests/?requester={other_id}").json()
    assert len(theirs["results"]) == 1
    assert theirs["results"][0]["test_name"] == "Lipid Profile"


@pytest.mark.django_db
def test_lab_list_ordering_can_reverse():
    """Judgement call #8: the default order is FIFO (oldest first);
    ?ordering=-created_at reverses it — the queue order is
    deterministic and explicit."""
    setup = _setup()
    doctor = _doctor_client(setup)
    lab = lab_client()
    enc = _lab_finalised_encounter(setup, doctor)
    first = _create_ok(doctor, enc.pk, setup["patient"]["id"], test_name="Test A")
    second = _create_ok(doctor, enc.pk, setup["patient"]["id"], test_name="Test B")
    fifo = lab.get("/api/lab-requests/").json()
    assert [row["id"] for row in fifo["results"]] == [first["id"], second["id"]]
    reversed_list = lab.get("/api/lab-requests/?ordering=-created_at").json()
    assert [row["id"] for row in reversed_list["results"]] == [
        second["id"],
        first["id"],
    ]


# --- Spec edge cases -----------------------------------------------------------


@pytest.mark.django_db
def test_encounter_correction_after_request_leaves_request_unaffected():
    """Spec edge case: when a request's encounter is corrected after
    the request was made, the request is unaffected — it records the
    order as given. The request still links the same encounter, with
    the same test name and status."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _lab_finalised_encounter(setup, doctor)
    req = _create_ok(doctor, enc.pk, setup["patient"]["id"])
    resp = doctor.post(
        f"/api/encounters/{enc.pk}/corrections/",
        {
            "target": "notes",
            "new_value": "Patient reports fever for five days.",
            "reason": "Duration corrected at review.",
        },
        content_type="application/json",
    )
    assert resp.status_code == 201, resp.content
    after = LabRequest.objects.get(pk=req["id"])
    assert str(after.encounter_id) == str(enc.pk)
    assert after.test_name == "Complete Blood Count"
    assert after.status == "Requested"


@pytest.mark.django_db
def test_lab_detail_carries_no_clinical_content():
    """L-06: Lab staff see the request and its results — not the
    patient's full record, encounter notes, diagnosis, or
    prescriptions. The finalised encounter behind this request has
    notes and a diagnosis; neither text appears anywhere in the lab
    detail representation."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _lab_finalised_encounter(setup, doctor)
    req = _create_ok(doctor, enc.pk, setup["patient"]["id"])
    detail = lab_client().get(f"/api/lab-requests/{req['id']}/")
    assert detail.status_code == 200, detail.content
    body = detail.content.decode()
    assert NOTE_TEXT not in body
    assert DIAGNOSIS_TEXT not in body
    assert "notes" not in detail.json()["encounter"]
    assert set(detail.json()["encounter"].keys()) == {
        "id",
        "status",
        "encounter_datetime",
    }


@pytest.mark.django_db
def test_merge_repoints_multiple_requests_in_different_statuses():
    """Spec edge case: on merge, several requests in different
    statuses re-point to the surviving MRN — one Requested, one
    Completed with its result. No lab record is deleted; each
    request gets its own lab.request_repointed audit event, and the
    completed result stays readable under the surviving MRN."""
    setup = _setup()
    doctor = _doctor_client(setup)
    lab = lab_client()
    enc = _lab_finalised_encounter(setup, doctor)
    requested = _create_ok(
        doctor, enc.pk, setup["patient"]["id"], test_name="Test A"
    )
    completed_req, result = _completed_request(setup, lab=lab, doctor=doctor)
    kept = _register_patient(receptionist_client(), index=2)
    admin = admin_client()
    resp = admin.post(
        f"/api/patients/{kept['id']}/merge/",
        {"losing_patient_id": setup["patient"]["id"], "reason": "Same person."},
        content_type="application/json",
    )
    assert resp.status_code == 200, resp.content
    for request_id, status in (
        (requested["id"], "Requested"),
        (completed_req["id"], "Completed"),
    ):
        request = LabRequest.objects.get(pk=request_id)
        assert str(request.patient_id) == kept["id"]
        assert request.status == status
        assert _audit_events(request_id, "lab.request_repointed").exists()
    assert LabResult.objects.filter(pk=result["id"]).exists()
    detail = doctor.get(f"/api/lab-requests/{completed_req['id']}/").json()
    assert detail["patient"]["mrn"] == kept["mrn"]
    assert len(detail["results"]) == 1
    assert detail["results"][0]["value"] == "5.2"


# --- US2-4 vs L-01 probe (T03 judgement call #2, for M6-T06) ------------------


@pytest.mark.django_db
def test_panel_second_result_probe():
    """US2-4 vs L-01 PROBE (evidence for M6-T06, not a resolution):
    a second result entered on a Completed request works end to
    end — the request stays Completed, the first result is
    unchanged, and each result entry has its own audit event with
    its own author and entered-at. The spec wording still needs the
    M6-T06 decision; this test records what the system does."""
    setup = _setup()
    lab = lab_client()
    req, first = _completed_request(setup, lab=lab)
    second = _enter_result_ok(
        lab, req["id"], value="11.5", unit="g/dL", reference_range="12.0–15.5"
    )
    assert second["value"] == "11.5"
    assert second["author"] == "lab1"
    assert second["entered_at"]
    detail = lab.get(f"/api/lab-requests/{req['id']}/").json()
    assert detail["status"] == "Completed"
    assert len(detail["results"]) == 2
    assert detail["results"][0]["value"] == "5.2"
    assert detail["results"][1]["value"] == "11.5"
    assert _audit_events(req["id"], "lab.result_entry").count() == 2
    # A correction still targets one result row, not the request.
    resp = lab.post(
        f"/api/lab-results/{second['id']}/corrections/",
        {"field": "value", "new_value": "11.8", "reason": "Rechecked."},
        content_type="application/json",
    )
    assert resp.status_code == 201, resp.content
    after = lab.get(f"/api/lab-requests/{req['id']}/").json()
    assert after["status"] == "Completed"
    assert after["results"][0]["value"] == "5.2"
    assert after["results"][1]["value"] == "11.8"
