"""Billing gap tests (Spec 008, M8-T05): permission/coverage probes.

Gap analysis verdicts (T03/T04 already cover the rest):
- US1 create/snapshot/refusals/discount/zero-total: covered T03;
  gaps = both-links, wrong-patient appointment, unknown ids,
  quantity/discount shape, discount rounding at the cap.
- US2 payment partial->Paid/overpay/methods/dates: covered T03;
  gaps = missing-field errors, blank non-cash reference, stale-
  balance (concurrent) overpayment simulation, year-boundary
  receipt numbering.
- US3 view/history/privacy: covered T03; gaps = unknown/malformed
  ids 404 no-leak, exact representation key set, combined filters,
  unrecognised status/method filter ignored (codebase precedent,
  cannot widen beyond Billing/Admin scope), ordering.
- US4 void/refund: covered T03; gaps = full status x pay/void/
  refund transition matrix, zero-total Paid refund, refund field
  validation, explicit full amount.
- FR-001..FR-017 / SC-001..SC-006: covered T03 except FR-013
  shape probes, FR-014 refused-action audit honesty + actor/
  outcome, FR-015 unauthenticated on every endpoint.
- Permissions table: denied roles every endpoint covered T03;
  gap = Admin/Billing allowed matrix pinned per action.
- B-01/B-02 year boundary both sequences; B-03 PKR constant in
  payment/refund too; B-04 blank reference; B-05 rounding cap;
  B-06 tax 0 with discount; B-07 zero-total refund; B-08 same
  Billing user creates + pays; B-09 both links; B-10 whitespace
  backdate reason; B-11 zero-total read-only; B-12 lookup with
  appointments + merged patient, case-sensitive exact MRN.
- Merge re-pointing: T03 covered Unpaid/Paid/Voided; gap =
  Partially paid + Refunded, payments/refund retained, surviving
  patient's own invoices untouched.

Run with: backend/.venv/bin/python -m pytest billing/tests/test_m8_t05_gaps.py
"""

import uuid
from datetime import date, timedelta
from decimal import Decimal
from unittest import mock

import pytest
from django.core.management import call_command
from django.test import Client
from django.utils import timezone

from audit.models import AuditEvent
from billing.models import Invoice, Payment, Refund
from billing.tests.test_m8_t03_billing import (
    _context,
    _create,
    _create_ok,
    _get_invoice,
    _make_service,
    _pay,
    _pay_ok,
    _today,
    billing_client,
)
from encounters.tests.test_m5_t03_encounters import (
    _doctor_client,
    _finalise_ready,
    _register_patient,
    _start_ok,
    receptionist_client,
    signed_in_client,
)
from patients.models import Patient


@pytest.fixture(autouse=True)
def _seed_role_groups():
    call_command("seed_roles")


def _void(client, invoice_id, reason="Wrong entry"):
    return client.post(
        f"/api/invoices/{invoice_id}/void/", {"reason": reason},
        content_type="application/json",
    )


def _refund(client, invoice_id, **overrides):
    payload = {
        "method": "Cash", "reference": f"RF-{uuid.uuid4().hex[:8]}",
        "reason": "Service not done", "date": _today().isoformat(),
    }
    payload.update(overrides)
    return client.post(
        f"/api/invoices/{invoice_id}/refund/", payload,
        content_type="application/json",
    )


def _invoice_in_status(ctx, status):
    billing, admin = ctx["billing"], ctx["admin"]
    invoice = _create_ok(billing, ctx)
    if status == "Unpaid":
        pass
    elif status == "Partially paid":
        _pay_ok(billing, invoice["id"], "500.00")
    elif status == "Paid":
        _pay_ok(billing, invoice["id"], "1500.00")
    elif status == "Voided":
        assert _void(billing, invoice["id"]).status_code == 200
    elif status == "Refunded":
        _pay_ok(billing, invoice["id"], "1500.00")
        assert _refund(admin, invoice["id"]).status_code == 200
    return _get_invoice(billing, invoice["id"])


# --- Allowed role x action matrix (permissions table, B-08) -----------------


