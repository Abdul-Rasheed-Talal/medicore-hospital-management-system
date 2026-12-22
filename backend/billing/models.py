"""Billing models (Spec 008, M8).

Business rules live in services.py, not here:

- An invoice (what is owed) is strictly separate from payments
  (money received) — Master Plan §7.1. Line items snapshot the
  Admin-set catalog price at creation (B-12/FR-002) and are
  immutable afterwards; corrections go through void-and-reissue
  (Unpaid) or Admin refund (Paid), never an edit (FR-009).
- Every invoice links to exactly one patient and at least one of
  appointment/encounter — standalone invoices are refused (B-09).
- Money is Decimal(12, 2) PKR end to end (B-03); no float anywhere
  in the money path. Tax is always 0 in v1 (B-06). Discounts are
  invoice-level with authorisation recorded (B-05).
- Invoice numbers INV-YYYY-NNNNNN (B-01) and receipt references
  RCPT-YYYY-NNNNNN (B-02) are system-generated from the
  BillingSequence counter with yearly reset; the unique constraints
  here are the backstop. Numbers are never reused.
- State machine (FR-008): Unpaid -> Partially paid -> Paid;
  Unpaid -> Voided; Paid -> Refunded. Zero-total invoices start
  Paid (B-11). Transitions are enforced in the service layer and
  the status/method values by database check constraints.
- No hard delete of invoices, line items, payments, or refunds,
  ever (FR-010); there is no billing delete endpoint.
"""

import uuid
from decimal import Decimal

from django.conf import settings
from django.db import models
from django.db.models import Q

from appointments.models import Appointment
from encounters.models import Encounter
from organization.models import Service
from patients.models import Patient

ZERO = Decimal("0.00")


class PaymentMethod(models.TextChoices):
    """Manual counter payment methods (B-04). Online gateways are
    M9/Spec 010 and deliberately absent here."""

    CASH = "Cash", "Cash"
    CARD = "Card", "Card"
    BANK_TRANSFER = "Bank Transfer", "Bank Transfer"
    EASYPAISA = "Easypaisa", "Easypaisa"
    JAZZCASH = "JazzCash", "JazzCash"


