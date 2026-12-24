"""Online payment services (Spec 010, M9-T03).

Judgement calls (for M9-T06 review):
1. Adapter failure at initiation creates no record and rolls back
   the re-issue expiry of the previous active payment.
2. Expiry is lazy (no scheduler): Initiated past expires_at becomes
   Expired, audited, on read/list/re-initiate/callback.
3. Late verified success after Expired reconciles while the invoice
   still has balance (FR-018, the one Expired->Paid transition);
   if the invoice was paid another way, no Payment is created and a
   conflict is audited for Admin manual refund (OP-05).
4. A failure callback for an already-Expired payment leaves it
   Expired (the link had already lapsed).
5. Refund requires Paid online payment + Paid invoice and refunds
   the full invoice total (Spec 008 B-07); partial-invoice refunds
   are refused (OP-03 full only).
6. ``Payment.recorded_by`` was already nullable since billing
   0001; M9 only documents null = system/gateway (billing 0002).
7. Simulate is a sandbox-only endpoint driving the same signed
   reconciliation path; it is 404 outside fake mode.
8. Duplicate/conflict callbacks answer 200 (gateway should stop
   retrying); amount mismatch 400, unknown reference 404,
   unverified 401 — audited, nothing recorded.
9. (T06) Out-of-order failure after a final state (Paid/Refunded/
   Failed) is an audited conflict changing nothing; it must not
   overwrite gateway_event_id or store a failure_reason on a Paid
   record. Failure after Expired still leaves Expired (call 4).
10. (T06) A future gateway paid_at reconciles at server time, so
    no future-dated Payment/receipt is created (Spec 008 rule).

Calls 1-8 confirmed in the M9-T06 review against Spec 010
US1-US3 / FR-001-FR-019 / SC-001-SC-006 / OP-01-OP-11.
"""

import json
import uuid
from datetime import timedelta
from decimal import Decimal, InvalidOperation

from django.db import IntegrityError, transaction
from django.utils import timezone
from django.utils.dateparse import parse_datetime
from rest_framework.exceptions import (
    NotFound,
    PermissionDenied,
    ValidationError as DRFValidationError,
)

from accounts.models import Role
from accounts.permissions import user_has_role
from audit.models import AuditEvent
from audit.services import record_event
from billing.models import ZERO, BillingSequence, Invoice, Payment, Refund
from billing.services import MAX_MONEY, _allocate_number, _money, _with_number_retry

from .gateway import GatewayError, canonical_body, get_adapter, is_fake_mode, sign_body, verify_signature
from .models import OnlinePayment

LINK_TTL = timedelta(hours=24)


def _meta(op, **extra):
    meta = {
        "online_payment_id": str(op.pk),
        "invoice_id": str(op.invoice_id),
        "gateway_reference": op.gateway_reference,
        "gateway": op.gateway,
        "amount": str(op.amount),
        "status": op.status,
    }
    meta.update(extra)
    return meta


def expire_stale(queryset=None):
    """Lazy expiry (OP-04): mark overdue Initiated payments Expired."""
    now = timezone.now()
    qs = OnlinePayment.objects.filter(
        status=OnlinePayment.Status.INITIATED, expires_at__lte=now
    )
    if queryset is not None:
        qs = qs.filter(pk__in=queryset.values("pk"))
    for op in qs.select_related("invoice"):
        with transaction.atomic():
            locked = OnlinePayment.objects.select_for_update().get(pk=op.pk)
            if locked.status != OnlinePayment.Status.INITIATED:
                continue
            locked.status = OnlinePayment.Status.EXPIRED
            locked.save(update_fields=["status", "updated_at"])
            record_event(actor=None, action="online_payment.expire",
                         target=locked, metadata=_meta(locked))


