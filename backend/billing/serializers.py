"""Serializers for billing (Spec 008, M8).

Backend validation is authoritative. The write serializers never
call ``save()`` themselves — creating invoices, recording payments,
voiding, and refunding go through ``services`` (business rules +
audit).

Privacy (FR-012): every representation carries patient identity as
id + MRN + name only — no national_id in any form — and
appointment/encounter context as id + date + status only, never
clinical content. Money is serialised as decimal strings, never
floats; currency is the constant "PKR" (B-03), not a stored field.
Client-supplied prices/totals/numbers/status/balance are not write
fields and are ignored (server-computed, FR-002/FR-003).
"""

from decimal import Decimal

from rest_framework import serializers

from appointments.models import Appointment
from encounters.models import Encounter
from organization.models import Service
from patients.models import Patient

from .models import Invoice, InvoiceLineItem, Payment, PaymentMethod, Refund

MONEY = {"max_digits": 12, "decimal_places": 2}


class _PatientRefSerializer(serializers.ModelSerializer):
    """Patient as shown with billing records: id + MRN + name only."""

    class Meta:
        model = Patient
        fields = ("id", "mrn", "full_name")
        read_only_fields = fields


class _AppointmentRefSerializer(serializers.ModelSerializer):
    date = serializers.SerializerMethodField()

    class Meta:
        model = Appointment
        fields = ("id", "date", "status")
        read_only_fields = fields

    def get_date(self, obj):
        from django.utils import timezone

        return timezone.localtime(obj.scheduled_start).date().isoformat()


class _EncounterRefSerializer(serializers.ModelSerializer):
    date = serializers.SerializerMethodField()

    class Meta:
        model = Encounter
        fields = ("id", "date", "status")
        read_only_fields = fields

    def get_date(self, obj):
        from django.utils import timezone

        return timezone.localtime(obj.encounter_datetime).date().isoformat()


class InvoiceLineSerializer(serializers.ModelSerializer):
    service = serializers.UUIDField(source="service_id", read_only=True)
    service_code = serializers.CharField(source="service.code", read_only=True)

    class Meta:
        model = InvoiceLineItem
        fields = (
            "id",
            "service",
            "service_code",
            "description",
            "quantity",
            "unit_price",
            "line_total",
        )
        read_only_fields = fields


class PaymentSerializer(serializers.ModelSerializer):
    invoice = serializers.UUIDField(source="invoice_id", read_only=True)
    invoice_number = serializers.CharField(
        source="invoice.invoice_number", read_only=True
    )
    currency = serializers.SerializerMethodField()
    recorded_by = serializers.SerializerMethodField()

    class Meta:
        model = Payment
        fields = (
            "id",
            "invoice",
            "invoice_number",
            "amount",
            "currency",
            "method",
            "reference",
            "date",
            "backdate_reason",
            "receipt_reference",
            "recorded_by",
            "recorded_at",
        )
        read_only_fields = fields

    def get_currency(self, obj):
        return "PKR"

    def get_recorded_by(self, obj):
        return obj.recorded_by.username if obj.recorded_by_id else None


class RefundSerializer(serializers.ModelSerializer):
    currency = serializers.SerializerMethodField()
    processed_by = serializers.SerializerMethodField()

    class Meta:
        model = Refund
        fields = (
            "id",
            "amount",
            "currency",
            "method",
            "date",
            "reference",
            "reason",
            "processed_by",
            "processed_at",
        )
        read_only_fields = fields

    def get_currency(self, obj):
        return "PKR"

    def get_processed_by(self, obj):
        return obj.processed_by.username if obj.processed_by_id else None


