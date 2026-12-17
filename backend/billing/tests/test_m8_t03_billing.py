"""Billing backend tests (Spec 008, M8-T03).

Covers tasks.md T03 verification list: model constraints/enums;
catalog price default/Admin-only write/Billing read; invoice
create + snapshot; missing/standalone/wrong-patient/Merged/
Archived/inactive refusals; untrusted client values; Decimal
exactness (SC-001); discount B-05 boundaries; zero-total Paid
(B-11); sequential numbers + yearly reset; payments Partially
paid -> Paid (SC-002); overpayment rejected, no Payment row
(SC-003); amount/method/reference/date validation (B-04/B-10);
payment on Voided/Refunded/Paid refused; void rules; refund
Admin-only/full-only (B-07); lookup minimal/exact/404/audited;
every denied role on every endpoint, unauthenticated 401
(SC-005); no national_id/clinical content; audit metadata limits
(SC-004); no PUT/PATCH/DELETE; patient-merge re-pointing.

Dates are derived from the runtime clock (Asia/Karachi today),
never hard-coded.

Run with: backend/.venv/bin/python -m pytest billing/tests/
"""

import json
from datetime import timedelta
from decimal import Decimal

import pytest
from django.core.management import call_command
from django.db import IntegrityError, transaction
from django.test import Client
from django.utils import timezone

from audit.models import AuditEvent
from billing.models import BillingSequence, Invoice, Payment, Refund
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
from organization.models import Service
from patients.models import Patient

DENIED_ROLES = ("doctor", "receptionist", "nurse", "lab_technician", "pharmacist")


@pytest.fixture(autouse=True)
def _seed_role_groups():
    call_command("seed_roles")


def billing_client(username="billing1"):
    return signed_in_client(username, role="billing")


def _today():
    return timezone.localdate()


def _make_service(admin, code="CONS-GEN", price="1500.00", name="General consultation"):
    category = admin.post(
        "/api/service-categories/",
        {"name": f"Cat {code}"},
        content_type="application/json",
    ).json()
    resp = admin.post(
        "/api/services/",
        {"name": name, "code": code, "category": category["id"], "price": price},
        content_type="application/json",
    )
    assert resp.status_code == 201, resp.content
    return resp.json()