@pytest.mark.django_db
def test_admin_and_billing_allowed_matrix():
    ctx = _context()
    for name, client in (("billing", ctx["billing"]), ("admin", ctx["admin"])):
        assert client.get("/api/invoices/").status_code == 200, name
        assert client.get(
            f"/api/invoices/lookup/?mrn={ctx['patient']['mrn']}"
        ).status_code == 200, name
        invoice = _create_ok(client, ctx)  # same user creates (B-08)
        payment = _pay_ok(client, invoice["id"], "1500.00")  # and pays
        assert client.get(f"/api/invoices/{invoice['id']}/").status_code == 200
        assert client.get("/api/payments/").status_code == 200
        assert client.get(f"/api/payments/{payment['id']}/").status_code == 200
        voidable = _create_ok(client, ctx)
        assert _void(client, voidable["id"]).status_code == 200, name
        refundable = _create_ok(client, ctx)
        _pay_ok(client, refundable["id"], "1500.00")
        resp = _refund(client, refundable["id"])
        # Refund is the one Admin-only cell (B-07).
        assert resp.status_code == (200 if name == "admin" else 403), name


@pytest.mark.django_db
def test_unauthenticated_every_endpoint_401():
    ctx = _context()
    invoice = _create_ok(ctx["billing"], ctx)
    payment = _pay_ok(ctx["billing"], invoice["id"], "100.00")
    client = Client()
    checks = [
        client.get("/api/invoices/"),
        client.post("/api/invoices/", {}, content_type="application/json"),
        client.get(f"/api/invoices/{invoice['id']}/"),
        client.get(f"/api/invoices/lookup/?mrn={ctx['patient']['mrn']}"),
        client.post(f"/api/invoices/{invoice['id']}/void/", {},
                    content_type="application/json"),
        client.post(f"/api/invoices/{invoice['id']}/refund/", {},
                    content_type="application/json"),
        client.get("/api/payments/"),
        client.post("/api/payments/", {}, content_type="application/json"),
        client.get(f"/api/payments/{payment['id']}/"),
    ]
    for resp in checks:
        assert resp.status_code == 401
        assert invoice["invoice_number"] not in resp.content.decode()


@pytest.mark.django_db
def test_unknown_and_malformed_ids_404_no_leak():
    ctx = _context()
    invoice = _create_ok(ctx["billing"], ctx)
    billing = ctx["billing"]
    for bad_id in (str(uuid.uuid4()), "not-a-uuid"):
        for resp in (
            billing.get(f"/api/invoices/{bad_id}/"),
            _void(billing, bad_id),
            _refund(ctx["admin"], bad_id),
            billing.get(f"/api/payments/{bad_id}/"),
        ):
            assert resp.status_code == 404, (bad_id, resp.status_code)
            assert invoice["invoice_number"] not in resp.content.decode()
            assert "Traceback" not in resp.content.decode()


# --- Create shape probes (FR-001/FR-013, B-09) ------------------------------


@pytest.mark.django_db
def test_create_both_links_and_wrong_patient_appointment():
    from appointments.models import Appointment

    ctx = _context()
    setup = ctx["setup"]
    start = timezone.now() + timedelta(days=1)

    def make_appointment(patient_id):
        return Appointment.objects.create(
            patient_id=patient_id,
            provider_id=setup["provider"]["id"],
            department_id=setup["department"]["id"],
            visit_type_id=setup["visit_type"]["id"],
            scheduled_start=start,
            scheduled_end=start + timedelta(minutes=30),
        )

    own = make_appointment(ctx["patient"]["id"])
    invoice = _create_ok(
        ctx["billing"], ctx, appointment=str(own.pk)
    )  # encounter + appointment both linked (B-09: at least one)
    assert invoice["appointment"]["id"] == str(own.pk)
    assert invoice["encounter"]["id"] == ctx["encounter_id"]
    other = _register_patient(receptionist_client(), index=2)
    foreign = make_appointment(other["id"])
    resp = _create(
        ctx["billing"], ctx, encounter=None, appointment=str(foreign.pk)
    )
    assert resp.status_code == 400
    assert "appointment" in resp.json()


@pytest.mark.django_db
def test_create_unknown_references_and_bad_shapes():
    ctx = _context()
    billing = ctx["billing"]
    unknown = str(uuid.uuid4())
    assert _create(billing, ctx, patient=unknown).status_code == 400
    assert _create(billing, ctx, encounter=unknown).status_code == 400
    assert _create(
        billing, ctx, lines=[{"service": 999999, "quantity": 1}]
    ).status_code == 400
    for quantity in (-1, 1.5, "two", None):
        assert _create(
            billing, ctx,
            lines=[{"service": ctx["service"]["id"], "quantity": quantity}],
        ).status_code == 400, quantity
    # Absurd quantity must be a clean 400, never a 500/overflow.
    resp = _create(
        billing, ctx,
        lines=[{"service": ctx["service"]["id"], "quantity": 999999999}],
    )
    assert resp.status_code == 400, resp.content
    assert Invoice.objects.count() == 0


