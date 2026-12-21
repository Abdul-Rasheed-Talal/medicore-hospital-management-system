"""Online payment models (Spec 010, M9).

An OnlinePayment is an attempt to collect money for a Spec 008
invoice through a gateway. It is NOT money received: only a verified
gateway callback creates a billing Payment (the money record, OP-06).
No fee (OP-01), no settlement field (OP-02), currency PKR constant
(OP-08, serialised, not stored), no card data anywhere (FR-013).
"""

import uuid
from decimal import Decimal

from django.conf import settings
from django.db import models
from django.db.models import Q

from billing.models import Invoice, Payment


class Gateway(models.TextChoices):
    """Gateways picked at initiation (OP-07); each value maps 1:1 to
    a Spec 008 PaymentMethod of the same name."""

    EASYPAISA = "Easypaisa", "Easypaisa"
    JAZZCASH = "JazzCash", "JazzCash"
    BANK_TRANSFER = "Bank Transfer", "Bank Transfer"
    CARD = "Card", "Card"


class OnlinePayment(models.Model):
    class Status(models.TextChoices):
        INITIATED = "Initiated", "Initiated"
        PAID = "Paid", "Paid"
        FAILED = "Failed", "Failed"
        REFUNDED = "Refunded", "Refunded"
        EXPIRED = "Expired", "Expired"

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    gateway_reference = models.CharField(
        max_length=100, unique=True, db_index=True, editable=False,
        help_text="System/adapter-generated reference; never client-supplied.",
    )
    invoice = models.ForeignKey(
        Invoice, on_delete=models.PROTECT, related_name="online_payments"
    )
    payment = models.OneToOneField(
        Payment, on_delete=models.PROTECT, null=True, blank=True,
        related_name="online_payment",
        help_text="Billing Payment created on verified reconciliation.",
    )
    amount = models.DecimalField(max_digits=12, decimal_places=2)
    gateway = models.CharField(max_length=20, choices=Gateway.choices)
    status = models.CharField(
        max_length=20, choices=Status.choices, default=Status.INITIATED
    )
    gateway_event_id = models.CharField(
        max_length=100, unique=True, null=True, blank=True,
        help_text="Idempotency key of the last processed callback (OP-05).",
    )
    payment_link = models.CharField(max_length=500, blank=True, default="")
    expires_at = models.DateTimeField(help_text="Initiation + 24h (OP-04).")
    failure_reason = models.TextField(blank=True, default="")
    dispute_reported_at = models.DateTimeField(null=True, blank=True)
    initiated_by = models.ForeignKey(
        settings.AUTH_USER_MODEL, on_delete=models.SET_NULL,
        null=True, blank=True, related_name="online_payments_initiated",
    )
    initiated_at = models.DateTimeField(auto_now_add=True)
    paid_at = models.DateTimeField(null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        ordering = ["-created_at", "-id"]
        constraints = [
            models.CheckConstraint(
                condition=Q(amount__gt=Decimal("0")),
                name="online_payment_amount_positive",
            ),
            models.CheckConstraint(
                condition=Q(status__in=(
                    "Initiated", "Paid", "Failed", "Refunded", "Expired")),
                name="online_payment_status_valid",
            ),
            models.CheckConstraint(
                condition=Q(gateway__in=(
                    "Easypaisa", "JazzCash", "Bank Transfer", "Card")),
                name="online_payment_gateway_valid",
            ),
            # OP-04: at most one active (Initiated) link per invoice.
            models.UniqueConstraint(
                fields=["invoice"], condition=Q(status="Initiated"),
                name="one_initiated_online_payment_per_invoice",
            ),
        ]
        indexes = [
            models.Index(fields=["invoice", "created_at"]),
            models.Index(fields=["status", "created_at"]),
        ]

    def __str__(self):
        return f"{self.gateway_reference} — {self.amount} ({self.status})"
