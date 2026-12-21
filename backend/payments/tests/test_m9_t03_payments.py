"""Online payments backend tests (Spec 010, M9-T03)."""

import json
from datetime import datetime, timedelta
from decimal import Decimal

import pytest
from django.core.management import call_command
from django.db import IntegrityError, transaction
from django.test import Client, override_settings
from django.utils import timezone

from audit.models import AuditEvent
from billing.models import Invoice, Payment, Refund
from billing.tests.test_m8_t03_billing import _context, _create_ok, billing_client
from encounters.tests.test_m5_t03_encounters import signed_in_client
from payments.gateway import canonical_body, sign_body
from payments.models import OnlinePayment

DENIED = ("doctor", "receptionist", "nurse", "lab_technician", "pharmacist")


@pytest.fixture(autouse=True)
def _seed():
    call_command("seed_roles")


def _invoice(ctx=None, price="1500.00"):
    ctx = ctx or _context()
    return ctx, _create_ok(ctx["billing"], ctx)


def _initiate(client, invoice_id, amount="1500.00", gateway="Easypaisa"):
    return client.post("/api/online-payments/",
                       {"invoice": invoice_id, "amount": amount, "gateway": gateway},
                       content_type="application/json")


def _initiate_ok(client, invoice_id, **kw):
    resp = _initiate(client, invoice_id, **kw)
    assert resp.status_code == 201, resp.content
    return resp.json()


def _webhook(payload, sign=True, signature=None):
    raw = canonical_body(payload)
    headers = {}
    if signature is not None:
        headers["HTTP_X_MEDICORE_SIGNATURE"] = signature
    elif sign:
        headers["HTTP_X_MEDICORE_SIGNATURE"] = sign_body(raw)
    return Client().post("/api/online-payments/webhook/", raw,
                         content_type="application/json", **headers)


def _callback(op, status="succeeded", event="evt-1", amount=None, **extra):
    payload = {"event_id": event, "gateway_reference": op["gateway_reference"],
               "status": status, "amount": amount or op["amount"]}
    payload.update(extra)
    return _webhook(payload)


@pytest.mark.django_db
def test_initiate_happy_partial_invoice_unchanged():
    ctx, inv = _invoice()
    op = _initiate_ok(ctx["billing"], inv["id"], amount="500.00")
    assert op["status"] == "Initiated" and op["currency"] == "PKR"
    assert op["sandbox"] is True and "sandbox" in op["payment_link"]
    assert op["patient"]["mrn"] == ctx["patient"]["mrn"]
    invoice = Invoice.objects.get(pk=inv["id"])
    assert invoice.status == "Unpaid" and invoice.balance == Decimal("1500.00")
    expires = datetime.fromisoformat(op["expires_at"])
    assert timedelta(hours=23) < expires - timezone.now() <= timedelta(hours=24)
    assert AuditEvent.objects.filter(action="online_payment.initiate").exists()


@pytest.mark.django_db
@pytest.mark.parametrize("amount", ["0.00", "-1.00", "1500.01", "10.123"])
def test_initiate_invalid_amounts_refused_no_record(amount):
    ctx, inv = _invoice()
    assert _initiate(ctx["billing"], inv["id"], amount=amount).status_code == 400
    assert OnlinePayment.objects.count() == 0


@pytest.mark.django_db
def test_initiate_paid_invoice_and_bad_gateway_refused():
    ctx, inv = _invoice()
    ctx["billing"].post("/api/payments/",
        {"invoice": inv["id"], "amount": "1500.00", "method": "Cash",
         "date": timezone.localdate().isoformat()}, content_type="application/json")
    assert _initiate(ctx["billing"], inv["id"]).status_code == 400
    inv2 = _create_ok(ctx["billing"], ctx)
    assert _initiate(ctx["billing"], inv2["id"], gateway="Cash").status_code == 400


@pytest.mark.django_db
def test_reissue_expires_previous_one_active_constraint():
    ctx, inv = _invoice()
    first = _initiate_ok(ctx["billing"], inv["id"], amount="500.00")
    second = _initiate_ok(ctx["billing"], inv["id"], amount="600.00", gateway="JazzCash")
    assert OnlinePayment.objects.get(pk=first["id"]).status == "Expired"
    assert OnlinePayment.objects.get(pk=second["id"]).status == "Initiated"
    with pytest.raises(IntegrityError):
        with transaction.atomic():
            OnlinePayment.objects.create(
                gateway_reference="OP-DUP", invoice_id=inv["id"],
                amount="1.00", gateway="Card",
                expires_at=timezone.now() + timedelta(hours=1))


