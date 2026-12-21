"""Invoice, payment, void, refund, lookup, and merge services
(Spec 008, M8).

Business rules live here, not in views/serializers:

- Create (US1, FR-001–FR-004, B-09/B-11/B-12): Billing/Admin only
  (permission class); patient + at least one of appointment/
  encounter required, links must belong to the patient, standalone
  refused; Merged/Archived patients refused (Inactive allowed);
  inactive services refused; unit prices snapshotted server-side
  from Service.price; Decimal arithmetic quantised to 2dp;
  discount authorisation on the computed total (B-05); tax 0
  (B-06); zero total starts Paid (B-11), otherwise Unpaid.
- Payment (US2, FR-005–FR-007, B-02/B-04/B-10): Unpaid/Partially
  paid only; positive 2dp amount; non-cash reference required;
  date not future, at most 7 days past with reason when backdated
  (Asia/Karachi today); overpayment rejected inside the
  transaction with the invoice row locked and balance re-checked;
  balance + status update in the same transaction.
- Void (US4, FR-008/FR-009): Unpaid only, non-blank reason, any
  recorded payment refuses. Refund (B-07): Admin only, Paid only,
  full paid amount only, method/date/reference/reason required,
  reference unique; invoice becomes Refunded, history retained.
- Lookup (FR-012, B-12): exact MRN only, patient id/MRN/name plus
  appointment/encounter ids/dates/statuses, generic 404, audited.
- Audit (FR-014): invoice.create / invoice.void / invoice.refund /
  payment.create / invoice.lookup / invoice.repointed in the same
  transaction as each mutation. Metadata: ids, invoice/receipt
  numbers, MRN, status, amounts as decimal strings — never reason
  text, never transaction references, never clinical content.

Judgement calls (confirmed in the M8-T06 review, 2026-12-20):
1. Client-supplied prices/totals/number/status/balance/receipt
   reference are ignored, not refused — they are not write
   serializer fields (prescriptions judgement call #1 precedent).
   The server value is always authoritative.
2. New invoices are refused for Merged/Archived patients and
   allowed for Inactive patients (plan.md judgement call; spec
   Edge Cases). Existing invoices stay readable after merge/
   archive.
3. Duplicate service lines on one invoice are kept as separate
   lines as entered; the spec does not require merging them.
4. Discount percentage totals are quantised to 2dp with
   ROUND_HALF_UP, and the B-05 10% cap compares the computed
   discount total against exactly 10% of the subtotal, so fixed
   and percentage discounts are capped identically. A discount
   of exactly 10% is allowed for Billing.
5. Payment/refund ``date`` defaults to today (Asia/Karachi) when
   omitted; the contract always sends it, but a same-day counter
   payment needs no date entry. Refund dates may be backdated
   without the B-10 window/reason rule — B-10 governs payments;
   refund date is only refused when future.
6. Number allocation retries the whole creation/payment
   transaction on a unique-constraint IntegrityError (SQLite,
   where select_for_update is a no-op), bounded attempts;
   PostgreSQL row locking makes collisions impossible there.
   A rolled-back attempt may consume a sequence value — gaps are
   acceptable, reuse is not.
7. Lookup returns appointment/encounter dates as Asia/Karachi
   calendar dates (ISO), matching the contract's ``date`` field;
   no times, providers, or clinical fields.
8. Merge re-pointing is always safe — no per-patient uniqueness
   rule exists for invoices, so re-pointing never refuses the
   merge (prescriptions judgement call #7). All statuses move;
   appointment/encounter FKs, payments, and refunds are unchanged.
9. Invoice list/detail use one serializer (prescriptions
   precedent); history is derived from audit events at read time
   (actor + timestamp + action only).
"""

from datetime import timedelta
from decimal import ROUND_HALF_UP, Decimal

from django.db import IntegrityError, transaction
from django.utils import timezone
from rest_framework.exceptions import (
    NotFound,
    PermissionDenied,
    ValidationError as DRFValidationError,
)

from accounts.models import Role
from accounts.permissions import user_has_role
from audit.services import record_event
from patients.models import Patient

from .models import (
    ZERO,
    BillingSequence,
    Invoice,
    InvoiceLineItem,
    Payment,
    PaymentMethod,
    Refund,
)

CENT = Decimal("0.01")
# Decimal(12, 2) storage ceiling (M8-T05 gap: an absurd quantity
# overflowed the column and 500'd instead of a clean 400).
MAX_MONEY = Decimal("9999999999.99")
MAX_NUMBER_ATTEMPTS = 4
BACKDATE_WINDOW_DAYS = 7
BILLING_DISCOUNT_CAP = Decimal("0.10")


def _money(value):
    return Decimal(value).quantize(CENT, rounding=ROUND_HALF_UP)