def initiate(*, user, data):
    amount = data["amount"]
    if amount != _money(amount) or amount <= 0:
        raise DRFValidationError({"amount": "Amount must be positive with at most 2 decimal places."})
    if amount > MAX_MONEY:
        raise DRFValidationError({"amount": "Amount exceeds the maximum recordable amount."})
    invoice_id = data["invoice"].pk if hasattr(data["invoice"], "pk") else data["invoice"]
    with transaction.atomic():
        invoice = Invoice.objects.select_for_update().get(pk=invoice_id)
        if invoice.status not in (Invoice.Status.UNPAID, Invoice.Status.PARTIALLY_PAID):
            raise DRFValidationError(
                {"invoice": f"A {invoice.status} invoice cannot accept online payments."})
        if amount > invoice.balance:
            raise DRFValidationError(
                {"amount": f"Amount exceeds the outstanding balance of {invoice.balance}."})
        # Re-issue (OP-04): expire any previous active payment.
        for previous in OnlinePayment.objects.select_for_update().filter(
            invoice=invoice, status=OnlinePayment.Status.INITIATED
        ):
            previous.status = OnlinePayment.Status.EXPIRED
            previous.save(update_fields=["status", "updated_at"])
            record_event(actor=user, action="online_payment.expire",
                         target=previous, metadata=_meta(previous))
        try:
            reference, link = get_adapter().initiate(
                amount=amount, gateway=data["gateway"])
        except GatewayError as exc:
            raise DRFValidationError(str(exc))
        op = OnlinePayment.objects.create(
            gateway_reference=reference, invoice=invoice, amount=amount,
            gateway=data["gateway"], payment_link=link,
            expires_at=timezone.now() + LINK_TTL, initiated_by=user,
        )
        record_event(actor=user, action="online_payment.initiate",
                     target=op, metadata=_meta(op))
        return op


def _security_audit(action, metadata):
    record_event(actor=None, action=action, target_type="OnlinePayment",
                 target_id="", outcome=AuditEvent.Outcome.FAILURE,
                 metadata=metadata)


def reconcile_signed(raw_body, signature):
    """Webhook entry: verify HMAC before trusting any field."""
    if not verify_signature(raw_body, signature):
        _security_audit("online_payment.callback_unverified", {})
        return 401, {"detail": "Invalid signature."}
    try:
        payload = json.loads(raw_body.decode() or "{}")
    except (ValueError, UnicodeDecodeError):
        return 400, {"detail": "Malformed callback payload."}
    if not isinstance(payload, dict):
        return 400, {"detail": "Malformed callback payload."}
    return reconcile(payload)


