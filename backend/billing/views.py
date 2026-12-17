"""Billing API (Spec 008, M8; api-contract §12).

- GET    /api/invoices/lookup/?mrn= — narrow MRN lookup (B-12).
- POST   /api/invoices/ — create (Billing/Admin, B-09 link
  required, prices snapshotted, discount B-05).
- GET    /api/invoices/?patient=&status=&date_from=&date_to=
  — list, paginated, newest first.
- GET    /api/invoices/{id}/ — detail with lines/payments/refund/
  history.
- POST   /api/invoices/{id}/void/ — void Unpaid with reason.
- POST   /api/invoices/{id}/refund/ — Admin-only full refund.
- POST   /api/payments/ — record payment (overpayment, non-cash
  without reference, future/>7-day backdate rejected).
- GET    /api/payments/?invoice=&method=&date_from=&date_to=
- GET    /api/payments/{id}/ — payment detail.

Billing/Admin only on every endpoint; denied roles get a generic
403 with no record leak, unauthenticated 401. No PUT/PATCH/DELETE
(405): financial records are never edited or hard-deleted
(FR-009/FR-010). No payment-void endpoint (not in Spec 008).
"""

import uuid
from datetime import datetime

from rest_framework import mixins, status, viewsets
from rest_framework.decorators import action
from rest_framework.exceptions import ValidationError as DRFValidationError
from rest_framework.response import Response

from .models import Invoice, Payment, PaymentMethod
from .permissions import BillingAccess, BillingSessionAuthentication
from .serializers import (
    InvoiceCreateSerializer,
    InvoiceSerializer,
    PaymentCreateSerializer,
    PaymentSerializer,
    RefundWriteSerializer,
)
from .services import (
    create_invoice,
    lookup_patient,
    record_payment,
    refund_invoice,
    void_invoice,
)

INVOICE_RELATED = (
    "patient",
    "appointment",
    "encounter",
    "discount_authorised_by",
    "created_by",
    "voided_by",
)


def _parse_uuid_filter(params, param):
    value = params.get(param)
    if not value:
        return None
    try:
        return uuid.UUID(value)
    except (ValueError, AttributeError, TypeError):
        raise DRFValidationError({param: f"Enter a valid {param} id."})


def _parse_date_filter(params, param):
    value = params.get(param)
    if not value:
        return None
    try:
        return datetime.strptime(value, "%Y-%m-%d").date()
    except (ValueError, TypeError):
        raise DRFValidationError(
            {param: "Enter a valid date (YYYY-MM-DD)."}
        )


class InvoiceViewSet(
    mixins.CreateModelMixin,
    mixins.RetrieveModelMixin,
    mixins.ListModelMixin,
    viewsets.GenericViewSet,
):
    """Invoices. No update/destroy mixins — PUT/PATCH/DELETE are
    405 by routing (FR-009/FR-010)."""

    authentication_classes = [BillingSessionAuthentication]
    permission_classes = [BillingAccess]
    serializer_class = InvoiceSerializer
    queryset = (
        Invoice.objects.select_related(*INVOICE_RELATED)
        .prefetch_related("lines__service", "payments", "refund")
        .order_by("-created_at", "-id")
    )

    def get_queryset(self):
        qs = super().get_queryset()
        if self.action != "list":
            return qs
        params = self.request.query_params
        patient_id = _parse_uuid_filter(params, "patient")
        if patient_id is not None:
            qs = qs.filter(patient_id=patient_id)
        wanted = params.get("status")
        if wanted in Invoice.Status.values:
            qs = qs.filter(status=wanted)
        date_from = _parse_date_filter(params, "date_from")
        if date_from is not None:
            qs = qs.filter(created_at__date__gte=date_from)
        date_to = _parse_date_filter(params, "date_to")
        if date_to is not None:
            qs = qs.filter(created_at__date__lte=date_to)
        return qs

    def _fresh(self, invoice):
        return (
            Invoice.objects.select_related(*INVOICE_RELATED)
            .prefetch_related("lines__service", "payments", "refund")
            .get(pk=invoice.pk)
        )

    def _respond(self, invoice, status_code=status.HTTP_200_OK):
        return Response(
            InvoiceSerializer(
                self._fresh(invoice), context={"request": self.request}
            ).data,
            status=status_code,
        )

    def create(self, request, *args, **kwargs):
        serializer = InvoiceCreateSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        invoice = create_invoice(
            user=request.user, data=serializer.validated_data
        )
        return self._respond(invoice, status.HTTP_201_CREATED)

    @action(detail=False, methods=["get"], url_path="lookup")
    def lookup(self, request):
        """GET /api/invoices/lookup/?mrn= (FR-012, B-12)."""
        result = lookup_patient(
            user=request.user, mrn=request.query_params.get("mrn")
        )
        return Response(result)

    @action(detail=True, methods=["post"], url_path="void")
    def void(self, request, pk=None):
        invoice = self.get_object()
        invoice = void_invoice(
            user=request.user,
            invoice=invoice,
            reason=request.data.get("reason"),
        )
        return self._respond(invoice)

    @action(detail=True, methods=["post"], url_path="refund")
    def refund(self, request, pk=None):
        invoice = self.get_object()
        serializer = RefundWriteSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        invoice = refund_invoice(
            user=request.user,
            invoice=invoice,
            data=serializer.validated_data,
        )
        return self._respond(invoice)


class PaymentViewSet(
    mixins.CreateModelMixin,
    mixins.RetrieveModelMixin,
    mixins.ListModelMixin,
    viewsets.GenericViewSet,
):
    """Payments. No update/destroy mixins — PUT/PATCH/DELETE are
    405 by routing; there is no payment-void endpoint."""

    authentication_classes = [BillingSessionAuthentication]
    permission_classes = [BillingAccess]
    serializer_class = PaymentSerializer
    queryset = (
        Payment.objects.select_related("invoice", "recorded_by")
        .order_by("-recorded_at", "-id")
    )

    def get_queryset(self):
        qs = super().get_queryset()
        if self.action != "list":
            return qs
        params = self.request.query_params
        invoice_id = _parse_uuid_filter(params, "invoice")
        if invoice_id is not None:
            qs = qs.filter(invoice_id=invoice_id)
        method = params.get("method")
        if method in PaymentMethod.values:
            qs = qs.filter(method=method)
        date_from = _parse_date_filter(params, "date_from")
        if date_from is not None:
            qs = qs.filter(date__gte=date_from)
        date_to = _parse_date_filter(params, "date_to")
        if date_to is not None:
            qs = qs.filter(date__lte=date_to)
        return qs

    def create(self, request, *args, **kwargs):
        serializer = PaymentCreateSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        payment = record_payment(
            user=request.user, data=serializer.validated_data
        )
        payment = Payment.objects.select_related(
            "invoice", "recorded_by"
        ).get(pk=payment.pk)
        return Response(
            PaymentSerializer(payment, context={"request": request}).data,
            status=status.HTTP_201_CREATED,
        )