class InvoiceSerializer(serializers.ModelSerializer):
    """Full invoice representation (api-contract §12), same for list
    and detail: patient (id/MRN/name), appointment/encounter
    context, lines, payments, refund, money as decimal strings,
    and the state-change history derived from audit events
    (actor + timestamp + action only, US3)."""

    patient = _PatientRefSerializer(read_only=True)
    appointment = _AppointmentRefSerializer(read_only=True)
    encounter = _EncounterRefSerializer(read_only=True)
    lines = InvoiceLineSerializer(many=True, read_only=True)
    payments = PaymentSerializer(many=True, read_only=True)
    refund = serializers.SerializerMethodField()
    currency = serializers.SerializerMethodField()
    amount_paid = serializers.DecimalField(read_only=True, **MONEY)
    discount_authorised_by = serializers.SerializerMethodField()
    created_by = serializers.SerializerMethodField()
    voided_by = serializers.SerializerMethodField()
    history = serializers.SerializerMethodField()

    class Meta:
        model = Invoice
        fields = (
            "id",
            "invoice_number",
            "patient",
            "appointment",
            "encounter",
            "status",
            "currency",
            "subtotal",
            "discount_type",
            "discount_value",
            "discount_total",
            "discount_reason",
            "discount_authorised_by",
            "tax_total",
            "total",
            "amount_paid",
            "balance",
            "lines",
            "payments",
            "refund",
            "created_by",
            "created_at",
            "updated_at",
            "voided_by",
            "voided_at",
            "void_reason",
            "history",
        )
        read_only_fields = fields

    def get_currency(self, obj):
        return "PKR"

    def get_refund(self, obj):
        refund = getattr(obj, "refund", None)
        if refund is None:
            return None
        return RefundSerializer(refund).data

    def get_discount_authorised_by(self, obj):
        user = obj.discount_authorised_by
        return user.username if user else None

    def get_created_by(self, obj):
        return obj.created_by.username if obj.created_by_id else None

    def get_voided_by(self, obj):
        return obj.voided_by.username if obj.voided_by_id else None

    def get_history(self, obj):
        from audit.models import AuditEvent
        from django.db.models import Q

        events = (
            AuditEvent.objects.filter(
                Q(target_type="Invoice", target_id=str(obj.pk))
                | Q(
                    action="payment.create",
                    metadata__invoice_id=str(obj.pk),
                )
            )
            .select_related("actor")
            .order_by("timestamp", "id")
        )
        return [
            {
                "action": event.action,
                "actor": event.actor.username if event.actor_id else None,
                "timestamp": event.timestamp.isoformat(),
            }
            for event in events
        ]


class _InvoiceLineWriteSerializer(serializers.Serializer):
    service = serializers.PrimaryKeyRelatedField(
        queryset=Service.objects.all()
    )
    quantity = serializers.IntegerField(min_value=1)


class _DiscountWriteSerializer(serializers.Serializer):
    type = serializers.ChoiceField(choices=Invoice.DiscountType.values)
    value = serializers.DecimalField(**MONEY)
    reason = serializers.CharField(required=False, allow_blank=True, default="")


class InvoiceCreateSerializer(serializers.Serializer):
    """Write serializer for POST /api/invoices/. Only patient,
    appointment/encounter links, line service+quantity, and the
    optional discount are accepted; prices/totals/number/status/
    balance are server-computed and ignored if supplied."""

    patient = serializers.PrimaryKeyRelatedField(
        queryset=Patient.objects.all()
    )
    appointment = serializers.PrimaryKeyRelatedField(
        queryset=Appointment.objects.all(), required=False, allow_null=True
    )
    encounter = serializers.PrimaryKeyRelatedField(
        queryset=Encounter.objects.all(), required=False, allow_null=True
    )
    lines = _InvoiceLineWriteSerializer(many=True)
    discount = _DiscountWriteSerializer(required=False, allow_null=True)

    def validate_lines(self, value):
        if not value:
            raise serializers.ValidationError(
                "At least one line item is required."
            )
        return value


class PaymentCreateSerializer(serializers.Serializer):
    """Write serializer for POST /api/payments/. Receipt reference
    is system-generated (B-02) and ignored if supplied."""

    invoice = serializers.PrimaryKeyRelatedField(
        queryset=Invoice.objects.all()
    )
    amount = serializers.DecimalField(**MONEY)
    method = serializers.ChoiceField(choices=PaymentMethod.values)
    reference = serializers.CharField(
        required=False, allow_blank=True, default=""
    )
    date = serializers.DateField(required=False)
    backdate_reason = serializers.CharField(
        required=False, allow_blank=True, default=""
    )


class RefundWriteSerializer(serializers.Serializer):
    """Write serializer for POST /api/invoices/{id}/refund/.
    ``amount`` is optional: omitted means the full paid amount;
    supplied and different from the full amount is refused (B-07)."""

    amount = serializers.DecimalField(required=False, **MONEY)
    method = serializers.ChoiceField(choices=PaymentMethod.values)
    date = serializers.DateField(required=False)
    reference = serializers.CharField()
    reason = serializers.CharField()


# Re-exported for services/tests that validate money shape.
CENT = Decimal("0.01")