@pytest.mark.django_db
def test_discount_shape_and_rounding_at_cap():
    ctx = _context()
    billing, admin = ctx["billing"], ctx["admin"]
    for discount in (
        {"type": "bogus", "value": "10.00", "reason": "X"},
        {"type": "fixed", "value": "0.00", "reason": "X"},
        {"type": "fixed", "value": "-5.00", "reason": "X"},
        {"type": "percentage", "value": "10.001", "reason": "X"},
        {"type": "fixed", "value": "10.00", "reason": "   "},
    ):
        assert _create(admin, ctx, discount=discount).status_code == 400, discount
    # Rounding: subtotal 999.95, 10% computes to 100.00 (half-up),
    # which exceeds exactly 10% of subtotal (99.995) — the computed-
    # total cap (judgement #4) refuses Billing, allows Admin, and a
    # fixed 99.99 stays within Billing's cap.
    odd = _make_service(admin, code="ODD", price="999.95", name="Odd price")
    lines = [{"service": odd["id"], "quantity": 1}]
    assert _create(
        billing, ctx, lines=lines,
        discount={"type": "percentage", "value": "10.00", "reason": "X"},
    ).status_code == 400
    invoice = _create_ok(
        billing, ctx, lines=lines,
        discount={"type": "fixed", "value": "99.99", "reason": "X"},
    )
    assert invoice["discount_total"] == "99.99"
    assert invoice["tax_total"] == "0.00"  # B-06 even with discount
    invoice = _create_ok(
        admin, ctx, lines=lines,
        discount={"type": "percentage", "value": "10.00", "reason": "X"},
    )
    assert invoice["discount_total"] == "100.00"
    assert invoice["total"] == "899.95"


# --- Payment shape + concurrent simulation (US2, SC-003) --------------------


@pytest.mark.django_db
def test_payment_missing_fields_and_blank_reference():
    ctx = _context()
    invoice = _create_ok(ctx["billing"], ctx)
    billing = ctx["billing"]
    for payload, field in (
        ({"method": "Cash", "date": _today().isoformat()}, "invoice"),
        ({"invoice": invoice["id"], "method": "Cash"}, "amount"),
        ({"invoice": invoice["id"], "amount": "10.00"}, "method"),
    ):
        resp = billing.post(
            "/api/payments/", payload, content_type="application/json"
        )
        assert resp.status_code == 400 and field in resp.json(), payload
    # Whitespace-only non-cash reference is no reference (B-04).
    assert _pay(
        billing, invoice["id"], "10.00", method="Card", reference="   "
    ).status_code == 400
    # Whitespace-only backdate reason is no reason (B-10).
    assert _pay(
        billing, invoice["id"], "10.00",
        date=(_today() - timedelta(days=1)).isoformat(),
        backdate_reason="   ",
    ).status_code == 400
    # Unknown invoice: clean 400, no Payment row.
    assert _pay(billing, str(uuid.uuid4()), "10.00").status_code == 400
    assert Payment.objects.count() == 0
    # Cash reference is stored if given; currency constant PKR (B-03).
    payment = _pay_ok(
        billing, invoice["id"], "10.00", reference="Counter slip 7"
    )
    assert payment["reference"] == "Counter slip 7"
    assert payment["currency"] == "PKR"


@pytest.mark.django_db
def test_concurrent_payment_overpayment_simulation():
    """Two cashiers read the same 1500.00 balance and each try to
    take 1000.00: the first succeeds, the second — re-checked
    against the locked, updated balance inside its transaction —
    is refused with no Payment row (spec edge case, SC-003).
    Sequential simulation: SQLite select_for_update is a no-op, so
    true parallelism cannot be proven here (T06/PostgreSQL note)."""
    ctx = _context()
    invoice = _create_ok(ctx["billing"], ctx)
    cashier_a = ctx["billing"]
    cashier_b = billing_client("billing2")
    assert _get_invoice(cashier_a, invoice["id"])["balance"] == "1500.00"
    assert _get_invoice(cashier_b, invoice["id"])["balance"] == "1500.00"
    _pay_ok(cashier_a, invoice["id"], "1000.00")
    resp = _pay(cashier_b, invoice["id"], "1000.00")
    assert resp.status_code == 400
    assert Payment.objects.filter(invoice_id=invoice["id"]).count() == 1
    detail = _get_invoice(cashier_b, invoice["id"])
    assert detail["balance"] == "500.00"
    assert detail["status"] == "Partially paid"
    # The exact remaining balance still succeeds afterwards.
    _pay_ok(cashier_b, invoice["id"], "500.00")
    assert _get_invoice(cashier_a, invoice["id"])["status"] == "Paid"