def reconcile(payload):
    event_id = str(payload.get("event_id") or "").strip()
    reference = str(payload.get("gateway_reference") or "").strip()
    outcome = str(payload.get("status") or "").strip()
    if not event_id or not reference or outcome not in ("succeeded", "failed", "dispute"):
        return 400, {"detail": "Callback requires event_id, gateway_reference and a valid status."}
    # Duplicate delivery (OP-05): no-op success, never a second Payment.
    existing = OnlinePayment.objects.filter(gateway_event_id=event_id).first()
    if existing is not None:
        return 200, {"detail": "Duplicate callback ignored.", "status": existing.status}
    op = OnlinePayment.objects.filter(gateway_reference=reference).first()
    if op is None:
        _security_audit("online_payment.callback_unknown_reference",
                        {"gateway_reference": reference, "event_id": event_id})
        return 404, {"detail": "Unknown gateway reference."}
    try:
        amount = Decimal(str(payload.get("amount")))
    except (InvalidOperation, TypeError):
        amount = None
    if amount is None or amount != op.amount:
        record_event(actor=None, action="online_payment.callback",
                     target=op, outcome=AuditEvent.Outcome.FAILURE,
                     metadata=_meta(op, event_id=event_id, result="amount_mismatch"))
        return 400, {"detail": "Callback amount does not match the initiated amount."}

    def _apply():
        with transaction.atomic():
            locked = (OnlinePayment.objects.select_for_update()
                      .select_related("invoice").get(pk=op.pk))
            invoice = Invoice.objects.select_for_update().get(pk=locked.invoice_id)
            late = False
            if (locked.status == OnlinePayment.Status.INITIATED
                    and locked.expires_at <= timezone.now()):
                locked.status = OnlinePayment.Status.EXPIRED
                locked.save(update_fields=["status", "updated_at"])
                record_event(actor=None, action="online_payment.expire",
                             target=locked, metadata=_meta(locked))
            record_event(actor=None, action="online_payment.callback",
                         target=locked,
                         metadata=_meta(locked, event_id=event_id, result=outcome))
            if outcome == "dispute":
                locked.dispute_reported_at = timezone.now()
                locked.gateway_event_id = event_id
                locked.save(update_fields=["dispute_reported_at", "gateway_event_id", "updated_at"])
                record_event(actor=None, action="online_payment.dispute",
                             target=locked, metadata=_meta(locked, event_id=event_id))
                return 200, {"detail": "Dispute recorded.", "status": locked.status}
            if outcome == "failed":
                if locked.status in (OnlinePayment.Status.PAID,
                                     OnlinePayment.Status.REFUNDED,
                                     OnlinePayment.Status.FAILED):
                    # Out-of-order failure after a final state (T06):
                    # audited conflict, nothing changes — in particular
                    # gateway_event_id (FR-004 idempotency key) and any
                    # stored failure_reason are preserved.
                    record_event(actor=None, action="online_payment.conflict",
                                 target=locked,
                                 metadata=_meta(locked, event_id=event_id,
                                                result="failure_after_final"))
                    return 200, {"detail": "Payment already final; conflict audited.",
                                 "status": locked.status}
                if locked.status == OnlinePayment.Status.INITIATED:
                    locked.status = OnlinePayment.Status.FAILED
                    locked.failure_reason = str(payload.get("failure_reason") or "")[:2000]
                locked.gateway_event_id = event_id
                locked.save(update_fields=["status", "failure_reason", "gateway_event_id", "updated_at"])
                record_event(actor=None, action="online_payment.fail",
                             target=locked, metadata=_meta(locked, event_id=event_id))
                return 200, {"detail": "Failure recorded.", "status": locked.status}
            # succeeded
            if locked.status not in (OnlinePayment.Status.INITIATED, OnlinePayment.Status.EXPIRED):
                locked.gateway_event_id = event_id
                locked.save(update_fields=["gateway_event_id", "updated_at"])
                record_event(actor=None, action="online_payment.conflict",
                             target=locked, metadata=_meta(locked, event_id=event_id, result="already_final"))
                return 200, {"detail": "Payment already final; conflict audited.", "status": locked.status}
            late = locked.status == OnlinePayment.Status.EXPIRED
            if invoice.status not in (Invoice.Status.UNPAID, Invoice.Status.PARTIALLY_PAID) \
                    or locked.amount > invoice.balance:
                locked.gateway_event_id = event_id
                locked.save(update_fields=["gateway_event_id", "updated_at"])
                record_event(actor=None, action="online_payment.conflict",
                             target=locked, metadata=_meta(locked, event_id=event_id, result="invoice_already_paid"))
                return 200, {"detail": "Invoice already paid another way; conflict audited for manual refund.",
                             "status": locked.status}
            paid_at = parse_datetime(str(payload.get("paid_at") or "")) or timezone.now()
            if timezone.is_naive(paid_at):
                paid_at = timezone.make_aware(paid_at, timezone.get_current_timezone())
            if paid_at > timezone.now():
                # Future gateway timestamp (T06): Spec 008 rejects
                # future payment dates; reconcile at server time.
                paid_at = timezone.now()
            payment = Payment.objects.create(
                invoice=invoice, amount=locked.amount, method=locked.gateway,
                reference=locked.gateway_reference,
                date=timezone.localtime(paid_at).date(),
                receipt_reference=_allocate_number(BillingSequence.Kind.RECEIPT, "RCPT"),
                recorded_by=None,
            )
            invoice.balance = _money(invoice.balance - locked.amount)
            invoice.status = (Invoice.Status.PAID if invoice.balance == ZERO
                              else Invoice.Status.PARTIALLY_PAID)
            invoice.save(update_fields=["balance", "status", "updated_at"])
            locked.status = OnlinePayment.Status.PAID
            locked.payment = payment
            locked.paid_at = paid_at
            locked.gateway_event_id = event_id
            locked.save(update_fields=["status", "payment", "paid_at", "gateway_event_id", "updated_at"])
            record_event(actor=None, action="online_payment.reconcile",
                         target=locked,
                         metadata=_meta(locked, event_id=event_id,
                                        receipt_reference=payment.receipt_reference,
                                        late=late))
            return 200, {"detail": "Payment reconciled.", "status": locked.status,
                         "receipt_reference": payment.receipt_reference}

    try:
        return _with_number_retry(_apply)
    except IntegrityError:
        # Concurrent duplicate event id lost the race: no-op success.
        existing = OnlinePayment.objects.filter(gateway_event_id=event_id).first()
        if existing is not None:
            return 200, {"detail": "Duplicate callback ignored.", "status": existing.status}
        raise


