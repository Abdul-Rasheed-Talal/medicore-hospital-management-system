"""Laboratory review / converge (Spec 007, M6-T06): test-first.

Written for the M6-T06 review, which settles the two decisions the
T05 round left open (owner approved both "as proposed", 2026-12-11):

- DECISION 1 (US2-4 vs L-01, panel results): KEEP the implementation
  (T03 judgement call #2 — results/ accepts In-progress AND Completed
  so a panel can have more than one result) and AMEND the spec
  wording: results are entered only from In-progress or Completed; a
  Completed request gains another result row and stays Completed;
  Requested / Collected / Received / Cancelled cannot take a result.
  The T03 panel test and the T05 end-to-end probe already lock the
  behaviour; this file locks the amended refusal wording and adds the
  converge acceptance test for the amendment.
- DECISION 2 (requester vs encounter clinician, new L-14): TIGHTEN
  creation to the encounter's author only, consistent with Spec 005
  E-12 (a Doctor sees only their own encounters). Creating a request
  on another Doctor's finalised encounter is refused with 403, and
  the error leaks nothing about the other Doctor or the encounter.

Tests only, except where a probe fails — then the fix is test-first
in this same branch.

Time discipline (M4-T06 lessons): no hard-coded calendar date is
ever used.

Run with: backend/.venv/bin/python -m pytest laboratory/tests/test_m6_t06_review.py
"""

import pytest
from django.core.management import call_command

from encounters.tests.test_m5_t03_encounters import (
    _doctor_client,
    _setup,
)
from laboratory.models import LabRequest
from laboratory.tests.test_m6_t03_laboratory import (
    _completed_request,
    _create,
    _create_ok,
    _enter_result,
    _enter_result_ok,
    _finalised_encounter,
    lab_client,
)


@pytest.fixture(autouse=True)
def _seed_role_groups():
    call_command("seed_roles")


# --- DECISION 2 (L-14): only the encounter's clinician may order --------


@pytest.mark.django_db
def test_encounter_clinician_creates_own_request():
    """L-14: the Doctor who authored (clinician of) a finalised
    encounter may create a lab request on it; they become requester."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _finalised_encounter(setup, doctor)
    req = _create_ok(doctor, enc.pk, setup["patient"]["id"])
    assert req["status"] == "Requested"
    assert req["requester"]["username"] == "doctor1"


@pytest.mark.django_db
def test_other_doctor_cannot_create_on_another_doctors_encounter():
    """L-14 / Spec 005 E-12: a Doctor may NOT create a lab request on
    another Doctor's finalised encounter — refused with 403. The
    error must not leak the other Doctor's identity or the
    encounter's details (FR-023)."""
    setup = _setup()
    doctor1 = _doctor_client(setup)
    enc = _finalised_encounter(setup, doctor1)
    doctor2 = _doctor_client(setup, username="doctor2")
    resp = _create(doctor2, enc.pk, setup["patient"]["id"])
    assert resp.status_code == 403, resp.content
    body = resp.content.decode()
    assert "doctor1" not in body
    assert str(enc.pk) not in body
    assert LabRequest.objects.count() == 0


@pytest.mark.django_db
def test_other_doctor_cannot_create_even_with_matching_patient():
    """L-14: the refusal is about the encounter's clinician, not the
    patient — doctor2's own patient record does not help when the
    encounter belongs to doctor1."""
    setup = _setup()
    doctor1 = _doctor_client(setup)
    enc = _finalised_encounter(setup, doctor1)
    doctor2 = _doctor_client(setup, username="doctor2")
    resp = _create(
        doctor2, enc.pk, setup["patient"]["id"], test_name="Urinalysis"
    )
    assert resp.status_code == 403, resp.content
    assert LabRequest.objects.count() == 0


# --- DECISION 1 (US2-4 amended): result entry from In-progress or Completed --


@pytest.mark.django_db
def test_result_entry_refusal_names_amended_rule():
    """US2-4 (as amended in M6-T06): a result on a Requested request
    is refused, and the error names the amended rule — In-progress or
    Completed only."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _finalised_encounter(setup, doctor)
    req = _create_ok(doctor, enc.pk, setup["patient"]["id"])
    resp = _enter_result(lab_client(), req["id"])
    assert resp.status_code == 400, resp.content
    assert "In-progress or Completed" in resp.content.decode()


@pytest.mark.django_db
def test_panel_second_result_on_completed_request_stays_completed():
    """US2-4 (as amended in M6-T06) / L-01: a further result may be
    entered on a Completed request — it gains another result row and
    stays Completed. Converge acceptance test for the amendment;
    behaviour was already proved in T03 (panel test) and T05
    (end-to-end probe)."""
    setup = _setup()
    lab = lab_client()
    req, first = _completed_request(setup, lab=lab)
    second = _enter_result_ok(
        lab,
        req["id"],
        value="11.5",
        unit="g/dL",
        reference_range="12.0–15.5",
    )
    assert second["value"] == "11.5"
    assert first["value"] == "5.2"
    detail = lab.get(f"/api/lab-requests/{req['id']}/").json()
    assert detail["status"] == "Completed"
    assert len(detail["results"]) == 2