# --- Year-boundary numbering (B-01/B-02) ------------------------------------


@pytest.mark.django_db
def test_numbering_across_year_boundary():
    ctx = _context()
    year = _today().year
    dec31 = date(year, 12, 31)
    jan1 = date(year + 1, 1, 1)
    with mock.patch("billing.services._today", return_value=dec31):
        invoice = _create_ok(ctx["billing"], ctx)
        payment = _pay_ok(
            ctx["billing"], invoice["id"], "1500.00",
            date=dec31.isoformat(),
        )
    assert invoice["invoice_number"] == f"INV-{year}-000001"
    assert payment["receipt_reference"] == f"RCPT-{year}-000001"
    with mock.patch("billing.services._today", return_value=jan1):
        invoice2 = _create_ok(ctx["billing"], ctx)
        payment2 = _pay_ok(
            ctx["billing"], invoice2["id"], "100.00",
            date=jan1.isoformat(),
        )
    # Both sequences reset; prior-year numbers are never reused.
    assert invoice2["invoice_number"] == f"INV-{year + 1}-000001"
    assert payment2["receipt_reference"] == f"RCPT-{year + 1}-000001"


# --- Full transition matrix (FR-008) ----------------------------------------


@pytest.mark.django_db
@pytest.mark.parametrize(
    "status,pay_ok,void_ok,refund_ok",
    [
        ("Unpaid", True, True, False),
        ("Partially paid", True, False, False),
        ("Paid", False, False, True),
        ("Voided", False, False, False),
        ("Refunded", False, False, False),
    ],
)
def test_transition_matrix_every_status(status, pay_ok, void_ok, refund_ok):
    ctx = _context()
    invoice = _invoice_in_status(ctx, status)
    payments_before = Payment.objects.filter(invoice_id=invoice["id"]).count()
    # Probe in an order that cannot mask a later probe: refused
    # actions first, then the allowed one last per action type is
    # impossible on one record, so use a fresh invoice per action.
    for action, allowed in (
        ("pay", pay_ok), ("void", void_ok), ("refund", refund_ok)
    ):
        probe = _invoice_in_status(ctx, status)
        if action == "pay":
            resp = _pay(ctx["billing"], probe["id"], "1.00")
            expected = 201 if allowed else 400
        elif action == "void":
            resp = _void(ctx["billing"], probe["id"])
            expected = 200 if allowed else 400
        else:
            resp = _refund(ctx["admin"], probe["id"])
            expected = 200 if allowed else 400
        assert resp.status_code == expected, (status, action, resp.content)
        if not allowed:
            assert _get_invoice(ctx["billing"], probe["id"])["status"] == status
    assert Payment.objects.filter(invoice_id=invoice["id"]).count() == payments_before


@pytest.mark.django_db
def test_zero_total_paid_is_read_only_and_not_refundable():
    """B-11 + B-07: nothing was paid, so there is nothing to
    refund — a clean 400, never a 500 from the amount constraint."""
    ctx = _context()
    free = _make_service(ctx["admin"], code="FREE2", price="0.00", name="Free")
    invoice = _create_ok(
        ctx["billing"], ctx, lines=[{"service": free["id"], "quantity": 1}]
    )
    assert invoice["status"] == "Paid" and invoice["total"] == "0.00"
    assert _pay(ctx["billing"], invoice["id"], "1.00").status_code == 400
    assert _void(ctx["billing"], invoice["id"]).status_code == 400
    resp = _refund(ctx["admin"], invoice["id"])
    assert resp.status_code == 400, resp.content
    assert Refund.objects.count() == 0
    assert _get_invoice(ctx["billing"], invoice["id"])["status"] == "Paid"