def _context():
    """Setup + finalised encounter + priced service + billing client."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _start_ok(doctor, setup["patient"]["id"], walk_in=True)
    _finalise_ready(doctor, enc["id"])
    admin = admin_client()
    service = _make_service(admin)
    return {
        "setup": setup,
        "patient": setup["patient"],
        "encounter_id": enc["id"],
        "service": service,
        "admin": admin,
        "billing": billing_client(),
    }


def _create(client, ctx, **overrides):
    payload = {
        "patient": ctx["patient"]["id"],
        "encounter": ctx["encounter_id"],
        "lines": [{"service": ctx["service"]["id"], "quantity": 1}],
    }
    payload.update(overrides)
    return client.post("/api/invoices/", payload, content_type="application/json")


def _create_ok(client, ctx, **overrides):
    resp = _create(client, ctx, **overrides)
    assert resp.status_code == 201, resp.content
    return resp.json()


def _pay(client, invoice_id, amount, **overrides):
    payload = {
        "invoice": str(invoice_id),
        "amount": amount,
        "method": "Cash",
        "date": _today().isoformat(),
    }
    payload.update(overrides)
    return client.post("/api/payments/", payload, content_type="application/json")


def _pay_ok(client, invoice_id, amount, **overrides):
    resp = _pay(client, invoice_id, amount, **overrides)
    assert resp.status_code == 201, resp.content
    return resp.json()


def _get_invoice(client, invoice_id):
    resp = client.get(f"/api/invoices/{invoice_id}/")
    assert resp.status_code == 200, resp.content
    return resp.json()


# --- Catalog price (B-12) ---------------------------------------------------


@pytest.mark.django_db
def test_service_price_default_and_admin_write_billing_read_only():
    admin = admin_client()
    category = admin.post(
        "/api/service-categories/", {"name": "Consultation"},
        content_type="application/json",
    ).json()
    resp = admin.post(
        "/api/services/",
        {"name": "General consultation", "code": "CONS-GEN",
         "category": category["id"]},
        content_type="application/json",
    )
    assert resp.status_code == 201
    assert resp.json()["price"] == "0.00"
    service_id = resp.json()["id"]
    # Admin sets the price.
    resp = admin.patch(
        f"/api/services/{service_id}/", {"price": "2000.50"},
        content_type="application/json",
    )
    assert resp.status_code == 200, resp.content
    assert resp.json()["price"] == "2000.50"
    # Billing reads it but cannot edit it (FR-016).
    billing = billing_client()
    assert billing.get(f"/api/services/{service_id}/").json()["price"] == "2000.50"
    resp = billing.patch(
        f"/api/services/{service_id}/", {"price": "1.00"},
        content_type="application/json",
    )
    assert resp.status_code == 403
    assert Service.objects.get(pk=service_id).price == Decimal("2000.50")
    # Negative price refused.
    resp = admin.patch(
        f"/api/services/{service_id}/", {"price": "-5.00"},
        content_type="application/json",
    )
    assert resp.status_code == 400


# --- Invoice creation (US1) -------------------------------------------------


@pytest.mark.django_db
def test_create_invoice_happy_path_snapshot_and_number():
    ctx = _context()
    invoice = _create_ok(
        ctx["billing"], ctx,
        lines=[{"service": ctx["service"]["id"], "quantity": 2}],
    )
    year = _today().year
    assert invoice["invoice_number"] == f"INV-{year}-000001"
    assert invoice["status"] == "Unpaid"
    assert invoice["currency"] == "PKR"
    assert invoice["subtotal"] == "3000.00"
    assert invoice["discount_total"] == "0.00"
    assert invoice["tax_total"] == "0.00"
    assert invoice["total"] == "3000.00"
    assert invoice["balance"] == "3000.00"
    assert invoice["amount_paid"] == "0.00"
    assert invoice["patient"]["mrn"] == ctx["patient"]["mrn"]
    assert invoice["encounter"]["id"] == ctx["encounter_id"]
    line = invoice["lines"][0]
    assert line["quantity"] == 2
    assert line["unit_price"] == "1500.00"
    assert line["line_total"] == "3000.00"
    assert line["description"] == "General consultation"
    # Catalog price change afterwards does not alter the invoice.
    ctx["admin"].patch(
        f"/api/services/{ctx['service']['id']}/", {"price": "9999.00"},
        content_type="application/json",
    )
    again = _get_invoice(ctx["billing"], invoice["id"])
    assert again["lines"][0]["unit_price"] == "1500.00"
    assert again["total"] == "3000.00"
    # Sequential numbering.
    second = _create_ok(ctx["billing"], ctx)
    assert second["invoice_number"] == f"INV-{year}-000002"


@pytest.mark.django_db
def test_create_invoice_via_appointment_link():
    from appointments.models import Appointment
    from organization.models import Department, StaffProfile, VisitType

    ctx = _context()
    setup = ctx["setup"]
    start = timezone.now() + timedelta(days=1)
    appointment = Appointment.objects.create(
        patient_id=ctx["patient"]["id"],
        provider_id=setup["provider"]["id"],
        department_id=setup["department"]["id"],
        visit_type_id=setup["visit_type"]["id"],
        scheduled_start=start,
        scheduled_end=start + timedelta(minutes=30),
    )
    invoice = _create_ok(
        ctx["billing"], ctx,
        encounter=None, appointment=str(appointment.pk),
    )
    assert invoice["appointment"]["id"] == str(appointment.pk)
    assert invoice["encounter"] is None


@pytest.mark.django_db
def test_create_invoice_refusals():
    ctx = _context()
    billing = ctx["billing"]
    # Standalone refused (B-09).
    resp = _create(billing, ctx, encounter=None)
    assert resp.status_code == 400
    # Missing patient / lines.
    resp = billing.post(
        "/api/invoices/",
        {"encounter": ctx["encounter_id"],
         "lines": [{"service": ctx["service"]["id"], "quantity": 1}]},
        content_type="application/json",
    )
    assert resp.status_code == 400 and "patient" in resp.json()
    assert _create(billing, ctx, lines=[]).status_code == 400
    assert _create(
        billing, ctx,
        lines=[{"service": ctx["service"]["id"], "quantity": 0}],
    ).status_code == 400
    # Encounter belonging to another patient refused.
    other = _register_patient(receptionist_client(), index=2)
    resp = _create(billing, ctx, patient=other["id"])
    assert resp.status_code == 400
    assert Invoice.objects.count() == 0


@pytest.mark.django_db
def test_create_invoice_merged_archived_refused_inactive_allowed():
    ctx = _context()
    patient = Patient.objects.get(pk=ctx["patient"]["id"])
    for status in (Patient.Status.MERGED, Patient.Status.ARCHIVED):
        patient.status = status
        patient.save(update_fields=["status"])
        assert _create(ctx["billing"], ctx).status_code == 400
    patient.status = Patient.Status.INACTIVE
    patient.save(update_fields=["status"])
    assert _create(ctx["billing"], ctx).status_code == 201


@pytest.mark.django_db
def test_create_invoice_inactive_service_refused():
    ctx = _context()
    Service.objects.filter(pk=ctx["service"]["id"]).update(is_active=False)
    assert _create(ctx["billing"], ctx).status_code == 400
    assert Invoice.objects.count() == 0


@pytest.mark.django_db
def test_client_supplied_prices_totals_number_status_ignored():
    ctx = _context()
    invoice = _create_ok(
        ctx["billing"], ctx,
        invoice_number="INV-1999-999999", status="Paid",
        subtotal="1.00", total="1.00", balance="0.00",
        lines=[{"service": ctx["service"]["id"], "quantity": 1,
                "unit_price": "1.00", "line_total": "1.00"}],
    )
    assert invoice["invoice_number"] != "INV-1999-999999"
    assert invoice["status"] == "Unpaid"
    assert invoice["total"] == "1500.00"
    assert invoice["lines"][0]["unit_price"] == "1500.00"


@pytest.mark.django_db
def test_decimal_exactness_no_float_error():
    """SC-001: 0.10 + 0.20 style amounts sum exactly."""
    ctx = _context()
    admin = ctx["admin"]
    s1 = _make_service(admin, code="TEN-P", price="0.10", name="Ten paisa")
    s2 = _make_service(admin, code="TWENTY-P", price="0.20", name="Twenty paisa")
    invoice = _create_ok(
        ctx["billing"], ctx,
        lines=[
            {"service": s1["id"], "quantity": 1},
            {"service": s2["id"], "quantity": 1},
            {"service": s1["id"], "quantity": 3},
        ],
    )
    assert invoice["subtotal"] == "0.60"
    assert invoice["total"] == "0.60"
    assert isinstance(invoice["total"], str)


# --- Discounts (B-05) -------------------------------------------------------


@pytest.mark.django_db
def test_discount_percentage_and_fixed_within_cap():
    ctx = _context()
    invoice = _create_ok(
        ctx["billing"], ctx,
        discount={"type": "percentage", "value": "10.00",
                  "reason": "Staff family"},
    )
    assert invoice["discount_total"] == "150.00"
    assert invoice["total"] == "1350.00"
    assert invoice["discount_authorised_by"] == "billing1"
    invoice = _create_ok(
        ctx["billing"], ctx,
        discount={"type": "fixed", "value": "150.00", "reason": "Hardship"},
    )
    assert invoice["discount_total"] == "150.00"
    assert invoice["total"] == "1350.00"


@pytest.mark.django_db
def test_discount_above_cap_billing_refused_admin_allowed():
    ctx = _context()
    resp = _create(
        ctx["billing"], ctx,
        discount={"type": "percentage", "value": "10.01", "reason": "X"},
    )
    assert resp.status_code == 400
    resp = _create(
        ctx["billing"], ctx,
        discount={"type": "fixed", "value": "150.01", "reason": "X"},
    )
    assert resp.status_code == 400
    invoice = _create_ok(
        ctx["admin"], ctx,
        discount={"type": "percentage", "value": "50.00", "reason": "Charity"},
    )
    assert invoice["total"] == "750.00"
    assert invoice["discount_authorised_by"] == "admin1"


@pytest.mark.django_db
def test_discount_missing_reason_and_exceeding_subtotal_refused():
    ctx = _context()
    assert _create(
        ctx["admin"], ctx,
        discount={"type": "fixed", "value": "10.00", "reason": ""},
    ).status_code == 400
    assert _create(
        ctx["admin"], ctx,
        discount={"type": "fixed", "value": "1500.01", "reason": "X"},
    ).status_code == 400
    assert _create(
        ctx["admin"], ctx,
        discount={"type": "percentage", "value": "101.00", "reason": "X"},
    ).status_code == 400
    assert Invoice.objects.count() == 0


@pytest.mark.django_db
def test_zero_total_invoice_starts_paid():
    """B-11: free service and 100% Admin discount both start Paid."""
    ctx = _context()
    free = _make_service(ctx["admin"], code="FREE", price="0.00", name="Free camp")
    invoice = _create_ok(
        ctx["billing"], ctx,
        lines=[{"service": free["id"], "quantity": 1}],
    )
    assert invoice["total"] == "0.00"
    assert invoice["status"] == "Paid"
    assert invoice["balance"] == "0.00"
    invoice = _create_ok(
        ctx["admin"], ctx,
        discount={"type": "percentage", "value": "100.00", "reason": "Zakat"},
    )
    assert invoice["status"] == "Paid"
    assert invoice["balance"] == "0.00"


# --- Numbering --------------------------------------------------------------


@pytest.mark.django_db
def test_yearly_sequence_reset():
    ctx = _context()
    year = _today().year
    BillingSequence.objects.create(
        kind=BillingSequence.Kind.INVOICE, year=year - 1, last_value=41
    )
    invoice = _create_ok(ctx["billing"], ctx)
    assert invoice["invoice_number"] == f"INV-{year}-000001"
    # Existing current-year counter continues, never reuses.
    BillingSequence.objects.filter(
        kind=BillingSequence.Kind.INVOICE, year=year
    ).update(last_value=99)
    invoice = _create_ok(ctx["billing"], ctx)
    assert invoice["invoice_number"] == f"INV-{year}-000100"


@pytest.mark.django_db
def test_model_constraints():
    ctx = _context()
    invoice = _create_ok(ctx["billing"], ctx)
    obj = Invoice.objects.get(pk=invoice["id"])
    with pytest.raises(IntegrityError):
        with transaction.atomic():
            Invoice.objects.create(
                invoice_number=obj.invoice_number,
                patient=obj.patient, encounter=obj.encounter,
                subtotal=Decimal("1.00"), total=Decimal("1.00"),
                balance=Decimal("1.00"),
            )
    with pytest.raises(IntegrityError):
        with transaction.atomic():
            Invoice.objects.create(
                invoice_number="INV-2000-000001",
                patient=obj.patient, encounter=obj.encounter,
                subtotal=Decimal("1.00"), total=Decimal("1.00"),
                balance=Decimal("2.00"),
            )
    with pytest.raises(IntegrityError):
        with transaction.atomic():
            Payment.objects.create(
                invoice=obj, amount=Decimal("0.00"), method="Cash",
                date=_today(), receipt_reference="RCPT-2000-000001",
            )


# --- Payments (US2) ---------------------------------------------------------


@pytest.mark.django_db
def test_payment_partial_then_paid_exact_balances():
    """SC-002."""
    ctx = _context()
    invoice = _create_ok(ctx["billing"], ctx)
    payment = _pay_ok(ctx["billing"], invoice["id"], "500.00")
    year = _today().year
    assert payment["receipt_reference"] == f"RCPT-{year}-000001"
    assert payment["invoice_number"] == invoice["invoice_number"]
    detail = _get_invoice(ctx["billing"], invoice["id"])
    assert detail["status"] == "Partially paid"
    assert detail["balance"] == "1000.00"
    assert detail["amount_paid"] == "500.00"
    _pay_ok(ctx["billing"], invoice["id"], "1000.00")
    detail = _get_invoice(ctx["billing"], invoice["id"])
    assert detail["status"] == "Paid"
    assert detail["balance"] == "0.00"
    assert detail["amount_paid"] == "1500.00"
    assert len(detail["payments"]) == 2


@pytest.mark.django_db
def test_overpayment_rejected_no_payment_row():
    """SC-003."""
    ctx = _context()
    invoice = _create_ok(ctx["billing"], ctx)
    resp = _pay(ctx["billing"], invoice["id"], "1500.01")
    assert resp.status_code == 400
    assert Payment.objects.count() == 0
    _pay_ok(ctx["billing"], invoice["id"], "1000.00")
    resp = _pay(ctx["billing"], invoice["id"], "500.01")
    assert resp.status_code == 400
    assert Payment.objects.count() == 1
    detail = _get_invoice(ctx["billing"], invoice["id"])
    assert detail["balance"] == "500.00"
    assert detail["status"] == "Partially paid"


@pytest.mark.django_db
def test_payment_amount_validation():
    ctx = _context()
    invoice = _create_ok(ctx["billing"], ctx)
    for amount in ("0.00", "-10.00", "10.001"):
        assert _pay(ctx["billing"], invoice["id"], amount).status_code == 400
    assert Payment.objects.count() == 0


@pytest.mark.django_db
def test_payment_methods_and_reference_rule():
    ctx = _context()
    invoice = _create_ok(ctx["billing"], ctx)
    for method in ("Card", "Bank Transfer", "Easypaisa", "JazzCash"):
        resp = _pay(ctx["billing"], invoice["id"], "100.00", method=method)
        assert resp.status_code == 400, method
        _pay_ok(
            ctx["billing"], invoice["id"], "100.00",
            method=method, reference=f"TXN-{method}",
        )
    assert _pay(
        ctx["billing"], invoice["id"], "100.00", method="Cheque"
    ).status_code == 400
    detail = _get_invoice(ctx["billing"], invoice["id"])
    assert detail["amount_paid"] == "400.00"


@pytest.mark.django_db
def test_payment_date_rules_backdating():
    """B-10: future and >7-day refused; within 7 days needs reason."""
    ctx = _context()
    invoice = _create_ok(ctx["billing"], ctx)
    today = _today()
    assert _pay(
        ctx["billing"], invoice["id"], "10.00",
        date=(today + timedelta(days=1)).isoformat(),
    ).status_code == 400
    assert _pay(
        ctx["billing"], invoice["id"], "10.00",
        date=(today - timedelta(days=8)).isoformat(),
        backdate_reason="Late entry",
    ).status_code == 400
    assert _pay(
        ctx["billing"], invoice["id"], "10.00",
        date=(today - timedelta(days=7)).isoformat(),
    ).status_code == 400
    payment = _pay_ok(
        ctx["billing"], invoice["id"], "10.00",
        date=(today - timedelta(days=7)).isoformat(),
        backdate_reason="Yesterday's cash entered late",
    )
    assert payment["backdate_reason"] == "Yesterday's cash entered late"


@pytest.mark.django_db
def test_payment_on_paid_voided_refunded_refused():
    ctx = _context()
    billing, admin = ctx["billing"], ctx["admin"]
    paid = _create_ok(billing, ctx)
    _pay_ok(billing, paid["id"], "1500.00")
    assert _pay(billing, paid["id"], "1.00").status_code == 400
    voided = _create_ok(billing, ctx)
    billing.post(
        f"/api/invoices/{voided['id']}/void/", {"reason": "Duplicate"},
        content_type="application/json",
    )
    assert _pay(billing, voided["id"], "1.00").status_code == 400
    admin.post(
        f"/api/invoices/{paid['id']}/refund/",
        {"method": "Cash", "reference": "RF-1", "reason": "Service not done",
         "date": _today().isoformat()},
        content_type="application/json",
    )
    assert _pay(billing, paid["id"], "1.00").status_code == 400


# --- Void / refund (US4) ----------------------------------------------------


@pytest.mark.django_db
def test_void_unpaid_with_reason_only():
    ctx = _context()
    billing = ctx["billing"]
    invoice = _create_ok(billing, ctx)
    assert billing.post(
        f"/api/invoices/{invoice['id']}/void/", {"reason": "  "},
        content_type="application/json",
    ).status_code == 400
    resp = billing.post(
        f"/api/invoices/{invoice['id']}/void/", {"reason": "Wrong patient"},
        content_type="application/json",
    )
    assert resp.status_code == 200
    assert resp.json()["status"] == "Voided"
    assert resp.json()["void_reason"] == "Wrong patient"
    # Retained, never deleted; cannot void again.
    assert Invoice.objects.filter(pk=invoice["id"]).exists()
    assert billing.post(
        f"/api/invoices/{invoice['id']}/void/", {"reason": "Again"},
        content_type="application/json",
    ).status_code == 400


@pytest.mark.django_db
def test_void_with_payments_refused():
    ctx = _context()
    invoice = _create_ok(ctx["billing"], ctx)
    _pay_ok(ctx["billing"], invoice["id"], "100.00")
    resp = ctx["billing"].post(
        f"/api/invoices/{invoice['id']}/void/", {"reason": "Mistake"},
        content_type="application/json",
    )
    assert resp.status_code == 400
    assert _get_invoice(ctx["billing"], invoice["id"])["status"] == "Partially paid"


@pytest.mark.django_db
def test_refund_admin_only_full_amount_only():
    ctx = _context()
    billing, admin = ctx["billing"], ctx["admin"]
    invoice = _create_ok(billing, ctx)
    _pay_ok(billing, invoice["id"], "1500.00")
    payload = {"method": "Cash", "reference": "RF-9",
               "reason": "Service cancelled", "date": _today().isoformat()}
    # Billing cannot refund (B-07).
    assert billing.post(
        f"/api/invoices/{invoice['id']}/refund/", payload,
        content_type="application/json",
    ).status_code == 403
    # Partial amount refused.
    assert admin.post(
        f"/api/invoices/{invoice['id']}/refund/",
        {**payload, "amount": "100.00"}, content_type="application/json",
    ).status_code == 400
    resp = admin.post(
        f"/api/invoices/{invoice['id']}/refund/", payload,
        content_type="application/json",
    )
    assert resp.status_code == 200, resp.content
    detail = resp.json()
    assert detail["status"] == "Refunded"
    assert detail["refund"]["amount"] == "1500.00"
    assert detail["refund"]["processed_by"] == "admin1"
    assert len(detail["payments"]) == 1  # history retained
    # Cannot refund again; duplicate reference refused elsewhere.
    assert admin.post(
        f"/api/invoices/{invoice['id']}/refund/",
        {**payload, "reference": "RF-10"}, content_type="application/json",
    ).status_code == 400
    other = _create_ok(billing, ctx)
    _pay_ok(billing, other["id"], "1500.00")
    assert admin.post(
        f"/api/invoices/{other['id']}/refund/", payload,
        content_type="application/json",
    ).status_code == 400
    assert Refund.objects.count() == 1


@pytest.mark.django_db
def test_refund_non_paid_refused():
    ctx = _context()
    invoice = _create_ok(ctx["billing"], ctx)
    resp = ctx["admin"].post(
        f"/api/invoices/{invoice['id']}/refund/",
        {"method": "Cash", "reference": "RF-2", "reason": "X",
         "date": _today().isoformat()},
        content_type="application/json",
    )
    assert resp.status_code == 400


# --- Lookup (FR-012, B-12) --------------------------------------------------


@pytest.mark.django_db
def test_lookup_minimal_fields_exact_match_audited():
    ctx = _context()
    resp = ctx["billing"].get(
        f"/api/invoices/lookup/?mrn={ctx['patient']['mrn']}"
    )
    assert resp.status_code == 200, resp.content
    data = resp.json()
    assert data["patient"] == {
        "id": ctx["patient"]["id"],
        "mrn": ctx["patient"]["mrn"],
        "full_name": ctx["patient"]["full_name"],
    }
    assert data["encounters"][0]["id"] == ctx["encounter_id"]
    assert set(data["encounters"][0]) == {"id", "date", "status"}
    blob = json.dumps(data)
    assert "national_id" not in blob
    assert AuditEvent.objects.filter(action="invoice.lookup").exists()
    # Exact match only: partial MRN and unknown MRN are generic 404.
    assert ctx["billing"].get(
        f"/api/invoices/lookup/?mrn={ctx['patient']['mrn'][:-1]}"
    ).status_code == 404
    resp = ctx["billing"].get("/api/invoices/lookup/?mrn=MC-1999-999999")
    assert resp.status_code == 404
    assert ctx["patient"]["full_name"] not in resp.content.decode()


# --- Permissions / privacy / audit ------------------------------------------


@pytest.mark.django_db
def test_denied_roles_every_endpoint_no_leak():
    """SC-005."""
    ctx = _context()
    invoice = _create_ok(ctx["billing"], ctx)
    payment = _pay_ok(ctx["billing"], invoice["id"], "100.00")
    for role in DENIED_ROLES:
        client = signed_in_client(f"{role}9", role=role)
        checks = [
            client.get("/api/invoices/"),
            client.get(f"/api/invoices/{invoice['id']}/"),
            client.get(f"/api/invoices/lookup/?mrn={ctx['patient']['mrn']}"),
            _create(client, ctx),
            client.post(
                f"/api/invoices/{invoice['id']}/void/", {"reason": "X"},
                content_type="application/json",
            ),
            client.post(
                f"/api/invoices/{invoice['id']}/refund/",
                {"method": "Cash", "reference": "R", "reason": "X"},
                content_type="application/json",
            ),
            client.get("/api/payments/"),
            client.get(f"/api/payments/{payment['id']}/"),
            _pay(client, invoice["id"], "1.00"),
        ]
        for resp in checks:
            assert resp.status_code == 403, (role, resp.status_code)
            assert invoice["invoice_number"] not in resp.content.decode()


@pytest.mark.django_db
def test_unauthenticated_401():
    client = Client()
    assert client.get("/api/invoices/").status_code == 401
    assert client.get("/api/payments/").status_code == 401
    assert client.get("/api/invoices/lookup/?mrn=X").status_code == 401


@pytest.mark.django_db
def test_no_national_id_or_clinical_content_in_responses():
    ctx = _context()
    invoice = _create_ok(ctx["billing"], ctx)
    _pay_ok(ctx["billing"], invoice["id"], "100.00")
    for url in (
        "/api/invoices/",
        f"/api/invoices/{invoice['id']}/",
        "/api/payments/",
        f"/api/invoices/lookup/?mrn={ctx['patient']['mrn']}",
    ):
        blob = ctx["billing"].get(url).content.decode()
        assert "national_id" not in blob
        assert "35202" not in blob
        assert "Fever" not in blob  # encounter reason_for_visit


@pytest.mark.django_db
def test_audit_events_and_metadata_limits():
    """SC-004: events exist; no reason/reference text in metadata."""
    ctx = _context()
    billing, admin = ctx["billing"], ctx["admin"]
    invoice = _create_ok(
        admin, ctx,
        discount={"type": "percentage", "value": "20.00",
                  "reason": "SECRET-DISCOUNT-REASON"},
    )
    _pay_ok(
        billing, invoice["id"], "1200.00", method="Easypaisa",
        reference="SECRET-TXN-REF",
    )
    admin.post(
        f"/api/invoices/{invoice['id']}/refund/",
        {"method": "Cash", "reference": "SECRET-REFUND-REF",
         "reason": "SECRET-REFUND-REASON", "date": _today().isoformat()},
        content_type="application/json",
    )
    voided = _create_ok(billing, ctx)
    billing.post(
        f"/api/invoices/{voided['id']}/void/",
        {"reason": "SECRET-VOID-REASON"}, content_type="application/json",
    )
    billing.get(f"/api/invoices/lookup/?mrn={ctx['patient']['mrn']}")
    actions = set(AuditEvent.objects.values_list("action", flat=True))
    assert {
        "invoice.create", "payment.create", "invoice.refund",
        "invoice.void", "invoice.lookup",
    } <= actions
    blob = json.dumps(
        list(AuditEvent.objects.values_list("metadata", flat=True))
    )
    for secret in (
        "SECRET-DISCOUNT-REASON", "SECRET-TXN-REF",
        "SECRET-REFUND-REF", "SECRET-REFUND-REASON", "SECRET-VOID-REASON",
    ):
        assert secret not in blob
    detail = _get_invoice(billing, invoice["id"])
    history_actions = [h["action"] for h in detail["history"]]
    assert history_actions == [
        "invoice.create", "payment.create", "invoice.refund",
    ]
    assert all(set(h) == {"action", "actor", "timestamp"}
               for h in detail["history"])


@pytest.mark.django_db
def test_no_put_patch_delete():
    ctx = _context()
    invoice = _create_ok(ctx["billing"], ctx)
    payment = _pay_ok(ctx["billing"], invoice["id"], "100.00")
    billing = ctx["billing"]
    for method in ("put", "patch", "delete"):
        call = getattr(billing, method)
        assert call(
            f"/api/invoices/{invoice['id']}/", {},
            content_type="application/json",
        ).status_code == 405
        assert call(
            f"/api/payments/{payment['id']}/", {},
            content_type="application/json",
        ).status_code == 405
    assert Invoice.objects.filter(pk=invoice["id"]).exists()
    assert Payment.objects.filter(pk=payment["id"]).exists()


@pytest.mark.django_db
def test_list_filters():
    ctx = _context()
    billing = ctx["billing"]
    first = _create_ok(billing, ctx)
    second = _create_ok(billing, ctx)
    _pay_ok(billing, second["id"], "1500.00")
    data = billing.get("/api/invoices/?status=Paid").json()
    assert [row["id"] for row in data["results"]] == [second["id"]]
    data = billing.get(
        f"/api/invoices/?patient={ctx['patient']['id']}"
    ).json()
    assert data["count"] == 2
    assert billing.get("/api/invoices/?patient=not-a-uuid").status_code == 400
    data = billing.get(f"/api/payments/?invoice={second['id']}").json()
    assert data["count"] == 1
    data = billing.get("/api/payments/?method=Card").json()
    assert data["count"] == 0
    today = _today().isoformat()
    data = billing.get(
        f"/api/invoices/?date_from={today}&date_to={today}"
    ).json()
    assert data["count"] == 2
    assert first["id"] != second["id"]


# --- Patient merge re-pointing ----------------------------------------------


@pytest.mark.django_db
def test_merge_repoints_invoices_all_statuses_never_refuses():
    ctx = _context()
    billing, admin = ctx["billing"], ctx["admin"]
    # Losing patient with own encounter + invoices in several states.
    losing = _register_patient(receptionist_client(), index=3)
    doctor = _doctor_client(ctx["setup"], username="doctor2")
    enc = _start_ok(doctor, losing["id"], walk_in=True)
    _finalise_ready(doctor, enc["id"])
    losing_ctx = {**ctx, "patient": losing, "encounter_id": enc["id"]}
    unpaid = _create_ok(billing, losing_ctx)
    paid = _create_ok(billing, losing_ctx)
    _pay_ok(billing, paid["id"], "1500.00")
    voided = _create_ok(billing, losing_ctx)
    billing.post(
        f"/api/invoices/{voided['id']}/void/", {"reason": "Duplicate"},
        content_type="application/json",
    )
    resp = admin.post(
        f"/api/patients/{ctx['patient']['id']}/merge/",
        {"losing_patient_id": losing["id"], "reason": "Same person"},
        content_type="application/json",
    )
    assert resp.status_code == 200, resp.content
    for invoice_id in (unpaid["id"], paid["id"], voided["id"]):
        detail = _get_invoice(billing, invoice_id)
        assert detail["patient"]["mrn"] == ctx["patient"]["mrn"]
    assert _get_invoice(billing, paid["id"])["status"] == "Paid"
    assert len(_get_invoice(billing, paid["id"])["payments"]) == 1
    assert AuditEvent.objects.filter(action="invoice.repointed").count() == 3
    # Readable under surviving MRN via lookup-linked list filter.
    data = billing.get(
        f"/api/invoices/?patient={ctx['patient']['id']}"
    ).json()
    assert data["count"] == 3