class Invoice(models.Model):
    """What a patient owes for one appointment/encounter context."""

    class Status(models.TextChoices):
        UNPAID = "Unpaid", "Unpaid"
        PARTIALLY_PAID = "Partially paid", "Partially paid"
        PAID = "Paid", "Paid"
        VOIDED = "Voided", "Voided"
        REFUNDED = "Refunded", "Refunded"

    class DiscountType(models.TextChoices):
        FIXED = "fixed", "Fixed amount"
        PERCENTAGE = "percentage", "Percentage"

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    invoice_number = models.CharField(
        max_length=20,
        unique=True,
        db_index=True,
        editable=False,
        help_text="System-generated INV-YYYY-NNNNNN (B-01). Staff "
        "never type it.",
    )
    patient = models.ForeignKey(
        Patient,
        on_delete=models.PROTECT,
        related_name="invoices",
        help_text="The patient billed. Billing sees name + MRN only "
        "(FR-012); re-pointed to the surviving record on merge.",
    )
    appointment = models.ForeignKey(
        Appointment,
        on_delete=models.PROTECT,
        null=True,
        blank=True,
        related_name="invoices",
        help_text="Originating appointment. At least one of "
        "appointment/encounter is required (B-09).",
    )
    encounter = models.ForeignKey(
        Encounter,
        on_delete=models.PROTECT,
        null=True,
        blank=True,
        related_name="invoices",
        help_text="Originating encounter. At least one of "
        "appointment/encounter is required (B-09).",
    )
    status = models.CharField(
        max_length=20, choices=Status.choices, default=Status.UNPAID
    )
    subtotal = models.DecimalField(max_digits=12, decimal_places=2)
    discount_type = models.CharField(
        max_length=12,
        choices=DiscountType.choices,
        null=True,
        blank=True,
        help_text="Invoice-level discount kind (B-05); null when no "
        "discount was applied.",
    )
    discount_value = models.DecimalField(
        max_digits=12,
        decimal_places=2,
        null=True,
        blank=True,
        help_text="Discount as entered: PKR amount for fixed, "
        "percent for percentage (B-05).",
    )
    discount_total = models.DecimalField(
        max_digits=12, decimal_places=2, default=ZERO
    )
    discount_reason = models.TextField(
        blank=True,
        default="",
        help_text="Required when a discount is applied (B-05). "
        "Never copied into audit metadata.",
    )
    discount_authorised_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="invoice_discounts_authorised",
        help_text="User who authorised the discount (B-05).",
    )
    tax_total = models.DecimalField(
        max_digits=12,
        decimal_places=2,
        default=ZERO,
        help_text="Always 0 in v1 — no tax (B-06).",
    )
    total = models.DecimalField(max_digits=12, decimal_places=2)
    balance = models.DecimalField(
        max_digits=12,
        decimal_places=2,
        help_text="Total minus payments, maintained in the same "
        "transaction as each payment (FR-006). Never negative.",
    )
    created_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="invoices_created",
        help_text="Billing/Admin user who created the invoice.",
    )
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)
    voided_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="invoices_voided",
        help_text="User who voided the invoice (Unpaid only, FR-008).",
    )
    voided_at = models.DateTimeField(
        null=True, blank=True, help_text="Void timestamp."
    )
    void_reason = models.TextField(
        blank=True,
        default="",
        help_text="Required when voiding. Never copied into audit "
        "metadata.",
    )

    class Meta:
        # Invoice history reads newest first; -id is the
        # deterministic tie-breaker.
        ordering = ["-created_at", "-id"]
        constraints = [
            models.CheckConstraint(
                condition=Q(
                    status__in=(
                        "Unpaid",
                        "Partially paid",
                        "Paid",
                        "Voided",
                        "Refunded",
                    )
                ),
                name="invoice_status_valid",
            ),
            models.CheckConstraint(
                condition=Q(subtotal__gte=0)
                & Q(discount_total__gte=0)
                & Q(tax_total__gte=0)
                & Q(total__gte=0),
                name="invoice_amounts_non_negative",
            ),
            models.CheckConstraint(
                condition=Q(balance__gte=0) & Q(balance__lte=models.F("total")),
                name="invoice_balance_within_total",
            ),
            models.CheckConstraint(
                condition=Q(appointment__isnull=False)
                | Q(encounter__isnull=False),
                name="invoice_requires_appointment_or_encounter",
            ),
        ]
        indexes = [
            models.Index(fields=["patient", "created_at"]),
            models.Index(fields=["status", "created_at"]),
            models.Index(fields=["encounter", "created_at"]),
            models.Index(fields=["appointment", "created_at"]),
        ]

    @property
    def amount_paid(self):
        """Sum of recorded payments (derived, never stored)."""
        total = self.payments.aggregate(s=models.Sum("amount"))["s"]
        return total if total is not None else ZERO

    def __str__(self):
        return f"{self.invoice_number} — {self.patient.mrn} ({self.status})"


class InvoiceLineItem(models.Model):
    """One charge on an invoice, price snapshotted at creation."""

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    invoice = models.ForeignKey(
        Invoice, on_delete=models.PROTECT, related_name="lines"
    )
    service = models.ForeignKey(
        Service,
        on_delete=models.PROTECT,
        related_name="invoice_lines",
        help_text="Approved catalog item (FR-001) — never free text.",
    )
    description = models.CharField(
        max_length=255,
        help_text="Copied from the catalog item name at creation.",
    )
    quantity = models.PositiveIntegerField()
    unit_price = models.DecimalField(
        max_digits=12,
        decimal_places=2,
        help_text="Snapshot of Service.price at invoice creation "
        "(B-12/FR-002); later catalog changes never alter it.",
    )
    line_total = models.DecimalField(max_digits=12, decimal_places=2)

    class Meta:
        ordering = ["id"]
        constraints = [
            models.CheckConstraint(
                condition=Q(quantity__gt=0), name="invoice_line_quantity_positive"
            ),
            models.CheckConstraint(
                condition=Q(unit_price__gte=0) & Q(line_total__gte=0),
                name="invoice_line_amounts_non_negative",
            ),
        ]

    def __str__(self):
        return f"{self.invoice.invoice_number}: {self.description} x{self.quantity}"