@pytest.mark.django_db
def test_refund_field_validation_and_explicit_full_amount():
    ctx = _context()
    invoice = _invoice_in_status(ctx, "Paid")
    admin = ctx["admin"]
    assert _refund(admin, invoice["id"], reference="   ").status_code == 400
    assert _refund(admin, invoice["id"], reason="   ").status_code == 400
    assert _refund(admin, invoice["id"], method="Cheque").status_code == 400
    assert _refund(
        admin, invoice["id"],
        date=(_today() + timedelta(days=1)).isoformat(),
    ).status_code == 400
    assert _refund(admin, invoice["id"], amount="1500.01").status_code == 400
    assert Refund.objects.count() == 0
    resp = _refund(admin, invoice["id"], amount="1500.00")
    assert resp.status_code == 200, resp.content
    assert resp.json()["refund"]["currency"] == "PKR"
    assert resp.json()["balance"] == "0.00"


# --- Lookup gaps (FR-012, B-12) ---------------------------------------------


@pytest.mark.django_db
def test_lookup_appointments_case_and_merged_patient():
    from appointments.models import Appointment

    ctx = _context()
    setup = ctx["setup"]
    start = timezone.now() + timedelta(days=1)
    Appointment.objects.create(
        patient_id=ctx["patient"]["id"],
        provider_id=setup["provider"]["id"],
        department_id=setup["department"]["id"],
        visit_type_id=setup["visit_type"]["id"],
        scheduled_start=start,
        scheduled_end=start + timedelta(minutes=30),
    )
    data = ctx["billing"].get(
        f"/api/invoices/lookup/?mrn={ctx['patient']['mrn']}"
    ).json()
    assert len(data["appointments"]) == 1
    assert set(data["appointments"][0]) == {"id", "date", "status"}
    # Exact MRN is case-sensitive; surrounding spaces are trimmed.
    assert ctx["billing"].get(
        f"/api/invoices/lookup/?mrn={ctx['patient']['mrn'].lower()}"
    ).status_code == 404
    assert ctx["billing"].get(
        f"/api/invoices/lookup/?mrn= {ctx['patient']['mrn']} "
    ).status_code == 200
    assert ctx["billing"].get("/api/invoices/lookup/").status_code == 404
    # A Merged record still resolves (history readable) but new
    # invoices against it stay refused (T03).
    Patient.objects.filter(pk=ctx["patient"]["id"]).update(
        status=Patient.Status.MERGED
    )
    assert ctx["billing"].get(
        f"/api/invoices/lookup/?mrn={ctx['patient']['mrn']}"
    ).status_code == 200


# --- Filters cannot widen scope (FR-011/FR-024 precedent) -------------------


@pytest.mark.django_db
def test_filters_combined_and_unrecognised_ignored():
    ctx = _context()
    billing = ctx["billing"]
    first = _create_ok(billing, ctx)
    second = _create_ok(billing, ctx)
    _pay_ok(billing, second["id"], "1500.00")
    other = _register_patient(receptionist_client(), index=2)
    # Combined filters narrow together.
    data = billing.get(
        f"/api/invoices/?status=Paid&patient={ctx['patient']['id']}"
    ).json()
    assert [row["id"] for row in data["results"]] == [second["id"]]
    data = billing.get(
        f"/api/invoices/?status=Paid&patient={other['id']}"
    ).json()
    assert data["count"] == 0
    # Unrecognised status/method values are ignored (laboratory/
    # prescriptions precedent): the list stays within Billing/Admin
    # scope, it never widens to a denied role (T03 matrix).
    for url in (
        "/api/invoices/?status=Bogus",
        "/api/invoices/?status=paid",
        "/api/payments/?method=Bogus",
    ):
        resp = billing.get(url)
        assert resp.status_code == 200, url
    assert billing.get("/api/invoices/?status=Bogus").json()["count"] == 2
    # Reversed date range is empty, malformed date is 400.
    tomorrow = (_today() + timedelta(days=1)).isoformat()
    yesterday = (_today() - timedelta(days=1)).isoformat()
    assert billing.get(
        f"/api/invoices/?date_from={tomorrow}&date_to={yesterday}"
    ).json()["count"] == 0
    assert billing.get("/api/invoices/?date_from=nope").status_code == 400
    assert billing.get("/api/payments/?invoice=nope").status_code == 400
    # Newest first.
    data = billing.get("/api/invoices/").json()
    assert [row["id"] for row in data["results"]] == [second["id"], first["id"]]