def _today():
    """Asia/Karachi calendar today (settings TIME_ZONE)."""
    return timezone.localdate()


def _allocate_number(kind, prefix):
    """Allocate the next INV/RCPT number for the Karachi year.
    Must run inside the creation/payment transaction."""
    year = _today().year
    sequence, _ = BillingSequence.objects.get_or_create(
        kind=kind, year=year, defaults={"last_value": 0}
    )
    sequence = (
        BillingSequence.objects.select_for_update().get(pk=sequence.pk)
    )
    sequence.last_value += 1
    sequence.save(update_fields=["last_value"])
    return f"{prefix}-{year}-{sequence.last_value:06d}"


def _with_number_retry(create):
    """Run ``create()`` (which opens its own transaction and
    allocates a number); retry on unique-constraint collision —
    the SQLite path where select_for_update does not lock
    (judgement call #6)."""
    last_error = None
    for _ in range(MAX_NUMBER_ATTEMPTS):
        try:
            return create()
        except IntegrityError as exc:
            last_error = exc
    raise last_error


def _compute_discount(*, user, subtotal, discount):
    """Return (type, value, total, reason) or all-None/zero.
    Enforces B-05 authorisation on the computed total."""
    if not discount:
        return None, None, ZERO, ""
    discount_type = discount["type"]
    value = _money(discount["value"])
    reason = (discount.get("reason") or "").strip()
    if value <= 0:
        raise DRFValidationError(
            {"discount": {"value": "Discount value must be positive."}}
        )
    if not reason:
        raise DRFValidationError(
            {"discount": {"reason": "A discount reason is required."}}
        )
    if discount_type == Invoice.DiscountType.PERCENTAGE:
        if value > Decimal("100"):
            raise DRFValidationError(
                {
                    "discount": {
                        "value": "Percentage discount cannot exceed 100%."
                    }
                }
            )
        total = _money(subtotal * value / Decimal("100"))
    else:
        total = value
    if total > subtotal:
        raise DRFValidationError(
            {"discount": {"value": "Discount cannot exceed the subtotal."}}
        )
    cap = subtotal * BILLING_DISCOUNT_CAP
    if total > cap and not user_has_role(user, Role.ADMIN):
        raise DRFValidationError(
            {
                "discount": {
                    "value": "Billing may apply a discount of up to "
                    "10% of the subtotal; a larger discount needs "
                    "an Admin."
                }
            }
        )
    return discount_type, value, total, reason


def create_invoice(*, user, data):
    """Create an invoice (US1). ``data`` is serializer-validated."""
    patient = data["patient"]
    appointment = data.get("appointment")
    encounter = data.get("encounter")
    if appointment is None and encounter is None:
        raise DRFValidationError(
            {
                "appointment": "An invoice must link to an appointment "
                "or an encounter; standalone invoices are not allowed."
            }
        )
    if appointment is not None and appointment.patient_id != patient.pk:
        raise DRFValidationError(
            {"appointment": "This appointment belongs to another patient."}
        )
    if encounter is not None and encounter.patient_id != patient.pk:
        raise DRFValidationError(
            {"encounter": "This encounter belongs to another patient."}
        )
    if patient.status in (Patient.Status.MERGED, Patient.Status.ARCHIVED):
        raise DRFValidationError(
            {
                "patient": "New invoices cannot be created for a "
                f"{patient.status} patient."
            }
        )
    lines = data["lines"]
    for line in lines:
        if not line["service"].is_active:
            raise DRFValidationError(
                {
                    "lines": f"Service {line['service'].code} is "
                    "inactive and cannot be invoiced."
                }
            )
    priced_lines = []
    subtotal = ZERO
    for line in lines:
        service = line["service"]
        quantity = line["quantity"]
        unit_price = _money(service.price)
        line_total = _money(unit_price * quantity)
        subtotal += line_total
        priced_lines.append((service, quantity, unit_price, line_total))
    if subtotal > MAX_MONEY:
        raise DRFValidationError(
            {"lines": "Invoice total exceeds the maximum recordable amount."}
        )
    subtotal = _money(subtotal)
    discount_type, discount_value, discount_total, discount_reason = (
        _compute_discount(
            user=user, subtotal=subtotal, discount=data.get("discount")
        )
    )
    total = _money(subtotal - discount_total)
    status = (
        Invoice.Status.PAID if total == ZERO else Invoice.Status.UNPAID
    )

    def _create():
        with transaction.atomic():
            invoice = Invoice.objects.create(
                invoice_number=_allocate_number(
                    BillingSequence.Kind.INVOICE, "INV"
                ),
                patient=patient,
                appointment=appointment,
                encounter=encounter,
                status=status,
                subtotal=subtotal,
                discount_type=discount_type,
                discount_value=discount_value,
                discount_total=discount_total,
                discount_reason=discount_reason,
                discount_authorised_by=user if discount_type else None,
                tax_total=ZERO,
                total=total,
                balance=total,
                created_by=user,
            )
            InvoiceLineItem.objects.bulk_create(
                [
                    InvoiceLineItem(
                        invoice=invoice,
                        service=service,
                        description=service.name,
                        quantity=quantity,
                        unit_price=unit_price,
                        line_total=line_total,
                    )
                    for service, quantity, unit_price, line_total in priced_lines
                ]
            )
            record_event(
                actor=user,
                action="invoice.create",
                target=invoice,
                metadata={
                    "invoice_number": invoice.invoice_number,
                    "patient_mrn": patient.mrn,
                    "status": status,
                    "total": str(total),
                },
            )
            return invoice

    return _with_number_retry(_create)


