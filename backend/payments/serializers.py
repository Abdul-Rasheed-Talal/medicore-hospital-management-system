"""Serializers for online payments (Spec 010).

Money as decimal strings, currency PKR constant (OP-08), patient
name/MRN only, no fee/settlement/card fields anywhere (OP-01/02).
"""

from rest_framework import serializers

from audit.models import AuditEvent
from billing.models import Invoice

from .gateway import is_fake_mode
from .models import Gateway, OnlinePayment

MONEY = {"max_digits": 12, "decimal_places": 2}


class OnlinePaymentSerializer(serializers.ModelSerializer):
    invoice = serializers.UUIDField(source="invoice_id", read_only=True)
    invoice_number = serializers.CharField(source="invoice.invoice_number", read_only=True)
    invoice_status = serializers.CharField(source="invoice.status", read_only=True)
    patient = serializers.SerializerMethodField()
    currency = serializers.SerializerMethodField()
    sandbox = serializers.SerializerMethodField()
    initiated_by = serializers.SerializerMethodField()
    payment = serializers.SerializerMethodField()
    history = serializers.SerializerMethodField()

    class Meta:
        model = OnlinePayment
        fields = (
            "id", "invoice", "invoice_number", "invoice_status", "patient",
            "amount", "currency", "gateway", "status", "gateway_reference",
            "payment_link", "expires_at", "failure_reason",
            "dispute_reported_at", "sandbox", "initiated_by",
            "initiated_at", "paid_at", "payment", "history",
            "created_at", "updated_at",
        )
        read_only_fields = fields

    def get_patient(self, obj):
        patient = obj.invoice.patient
        return {"id": str(patient.pk), "mrn": patient.mrn,
                "full_name": patient.full_name}

    def get_currency(self, obj):
        return "PKR"

    def get_sandbox(self, obj):
        return is_fake_mode()

    def get_initiated_by(self, obj):
        return obj.initiated_by.username if obj.initiated_by_id else None

    def get_payment(self, obj):
        if not obj.payment_id:
            return None
        payment = obj.payment
        return {
            "id": str(payment.pk), "amount": str(payment.amount),
            "method": payment.method, "reference": payment.reference,
            "date": payment.date.isoformat(),
            "receipt_reference": payment.receipt_reference,
            "recorded_by": None,
        }

    def get_history(self, obj):
        events = AuditEvent.objects.filter(
            target_type="OnlinePayment", target_id=str(obj.pk)
        ).order_by("timestamp", "id")
        return [
            {"action": e.action,
             "actor": e.actor.username if e.actor_id else None,
             "created_at": e.timestamp.isoformat()}
            for e in events
        ]


class InitiateSerializer(serializers.Serializer):
    invoice = serializers.PrimaryKeyRelatedField(queryset=Invoice.objects.all())
    amount = serializers.DecimalField(**MONEY)
    gateway = serializers.ChoiceField(choices=Gateway.choices)


class RefundSerializer(serializers.Serializer):
    reason = serializers.CharField()
    reference = serializers.CharField(required=False, allow_blank=True, default="")


class SimulateSerializer(serializers.Serializer):
    outcome = serializers.ChoiceField(choices=["succeeded", "failed", "dispute"])
