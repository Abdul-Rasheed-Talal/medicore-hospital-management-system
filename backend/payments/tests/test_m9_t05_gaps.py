"""M9-T05 gap tests (Spec 010).

Verdicts: US1 initiate covered T03 + amount edges/expiry boundary here;
US2 reconcile covered T03 + duplicate-sequential/final-state here;
US3 fail/expire covered T03 + malformed webhook here.
FR-001-019, SC-001-006, OP-01-11 covered across T03+T05;
permissions matrix covered T03 (all denied roles, unauthenticated).
Probes: expiry boundary, malformed/missing webhook fields, dispute
on Initiated, refund after dispute, audit metadata leaks.
"""

import json
from datetime import timedelta
from decimal import Decimal

import pytest
from django.core.management import call_command
from django.test import Client
from django.utils import timezone

from audit.models import AuditEvent
from billing.models import Invoice, Payment
from payments.gateway import sign_body
from payments.models import OnlinePayment
from payments.tests.test_m9_t03_payments import (
    _callback, _initiate, _initiate_ok, _invoice, _webhook,
)


@pytest.fixture(autouse=True)
def _seed():
    call_command("seed_roles")


@pytest.mark.django_db
def test_expiry_boundary_exact_and_future():
    ctx, inv = _invoice()
    op = _initiate_ok(ctx["billing"], inv["id"])
    OnlinePayment.objects.filter(pk=op["id"]).update(
        expires_at=timezone.now() + timedelta(minutes=5))
    assert ctx["billing"].get(
        f"/api/online-payments/{op['id']}/").json()["status"] == "Initiated"
    OnlinePayment.objects.filter(pk=op["id"]).update(expires_at=timezone.now())
    assert ctx["billing"].get(
        f"/api/online-payments/{op['id']}/").json()["status"] == "Expired"


@pytest.mark.django_db
@pytest.mark.parametrize("raw", [b"not-json", b"", b"[1,2]"])
def test_malformed_signed_webhook_400_nothing_recorded(raw):
    ctx, inv = _invoice()
    op = _initiate_ok(ctx["billing"], inv["id"])
    resp = Client().post("/api/online-payments/webhook/", raw,
                         content_type="application/json",
                         HTTP_X_MEDICORE_SIGNATURE=sign_body(raw))
    assert resp.status_code == 400
    assert Payment.objects.count() == 0
    assert OnlinePayment.objects.get(pk=op["id"]).status == "Initiated"


@pytest.mark.django_db
@pytest.mark.parametrize("payload", [
    {}, {"event_id": "e"}, {"event_id": "e", "gateway_reference": "x"},
    {"event_id": "e", "gateway_reference": "x", "status": "pending"},
    {"event_id": "", "gateway_reference": "x", "status": "succeeded"},
])
def test_missing_or_bad_webhook_fields_400(payload):
    assert _webhook(payload).status_code == 400
    assert Payment.objects.count() == 0


@pytest.mark.django_db
@pytest.mark.parametrize("amount", ["abc", None, "1500.001", "-1500.00"])
def test_webhook_bad_amount_400(amount):
    ctx, inv = _invoice()
    op = _initiate_ok(ctx["billing"], inv["id"])
    payload = {"event_id": "evt-bad", "gateway_reference": op["gateway_reference"],
               "status": "succeeded", "amount": amount}
    assert _webhook(payload).status_code == 400
    assert Payment.objects.count() == 0


@pytest.mark.django_db
def test_duplicate_sequential_and_second_event_after_paid():
    ctx, inv = _invoice()
    op = _initiate_ok(ctx["billing"], inv["id"])
    for _ in range(3):
        assert _callback(op).status_code == 200
    assert _callback(op, event="evt-other").status_code == 200
    assert Payment.objects.count() == 1
    assert Invoice.objects.get(pk=inv["id"]).balance == Decimal("0.00")


@pytest.mark.django_db
def test_dispute_on_initiated_then_success_reconciles():
    ctx, inv = _invoice()
    op = _initiate_ok(ctx["billing"], inv["id"])
    assert _callback(op, status="dispute", event="evt-d").status_code == 200
    detail = ctx["billing"].get(f"/api/online-payments/{op['id']}/").json()
    assert detail["status"] == "Initiated" and detail["dispute_reported_at"]
    assert _callback(op, event="evt-s").status_code == 200
    assert OnlinePayment.objects.get(pk=op["id"]).status == "Paid"


@pytest.mark.django_db
def test_refund_after_dispute():
    ctx, inv = _invoice()
    op = _initiate_ok(ctx["billing"], inv["id"])
    _callback(op)
    _callback(op, status="dispute", event="evt-d")
    resp = ctx["admin"].post(f"/api/online-payments/{op['id']}/refund/",
        {"reason": "Dispute upheld"}, content_type="application/json")
    assert resp.status_code == 200 and resp.json()["status"] == "Refunded"


@pytest.mark.django_db
def test_failure_after_paid_and_success_after_failed_no_change():
    ctx, inv = _invoice()
    op = _initiate_ok(ctx["billing"], inv["id"])
    _callback(op)
    assert _callback(op, status="failed", event="evt-f",
                     failure_reason="late").status_code == 200
    assert OnlinePayment.objects.get(pk=op["id"]).status == "Paid"
    assert Payment.objects.count() == 1

    inv2_ctx, inv2 = _invoice(ctx)
    op2 = _initiate_ok(ctx["billing"], inv2["id"])
    _callback(op2, status="failed", event="evt-f2", failure_reason="declined")
    assert _callback(op2, event="evt-s2").status_code == 200
    assert OnlinePayment.objects.get(pk=op2["id"]).status == "Failed"
    assert Payment.objects.count() == 1


@pytest.mark.django_db
def test_amount_edges_minimum_and_absurd():
    ctx, inv = _invoice()
    op = _initiate_ok(ctx["billing"], inv["id"], amount="0.01")
    assert _callback(op).status_code == 200
    assert Invoice.objects.get(pk=inv["id"]).balance == Decimal("1499.99")
    for amount in ["9999999999.99", "99999999999.99", "1e20"]:
        assert _initiate(ctx["billing"], inv["id"],
                         amount=amount).status_code == 400


@pytest.mark.django_db
def test_audit_metadata_no_reason_or_payload_leak():
    ctx, inv = _invoice()
    op = _initiate_ok(ctx["billing"], inv["id"])
    _callback(op, status="failed", failure_reason="SECRET-REASON-TEXT")
    metas = json.dumps([e.metadata for e in AuditEvent.objects.all()])
    assert "SECRET-REASON-TEXT" not in metas
    assert "national_id" not in metas and "card" not in metas.lower()