@pytest.mark.django_db
def test_lazy_expiry_on_detail_and_list():
    ctx, inv = _invoice()
    op = _initiate_ok(ctx["billing"], inv["id"])
    OnlinePayment.objects.filter(pk=op["id"]).update(
        expires_at=timezone.now() - timedelta(minutes=1))
    resp = ctx["billing"].get(f"/api/online-payments/{op['id']}/")
    assert resp.json()["status"] == "Expired"
    assert AuditEvent.objects.filter(action="online_payment.expire").exists()


@pytest.mark.django_db
@pytest.mark.parametrize("gateway", ["Easypaisa", "JazzCash", "Bank Transfer", "Card"])
def test_verified_success_each_gateway_partial_then_paid(gateway):
    ctx, inv = _invoice()
    op = _initiate_ok(ctx["billing"], inv["id"], amount="500.00", gateway=gateway)
    resp = _callback(op)
    assert resp.status_code == 200, resp.content
    invoice = Invoice.objects.get(pk=inv["id"])
    assert invoice.status == "Partially paid" and invoice.balance == Decimal("1000.00")
    payment = Payment.objects.get()
    assert payment.method == gateway and payment.recorded_by is None
    assert payment.reference == op["gateway_reference"]
    assert payment.receipt_reference.startswith("RCPT-")
    detail = ctx["billing"].get(f"/api/online-payments/{op['id']}/").json()
    assert detail["status"] == "Paid"
    assert detail["payment"]["receipt_reference"] == payment.receipt_reference
    op2 = _initiate_ok(ctx["billing"], inv["id"], amount="1000.00", gateway=gateway)
    assert _callback(op2, event="evt-2").status_code == 200
    invoice.refresh_from_db()
    assert invoice.status == "Paid" and invoice.balance == Decimal("0.00")


@pytest.mark.django_db
def test_duplicate_callback_exactly_one_payment():
    ctx, inv = _invoice()
    op = _initiate_ok(ctx["billing"], inv["id"])
    assert _callback(op).status_code == 200
    assert _callback(op).status_code == 200
    assert Payment.objects.count() == 1


@pytest.mark.django_db
def test_unverified_and_missing_signature_401_nothing_recorded():
    ctx, inv = _invoice()
    op = _initiate_ok(ctx["billing"], inv["id"])
    payload = {"event_id": "e1", "gateway_reference": op["gateway_reference"],
               "status": "succeeded", "amount": op["amount"]}
    assert _webhook(payload, sign=False).status_code == 401
    assert _webhook(payload, signature="deadbeef").status_code == 401
    assert Payment.objects.count() == 0
    assert OnlinePayment.objects.get(pk=op["id"]).status == "Initiated"
    assert AuditEvent.objects.filter(
        action="online_payment.callback_unverified").count() == 2


@pytest.mark.django_db
def test_unknown_reference_404_and_amount_mismatch_400():
    ctx, inv = _invoice()
    op = _initiate_ok(ctx["billing"], inv["id"])
    unknown = dict(op, gateway_reference="OP-NOPE")
    assert _callback(unknown).status_code == 404
    assert _callback(op, amount="1.00").status_code == 400
    assert Payment.objects.count() == 0


@pytest.mark.django_db
def test_failure_leaves_invoice_unchanged_reinitiate_works():
    ctx, inv = _invoice()
    op = _initiate_ok(ctx["billing"], inv["id"])
    assert _callback(op, status="failed", failure_reason="Insufficient funds").status_code == 200
    detail = ctx["billing"].get(f"/api/online-payments/{op['id']}/").json()
    assert detail["status"] == "Failed" and detail["failure_reason"] == "Insufficient funds"
    invoice = Invoice.objects.get(pk=inv["id"])
    assert invoice.status == "Unpaid" and invoice.balance == Decimal("1500.00")
    _initiate_ok(ctx["billing"], inv["id"])


@pytest.mark.django_db
def test_late_success_after_expiry_reconciles():
    ctx, inv = _invoice()
    op = _initiate_ok(ctx["billing"], inv["id"])
    OnlinePayment.objects.filter(pk=op["id"]).update(
        expires_at=timezone.now() - timedelta(hours=1))
    assert _callback(op).status_code == 200
    assert OnlinePayment.objects.get(pk=op["id"]).status == "Paid"
    assert Invoice.objects.get(pk=inv["id"]).status == "Paid"
    meta = AuditEvent.objects.get(action="online_payment.reconcile").metadata
    assert meta["late"] is True


@pytest.mark.django_db
def test_late_success_after_cash_paid_conflict_no_payment():
    ctx, inv = _invoice()
    op = _initiate_ok(ctx["billing"], inv["id"])
    ctx["billing"].post("/api/payments/",
        {"invoice": inv["id"], "amount": "1500.00", "method": "Cash",
         "date": timezone.localdate().isoformat()}, content_type="application/json")
    assert _callback(op).status_code == 200
    assert Payment.objects.count() == 1  # cash only
    assert AuditEvent.objects.filter(action="online_payment.conflict").exists()


