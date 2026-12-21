"""Online payments API (Spec 010, M9; api-contract §12a).

POST /api/online-payments/ initiate; GET list/detail (lazy expiry);
POST webhook/ HMAC-verified public callback; POST {id}/simulate/
sandbox only; POST {id}/refund/ Admin only. No PUT/PATCH/DELETE.
"""

import uuid

from rest_framework import mixins, status, viewsets
from rest_framework.decorators import action
from rest_framework.exceptions import ValidationError as DRFValidationError
from rest_framework.permissions import AllowAny
from rest_framework.response import Response

from .models import Gateway, OnlinePayment
from .permissions import BillingSessionAuthentication, OnlinePaymentAccess
from .serializers import (
    InitiateSerializer,
    OnlinePaymentSerializer,
    RefundSerializer,
    SimulateSerializer,
)
from .services import expire_stale, initiate, reconcile_signed, refund, simulate

RELATED = ("invoice__patient", "payment", "initiated_by")


class OnlinePaymentViewSet(
    mixins.CreateModelMixin, mixins.RetrieveModelMixin,
    mixins.ListModelMixin, viewsets.GenericViewSet,
):
    authentication_classes = [BillingSessionAuthentication]
    permission_classes = [OnlinePaymentAccess]
    serializer_class = OnlinePaymentSerializer
    queryset = OnlinePayment.objects.select_related(*RELATED).order_by("-created_at", "-id")

    def get_authenticators(self):
        if getattr(self, "action", None) == "webhook":
            return []
        return super().get_authenticators()

    def get_permissions(self):
        if getattr(self, "action", None) == "webhook":
            return [AllowAny()]
        return super().get_permissions()

    def get_queryset(self):
        qs = super().get_queryset()
        if self.action == "list":
            expire_stale(qs)
            params = self.request.query_params
            invoice = params.get("invoice")
            if invoice:
                try:
                    qs = qs.filter(invoice_id=uuid.UUID(invoice))
                except (ValueError, TypeError):
                    raise DRFValidationError({"invoice": "Enter a valid invoice id."})
            if params.get("status") in OnlinePayment.Status.values:
                qs = qs.filter(status=params["status"])
            if params.get("gateway") in Gateway.values:
                qs = qs.filter(gateway=params["gateway"])
        return qs

    def _respond(self, op, status_code=status.HTTP_200_OK):
        fresh = OnlinePayment.objects.select_related(*RELATED).get(pk=op.pk)
        return Response(
            OnlinePaymentSerializer(fresh, context={"request": self.request}).data,
            status=status_code,
        )

    def create(self, request, *args, **kwargs):
        serializer = InitiateSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        op = initiate(user=request.user, data=serializer.validated_data)
        return self._respond(op, status.HTTP_201_CREATED)

    def retrieve(self, request, *args, **kwargs):
        op = self.get_object()
        expire_stale(OnlinePayment.objects.filter(pk=op.pk))
        return self._respond(op)

    @action(detail=False, methods=["post"], url_path="webhook")
    def webhook(self, request):
        status_code, body = reconcile_signed(
            request.body, request.headers.get("X-MediCore-Signature", ""))
        return Response(body, status=status_code)

    @action(detail=True, methods=["post"], url_path="simulate")
    def simulate(self, request, pk=None):
        op = self.get_object()
        serializer = SimulateSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        op = simulate(user=request.user, online_payment=op,
                      outcome=serializer.validated_data["outcome"])
        return self._respond(op)

    @action(detail=True, methods=["post"], url_path="refund")
    def refund(self, request, pk=None):
        op = self.get_object()
        serializer = RefundSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        op = refund(user=request.user, online_payment=op,
                    data=serializer.validated_data)
        return self._respond(op)