class Payment(models.Model):
    """Money received against an invoice — a record separate from
    the invoice by design (FR-005)."""

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    invoice = models.ForeignKey(
        Invoice, on_delete=models.PROTECT, related_name="payments"
    )
    amount = models.DecimalField(max_digits=12, decimal_places=2)
    method = models.CharField(max_length=20, choices=PaymentMethod.choices)
    reference = models.CharField(
        max_length=100,
        blank=True,
        default="",
        help_text="Transaction reference; required for non-cash "
        "methods (B-04). Never copied into audit metadata.",
    )
    date = models.DateField(
        help_text="Payment date (Asia/Karachi): not future, at most "
        "7 days past with a backdate reason (B-10)."
    )
    backdate_reason = models.TextField(
        blank=True,
        default="",
        help_text="Required when date is before today (B-10). Never "
        "copied into audit metadata.",
    )
    receipt_reference = models.CharField(
        max_length=20,
        unique=True,
        db_index=True,
        editable=False,
        help_text="System-generated RCPT-YYYY-NNNNNN (B-02).",
    )
    recorded_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="payments_recorded",
        help_text="Billing/Admin user who recorded the payment; "
        "null = system/gateway (online payment, Spec 010).",
    )
    recorded_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ["-recorded_at", "-id"]
        constraints = [
            models.CheckConstraint(
                condition=Q(amount__gt=0), name="payment_amount_positive"
            ),
            models.CheckConstraint(
                condition=Q(
                    method__in=(
                        "Cash",
                        "Card",
                        "Bank Transfer",
                        "Easypaisa",
                        "JazzCash",
                    )
                ),
                name="payment_method_valid",
            ),
        ]
        indexes = [
            models.Index(fields=["invoice", "recorded_at"]),
            models.Index(fields=["method", "date"]),
        ]

    def __str__(self):
        return f"{self.receipt_reference} — {self.amount} ({self.method})"


class Refund(models.Model):
    """Money returned against a Paid invoice: Admin-only, full
    amount only in v1 (B-07). One refund per invoice — a Paid
    invoice becomes Refunded and cannot be refunded again."""

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    invoice = models.OneToOneField(
        Invoice, on_delete=models.PROTECT, related_name="refund"
    )
    amount = models.DecimalField(
        max_digits=12,
        decimal_places=2,
        help_text="Must equal the full paid amount in v1 (B-07); "
        "partial refunds are refused.",
    )
    method = models.CharField(max_length=20, choices=PaymentMethod.choices)
    date = models.DateField(help_text="Refund date; never in the future.")
    reference = models.CharField(
        max_length=100,
        unique=True,
        help_text="Required, unique refund reference. Never copied "
        "into audit metadata.",
    )
    reason = models.TextField(
        help_text="Required. Never copied into audit metadata."
    )
    processed_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="refunds_processed",
        help_text="Admin who processed the refund (B-07).",
    )
    processed_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ["-processed_at", "-id"]
        constraints = [
            models.CheckConstraint(
                condition=Q(amount__gt=0), name="refund_amount_positive"
            ),
            models.CheckConstraint(
                condition=Q(
                    method__in=(
                        "Cash",
                        "Card",
                        "Bank Transfer",
                        "Easypaisa",
                        "JazzCash",
                    )
                ),
                name="refund_method_valid",
            ),
        ]

    def __str__(self):
        return f"Refund {self.invoice.invoice_number} — {self.amount}"


class BillingSequence(models.Model):
    """Yearly counter for invoice numbers / receipt references
    (B-01/B-02). Allocated inside the creation/payment transaction
    with select_for_update; the unique constraints on
    invoice_number/receipt_reference are the backstop and the
    SQLite retry signal (plan.md)."""

    class Kind(models.TextChoices):
        INVOICE = "invoice", "Invoice"
        RECEIPT = "receipt", "Receipt"

    kind = models.CharField(max_length=10, choices=Kind.choices)
    year = models.PositiveIntegerField(
        help_text="Asia/Karachi calendar year; sequence resets yearly."
    )
    last_value = models.PositiveIntegerField(default=0)

    class Meta:
        constraints = [
            models.UniqueConstraint(
                fields=["kind", "year"], name="billing_sequence_kind_year_unique"
            ),
            models.CheckConstraint(
                condition=Q(kind__in=("invoice", "receipt")),
                name="billing_sequence_kind_valid",
            ),
        ]

    def __str__(self):
        return f"{self.kind} {self.year}: {self.last_value}"