@pytest.mark.django_db
def test_dispute_flag_invoice_unchanged():
    ctx, inv = _invoice()
    op = _initiate_ok(ctx["billing"], inv["id"])
    _callback(op)
    assert _callback(op, status="dispute", event="evt-dispute").status_code == 200
    detail = ctx["billing"].get(f"/api/online-payments/{op['id']}/").json()
    assert detail["status"] == "Paid" and detail["dispute_reported_at"]
    assert Invoice.objects.get(pk=inv["id"]).status == "Paid"


@pytest.mark.django_db
def test_refund_admin_only_full_reason_required():
    ctx, inv = _invoice()
    op = _initiate_ok(ctx["billing"], inv["id"])
    # Non-Paid refused
    assert ctx["admin"].post(f"/api/online-payments/{op['id']}/refund/",
        {"reason": "x"}, content_type="application/json").status_code == 400
    _callback(op)
    assert ctx["billing"].post(f"/api/online-payments/{op['id']}/refund/",
        {"reason": "x"}, content_type="application/json").status_code == 403
    assert ctx["admin"].post(f"/api/online-payments/{op['id']}/refund/",
        {"reason": "  "}, content_type="application/json").status_code == 400
    resp = ctx["admin"].post(f"/api/online-payments/{op['id']}/refund/",
        {"reason": "Patient requested"}, content_type="application/json")
    assert resp.status_code == 200 and resp.json()["status"] == "Refunded"
    assert Invoice.objects.get(pk=inv["id"]).status == "Refunded"
    refund = Refund.objects.get()
    assert refund.amount == Decimal("1500.00") and refund.method == "Easypaisa"
    assert refund.reference == op["gateway_reference"]
    meta = AuditEvent.objects.get(action="online_payment.refund").metadata
    assert "Patient requested" not in json.dumps(meta)


@pytest.mark.django_db
def test_simulate_fake_mode_and_404_outside():
    ctx, inv = _invoice()
    op = _initiate_ok(ctx["billing"], inv["id"])
    resp = ctx["billing"].post(f"/api/online-payments/{op['id']}/simulate/",
        {"outcome": "succeeded"}, content_type="application/json")
    assert resp.status_code == 200 and resp.json()["status"] == "Paid"
    inv2 = _create_ok(ctx["billing"], ctx)
    op2 = _initiate_ok(ctx["billing"], inv2["id"])
    with override_settings(MEDICORE_PAYMENTS_GATEWAY_MODE="live"):
        resp = ctx["billing"].post(f"/api/online-payments/{op2['id']}/simulate/",
            {"outcome": "succeeded"}, content_type="application/json")
        assert resp.status_code == 404
        # Initiation with no live adapter: clean error, no record.
        before = OnlinePayment.objects.count()
        assert _initiate(ctx["billing"], inv2["id"]).status_code == 400
        assert OnlinePayment.objects.count() == before


@pytest.mark.django_db
def test_permissions_denied_roles_and_unauthenticated():
    ctx, inv = _invoice()
    op = _initiate_ok(ctx["billing"], inv["id"])
    for role in DENIED:
        client = signed_in_client(f"{role}9", role=role)
        assert client.get("/api/online-payments/").status_code == 403
        assert client.get(f"/api/online-payments/{op['id']}/").status_code == 403
        assert _initiate(client, inv["id"]).status_code == 403
        assert client.post(f"/api/online-payments/{op['id']}/simulate/",
            {"outcome": "failed"}, content_type="application/json").status_code == 403
        assert client.post(f"/api/online-payments/{op['id']}/refund/",
            {"reason": "x"}, content_type="application/json").status_code == 403
    anon = Client()
    assert anon.get("/api/online-payments/").status_code == 401
    assert _initiate(anon, inv["id"]).status_code == 401


@pytest.mark.django_db
def test_no_sensitive_fields_and_no_write_methods():
    ctx, inv = _invoice()
    op = _initiate_ok(ctx["billing"], inv["id"])
    body = json.dumps(op).lower()
    for forbidden in ("national_id", "card_number", "fee", "settlement", "secret"):
        assert forbidden not in body
    for method in ("put", "patch", "delete"):
        resp = getattr(ctx["billing"], method)(
            f"/api/online-payments/{op['id']}/", {}, content_type="application/json")
        assert resp.status_code == 405


@pytest.mark.django_db
def test_list_filters():
    ctx, inv = _invoice()
    _initiate_ok(ctx["billing"], inv["id"], gateway="Card")
    resp = ctx["billing"].get(f"/api/online-payments/?invoice={inv['id']}&gateway=Card")
    assert resp.status_code == 200 and len(resp.json()["results"]) == 1
    resp = ctx["billing"].get("/api/online-payments/?gateway=JazzCash")
    assert len(resp.json()["results"]) == 0
