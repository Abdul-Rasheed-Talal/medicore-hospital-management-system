"""M9-T06 review probes (Spec 010).

Review verdict: US1-US3, FR-001-FR-019, SC-001-SC-006, OP-01-OP-11
verified against T03-T05 implementation and tests; judgement calls
1-8 in services.py confirmed, with two out-of-order callback gaps
fixed here test-first:

1. A failure callback arriving after success (out-of-order delivery)
   overwrote gateway_event_id (the FR-004 idempotency key of the
   success event) and stored a failure_reason on a Paid record.
   Final states (Paid/Refunded/Failed) must treat a later failure
   callback as an audited conflict, changing nothing.
2. A success callback with a future paid_at created a future-dated
   Payment/receipt (Spec 008 rejects future payment dates). The
   server receipt time is used instead; money still reconciles.
"""

from datetime import timedelta

import pytest
from django.core.management import call_command
from django.utils import timezone

from audit.models import AuditEvent
from billing.models import Payment
from payments.models import OnlinePayment
from payments.tests.test_m9_t03_payments import (
    _callback, _initiate_ok, _invoice,
)


@pytest.fixture(autouse=True)
def _seed():
    call_command("seed_roles")


@pytest.mark.django_db
def test_failure_after_paid_preserves_event_id_and_no_failure_reason():
    ctx, inv = _invoice()
    op = _initiate_ok(ctx["billing"], inv["id"])
    assert _callback(op, event="evt-success").status_code == 200
    resp = _callback(op, status="failed", event="evt-late-failure",
                     failure_reason="out of order")
    assert resp.status_code == 200
    row = OnlinePayment.objects.get(pk=op["id"])
    assert row.status == "Paid"
    assert row.gateway_event_id == "evt-success"
    assert row.failure_reason == ""
    assert Payment.objects.count() == 1
    assert AuditEvent.objects.filter(
        action="online_payment.conflict").exists()
    # Duplicate of the original success is still a recognised no-op.
    assert _callback(op, event="evt-success").status_code == 200
    assert Payment.objects.count() == 1


@pytest.mark.django_db
def test_second_failure_callback_does_not_overwrite_first():
    ctx, inv = _invoice()
    op = _initiate_ok(ctx["billing"], inv["id"])
    _callback(op, status="failed", event="evt-f1", failure_reason="declined")
    resp = _callback(op, status="failed", event="evt-f2",
                     failure_reason="different reason")
    assert resp.status_code == 200
    row = OnlinePayment.objects.get(pk=op["id"])
    assert row.status == "Failed"
    assert row.gateway_event_id == "evt-f1"
    assert row.failure_reason == "declined"


@pytest.mark.django_db
def test_future_paid_at_reconciles_with_server_date_not_future():
    ctx, inv = _invoice()
    op = _initiate_ok(ctx["billing"], inv["id"])
    future = (timezone.now() + timedelta(days=30)).isoformat()
    resp = _callback(op, event="evt-future", paid_at=future)
    assert resp.status_code == 200
    payment = Payment.objects.get()
    assert payment.date <= timezone.localdate()
    row = OnlinePayment.objects.get(pk=op["id"])
    assert row.status == "Paid"
    assert row.paid_at <= timezone.now()