def record_payment(*, user, data):
    """Record a payment (US2). Balance/status update in the same
    transaction with the invoice row locked (FR-006/FR-007)."""
    amount = _money(data["amount"])
    if amount <= 0:
        raise DRFValidationError(
            {"amount": "Payment amount must be positive."}
        )
    method = data["method"]
    reference = (data.get("reference") or "").strip()
    if method != PaymentMethod.CASH and not reference:
        raise DRFValidationError(
            {
                "reference": "A transaction reference is required "
                "for non-cash payments."
            }
        )
    date = data.get("date") or _today()
    backdate_reason = (data.get("backdate_reason") or "").strip()
    today = _today()
    if date > today:
        raise DRFValidationError(
            {"date": "Payment date cannot be in the future."}
        )
    if date < today - timedelta(days=BACKDATE_WINDOW_DAYS):
        raise DRFValidationError(
            {
                "date": "Payment date cannot be more than 7 days "
                "in the past."
            }
        )
    if date < today and not backdate_reason:
        raise DRFValidationError(
            {
                "backdate_reason": "A reason is required for a "
                "backdated payment."
            }
        )
    invoice_id = data["invoice"].pk

    def _create():
        with transaction.atomic():
            invoice = (
                Invoice.objects.select_for_update()
                .select_related("patient")
                .get(pk=invoice_id)
            )
            if invoice.status not in (
                Invoice.Status.UNPAID,
                Invoice.Status.PARTIALLY_PAID,
            ):
                raise DRFValidationError(
                    {
                        "invoice": f"A {invoice.status} invoice cannot "
                        "accept payments."
                    }
                )
            if amount > invoice.balance:
                raise DRFValidationError(
                    {
                        "amount": "Payment exceeds the outstanding "
                        f"balance of {invoice.balance}."
                    }
                )
            payment = Payment.objects.create(
                invoice=invoice,
                amount=amount,
                method=method,
                reference=reference,
                date=date,
                backdate_reason=backdate_reason if date < today else "",
                receipt_reference=_allocate_number(
                    BillingSequence.Kind.RECEIPT, "RCPT"
                ),
                recorded_by=user,
            )
            invoice.balance = _money(invoice.balance - amount)
            invoice.status = (
                Invoice.Status.PAID
                if invoice.balance == ZERO
                else Invoice.Status.PARTIALLY_PAID
            )
            invoice.save(update_fields=["balance", "status", "updated_at"])
            record_event(
                actor=user,
                action="payment.create",
                target=payment,
                metadata={
                    "invoice_id": str(invoice.pk),
                    "invoice_number": invoice.invoice_number,
                    "receipt_reference": payment.receipt_reference,
                    "patient_mrn": invoice.patient.mrn,
                    "amount": str(amount),
                    "balance": str(invoice.balance),
                    "status": invoice.status,
                },
            )
            return payment

    return _with_number_retry(_create)


def void_invoice(*, user, invoice, reason):
    """Void an Unpaid invoice with a reason (US4, FR-008)."""
    if not (reason or "").strip():
        raise DRFValidationError(
            {"reason": "A reason is required to void an invoice."}
        )
    with transaction.atomic():
        invoice = (
            Invoice.objects.select_for_update()
            .select_related("patient")
            .get(pk=invoice.pk)
        )
        if invoice.status != Invoice.Status.UNPAID or invoice.payments.exists():
            raise DRFValidationError(
                "Only an Unpaid invoice with no payments recorded "
                "can be voided."
            )
        invoice.status = Invoice.Status.VOIDED
        invoice.voided_by = user
        invoice.voided_at = timezone.now()
        invoice.void_reason = reason.strip()
        invoice.save(
            update_fields=[
                "status",
                "voided_by",
                "voided_at",
                "void_reason",
                "updated_at",
            ]
        )
        record_event(
            actor=user,
            action="invoice.void",
            target=invoice,
            metadata={
                "invoice_number": invoice.invoice_number,
                "patient_mrn": invoice.patient.mrn,
                "from": Invoice.Status.UNPAID,
                "to": Invoice.Status.VOIDED,
            },
        )
        return invoice