@pytest.mark.django_db
def test_representation_exact_key_sets():
    ctx = _context()
    invoice = _create_ok(ctx["billing"], ctx)
    payment = _pay_ok(ctx["billing"], invoice["id"], "100.00")
    detail = _get_invoice(ctx["billing"], invoice["id"])
    assert set(detail) == {
        "id", "invoice_number", "patient", "appointment", "encounter",
        "status", "currency", "subtotal", "discount_type",
        "discount_value", "discount_total", "discount_reason",
        "discount_authorised_by", "tax_total", "total", "amount_paid",
        "balance", "lines", "payments", "refund", "created_by",
        "created_at", "updated_at", "voided_by", "voided_at",
        "void_reason", "history",
    }
    assert set(detail["patient"]) == {"id", "mrn", "full_name"}
    assert set(payment) == {
        "id", "invoice", "invoice_number", "amount", "currency",
        "method", "reference", "date", "backdate_reason",
        "receipt_reference", "recorded_by", "recorded_at",
    }
    assert Decimal(detail["amount_paid"]) == Decimal("100.00")


# --- Audit honesty (FR-014, SC-004) -----------------------------------------


@pytest.mark.django_db
def test_refused_actions_write_no_audit_event():
    ctx = _context()
    billing = ctx["billing"]
    invoice = _create_ok(billing, ctx)
    before = AuditEvent.objects.count()
    assert _pay(billing, invoice["id"], "9999.00").status_code == 400
    assert _void(billing, invoice["id"], reason=" ").status_code == 400
    assert _refund(billing, invoice["id"]).status_code == 403
    assert _create(billing, ctx, encounter=None).status_code == 400
    assert billing.get(
        "/api/invoices/lookup/?mrn=MC-1999-999999"
    ).status_code == 404
    assert AuditEvent.objects.count() == before
    # Successful events carry actor + outcome + timestamp.
    _pay_ok(billing, invoice["id"], "100.00")
    event = AuditEvent.objects.get(action="payment.create")
    assert event.actor.username == "billing1"
    assert event.outcome == AuditEvent.Outcome.SUCCESS
    assert event.timestamp is not None
    assert event.metadata["amount"] == "100.00"
    assert event.metadata["balance"] == "1400.00"


# --- Merge re-pointing: remaining statuses ----------------------------------


@pytest.mark.django_db
def test_merge_repoints_partially_paid_and_refunded():
    ctx = _context()
    billing, admin = ctx["billing"], ctx["admin"]
    own = _create_ok(billing, ctx)  # surviving patient's own invoice
    losing = _register_patient(receptionist_client(), index=3)
    doctor = _doctor_client(ctx["setup"], username="doctor2")
    enc = _start_ok(doctor, losing["id"], walk_in=True)
    _finalise_ready(doctor, enc["id"])
    losing_ctx = {**ctx, "patient": losing, "encounter_id": enc["id"]}
    partial = _create_ok(billing, losing_ctx)
    _pay_ok(billing, partial["id"], "500.00")
    refunded = _create_ok(billing, losing_ctx)
    _pay_ok(billing, refunded["id"], "1500.00")
    assert _refund(admin, refunded["id"]).status_code == 200
    resp = admin.post(
        f"/api/patients/{ctx['patient']['id']}/merge/",
        {"losing_patient_id": losing["id"], "reason": "Same person"},
        content_type="application/json",
    )
    assert resp.status_code == 200, resp.content
    detail = _get_invoice(billing, partial["id"])
    assert detail["patient"]["mrn"] == ctx["patient"]["mrn"]
    assert detail["status"] == "Partially paid"
    assert detail["balance"] == "1000.00"
    assert len(detail["payments"]) == 1
    detail = _get_invoice(billing, refunded["id"])
    assert detail["patient"]["mrn"] == ctx["patient"]["mrn"]
    assert detail["status"] == "Refunded"
    assert detail["refund"]["amount"] == "1500.00"
    # Surviving patient's own invoice untouched, no extra events.
    assert _get_invoice(billing, own["id"])["patient"]["mrn"] == (
        ctx["patient"]["mrn"]
    )
    events = AuditEvent.objects.filter(action="invoice.repointed")
    assert events.count() == 2
    for event in events:
        assert "Same person" not in str(event.metadata)
    # Payable after merge under the surviving record.
    _pay_ok(billing, partial["id"], "1000.00")
    assert _get_invoice(billing, partial["id"])["status"] == "Paid"
    # Denied role stays denied after merge.
    doctor_client = signed_in_client("doctor9", role="doctor")
    assert doctor_client.get(
        f"/api/invoices/{partial['id']}/"
    ).status_code == 403