def refund(*, user, online_payment, data):
    if not user_has_role(user, Role.ADMIN):
        raise PermissionDenied("Only an Admin may refund an online payment.")
    reason = (data.get("reason") or "").strip()
    if not reason:
        raise DRFValidationError({"reason": "A reason is required to refund."})
    with transaction.atomic():
        op = (OnlinePayment.objects.select_for_update()
              .select_related("invoice").get(pk=online_payment.pk))
        invoice = Invoice.objects.select_for_update().get(pk=op.invoice_id)
        if op.status != OnlinePayment.Status.PAID or invoice.status != Invoice.Status.PAID:
            raise DRFValidationError(
                "Only a Paid online payment on a Paid invoice can be refunded in full.")
        reference = (data.get("reference") or "").strip() or op.gateway_reference
        if Refund.objects.filter(reference=reference).exists():
            raise DRFValidationError({"reference": "A refund with this reference already exists."})
        refund_row = Refund.objects.create(
            invoice=invoice, amount=invoice.total, method=op.gateway,
            date=timezone.localdate(), reference=reference, reason=reason,
            processed_by=user,
        )
        invoice.status = Invoice.Status.REFUNDED
        invoice.save(update_fields=["status", "updated_at"])
        op.status = OnlinePayment.Status.REFUNDED
        op.save(update_fields=["status", "updated_at"])
        record_event(actor=user, action="online_payment.refund", target=op,
                     metadata=_meta(op, refund_amount=str(refund_row.amount)))
        record_event(actor=user, action="invoice.refund", target=invoice,
                     metadata={"invoice_number": invoice.invoice_number,
                               "from": Invoice.Status.PAID,
                               "to": Invoice.Status.REFUNDED,
                               "amount": str(refund_row.amount)})
        return op


def simulate(*, user, online_payment, outcome):
    """Sandbox only: drive the same signed reconciliation path."""
    if not is_fake_mode():
        raise NotFound("Sandbox simulation is not available.")
    payload = {
        "event_id": f"sandbox-{uuid.uuid4().hex}",
        "gateway_reference": online_payment.gateway_reference,
        "status": outcome,
        "amount": str(online_payment.amount),
        "paid_at": timezone.now().isoformat(),
        "failure_reason": "Sandbox simulated failure." if outcome == "failed" else "",
    }
    raw = canonical_body(payload)
    status_code, body = reconcile_signed(raw, sign_body(raw))
    if status_code >= 400:
        raise DRFValidationError(body.get("detail", "Simulation failed."))
    return OnlinePayment.objects.get(pk=online_payment.pk)