def refund_invoice(*, user, invoice, data):
    """Refund a Paid invoice in full, Admin only (B-07)."""
    if not user_has_role(user, Role.ADMIN):
        raise PermissionDenied("Only an Admin may refund an invoice.")
    method = data["method"]
    reference = (data.get("reference") or "").strip()
    reason = (data.get("reason") or "").strip()
    if not reference:
        raise DRFValidationError(
            {"reference": "A refund reference is required."}
        )
    if not reason:
        raise DRFValidationError(
            {"reason": "A reason is required to refund an invoice."}
        )
    date = data.get("date") or _today()
    if date > _today():
        raise DRFValidationError(
            {"date": "Refund date cannot be in the future."}
        )
    if Refund.objects.filter(reference=reference).exists():
        raise DRFValidationError(
            {"reference": "A refund with this reference already exists."}
        )
    with transaction.atomic():
        invoice = (
            Invoice.objects.select_for_update()
            .select_related("patient")
            .get(pk=invoice.pk)
        )
        if invoice.status != Invoice.Status.PAID:
            raise DRFValidationError(
                f"Only a Paid invoice can be refunded; this invoice "
                f"is {invoice.status}."
            )
        if invoice.total == ZERO:
            # Zero-total Paid (B-11): nothing was paid, so there is
            # nothing to refund (M8-T05 gap; previously this only
            # failed via the refund amount check constraint).
            raise DRFValidationError(
                "A zero-total invoice has no payment to refund."
            )
        amount = data.get("amount")
        if amount is not None and _money(amount) != invoice.total:
            raise DRFValidationError(
                {
                    "amount": "Partial refunds are not supported; "
                    "the refund must equal the full paid amount "
                    f"of {invoice.total}."
                }
            )
        try:
            with transaction.atomic():
                refund = Refund.objects.create(
                    invoice=invoice,
                    amount=invoice.total,
                    method=method,
                    date=date,
                    reference=reference,
                    reason=reason,
                    processed_by=user,
                )
        except IntegrityError:
            raise DRFValidationError(
                {
                    "reference": "A refund with this reference "
                    "already exists."
                }
            )
        invoice.status = Invoice.Status.REFUNDED
        invoice.save(update_fields=["status", "updated_at"])
        record_event(
            actor=user,
            action="invoice.refund",
            target=invoice,
            metadata={
                "invoice_number": invoice.invoice_number,
                "patient_mrn": invoice.patient.mrn,
                "from": Invoice.Status.PAID,
                "to": Invoice.Status.REFUNDED,
                "amount": str(refund.amount),
            },
        )
        return invoice


def lookup_patient(*, user, mrn):
    """Narrow billing-context lookup (FR-012, B-12): exact MRN,
    minimal fields, generic 404, audited on success."""
    mrn = (mrn or "").strip()
    patient = Patient.objects.filter(mrn=mrn).first() if mrn else None
    if patient is None:
        raise NotFound("No patient found for that MRN.")
    appointments = [
        {
            "id": str(appt.pk),
            "date": timezone.localtime(appt.scheduled_start)
            .date()
            .isoformat(),
            "status": appt.status,
        }
        for appt in patient.appointments.order_by("-scheduled_start", "-id")
    ]
    encounters = [
        {
            "id": str(enc.pk),
            "date": timezone.localtime(enc.encounter_datetime)
            .date()
            .isoformat(),
            "status": enc.status,
        }
        for enc in patient.encounters.order_by("-encounter_datetime", "-id")
    ]
    record_event(
        actor=user,
        action="invoice.lookup",
        target_type="Patient",
        target_id=str(patient.pk),
        metadata={"patient_mrn": patient.mrn},
    )
    return {
        "patient": {
            "id": str(patient.pk),
            "mrn": patient.mrn,
            "full_name": patient.full_name,
        },
        "appointments": appointments,
        "encounters": encounters,
    }


def repoint_invoices_for_merge(*, user, kept, losing):
    """Spec 008 edge case + plan.md merge contract: the losing
    record's invoices (all statuses) re-point to the surviving
    record, one invoice.repointed audit event each. Called from
    patients.services inside the merge transaction; re-pointing
    never refuses (judgement call #8). Appointment/encounter FKs,
    status, totals, payments, and refunds are unchanged."""
    for invoice in Invoice.objects.filter(patient=losing):
        invoice.patient = kept
        invoice.save(update_fields=["patient", "updated_at"])
        record_event(
            actor=user,
            action="invoice.repointed",
            target=invoice,
            metadata={
                "invoice_number": invoice.invoice_number,
                "kept_mrn": kept.mrn,
                "archived_mrn": losing.mrn,
            },
        )
