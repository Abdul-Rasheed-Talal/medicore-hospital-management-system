"""Prescriptions API (Spec 006, M7).

- POST   /api/prescriptions/ — create a Draft (Doctor, own
  finalised encounter only, P-02/P-13). 201 Draft, or 400 with a
  field/business error, or 403 for another Doctor's encounter
  with no identity/detail leak.
- GET    /api/prescriptions/?encounter=&patient=&status=&ordering=
  — the signed-in Doctor's own prescriptions only (P-12),
  paginated, default ordering newest first. Filters never widen
  the own-only scope.
- GET    /api/prescriptions/{id}/ — detail (prescriber only).
- PATCH  /api/prescriptions/{id}/ — edit the prescriber's own
  Draft (medication fields/instructions only). Finalized/Cancelled
  edits are refused (P-03).
- POST   /api/prescriptions/{id}/finalize/ — finalise the
  prescriber's own Draft.
- POST   /api/prescriptions/{id}/cancel/ — cancel the prescriber's
  own Draft or Finalized prescription (reason required, P-07).
  Cancelled is terminal.

Doctor-only on every endpoint: Admin, Receptionist, Nurse, Lab
Technician, Pharmacist (P-09), and Billing have no prescription
access in v1. There is no PUT and no DELETE: prescriptions are
never hard-deleted (FR-022). No endpoint suggests, recommends,
defaults, or calculates any medication, dose, or duration, and
none performs safety checking, dispensing, or printing (P-08,
P-09, P-10). Every mutation is audited with actor / action /
target / outcome, and audit metadata never contains medication
text.
"""

import uuid

from rest_framework import mixins, status, viewsets
from rest_framework.decorators import action
from rest_framework.exceptions import ValidationError as DRFValidationError
from rest_framework.filters import OrderingFilter
from rest_framework.response import Response

from .models import Prescription
from .permissions import PrescriptionAccess
from .serializers import (
    PrescriptionCreateSerializer,
    PrescriptionSerializer,
    PrescriptionUpdateSerializer,
)
from .services import (
    cancel_prescription,
    create_prescription,
    finalize_prescription,
    update_draft,
)


class PrescriptionViewSet(
    mixins.CreateModelMixin,
    mixins.RetrieveModelMixin,
    mixins.ListModelMixin,
    mixins.UpdateModelMixin,
    viewsets.GenericViewSet,
):
    """Prescriptions. UpdateModelMixin provides PATCH (Draft edit);
    PUT is refused in ``update`` below and there is no destroy
    mixin — prescriptions are never replaced wholesale or deleted."""

    permission_classes = [PrescriptionAccess]
    serializer_class = PrescriptionSerializer
    queryset = Prescription.objects.select_related(
        "patient",
        "encounter",
        "prescriber",
        "created_by",
        "finalised_by",
        "cancelled_by",
    )
    filter_backends = [OrderingFilter]
    ordering_fields = ["created_at", "status"]
    ordering = ["-created_at", "-id"]

    def get_queryset(self):
        qs = super().get_queryset()
        if self.action != "list":
            return qs
        # Own-only list scope (P-12), applied before filters so
        # patient/encounter filters can never widen access. Detail
        # requests are not scoped here — the object permission
        # returns 403 instead of a 404.
        qs = qs.filter(prescriber=self.request.user)
        return self._apply_filters(qs)

    def _apply_filters(self, qs):
        """?encounter= (UUID), ?patient= (UUID), ?status= (one of
        Draft/Finalized/Cancelled)."""
        params = self.request.query_params
        for param, field in (("encounter", "encounter_id"), ("patient", "patient_id")):
            value = params.get(param)
            if not value:
                continue
            try:
                parsed = uuid.UUID(value)
            except (ValueError, AttributeError, TypeError):
                raise DRFValidationError(
                    {param: f"Enter a valid {param} id."}
                )
            qs = qs.filter(**{field: parsed})
        wanted = params.get("status")
        if wanted in Prescription.Status.values:
            qs = qs.filter(status=wanted)
        return qs

    def _fresh(self, prescription):
        """Re-fetch after a mutation so the response carries the new
        state instead of any stale related-object cache (encounters
        M5-T03 lesson)."""
        return Prescription.objects.select_related(
            "patient",
            "encounter",
            "prescriber",
            "created_by",
            "finalised_by",
            "cancelled_by",
        ).get(pk=prescription.pk)

    def _respond(self, prescription, status_code=status.HTTP_200_OK):
        return Response(
            PrescriptionSerializer(
                self._fresh(prescription), context={"request": self.request}
            ).data,
            status=status_code,
        )

    # -- Create ---------------------------------------------------------------

    def create(self, request, *args, **kwargs):
        serializer = PrescriptionCreateSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        prescription = create_prescription(
            user=request.user, data=serializer.validated_data
        )
        return self._respond(prescription, status.HTTP_201_CREATED)

    # -- Edit draft (PATCH only) ----------------------------------------------

    def update(self, request, *args, **kwargs):
        """PUT is not supported (405) — a prescription is never
        replaced wholesale. PATCH edits the prescriber's Draft."""
        if not kwargs.get("partial", False):
            return Response(
                {"detail": "Method \"PUT\" not allowed."},
                status=status.HTTP_405_METHOD_NOT_ALLOWED,
            )
        prescription = self.get_object()
        serializer = PrescriptionUpdateSerializer(data=request.data, partial=True)
        serializer.is_valid(raise_exception=True)
        prescription = update_draft(
            user=request.user,
            prescription=prescription,
            data=serializer.validated_data,
        )
        return self._respond(prescription)

    # -- Finalise / cancel ------------------------------------------------------

    @action(detail=True, methods=["post"], url_path="finalize")
    def finalize(self, request, pk=None):
        """Finalise the prescriber's own Draft (US2-1)."""
        prescription = self.get_object()
        prescription = finalize_prescription(
            user=request.user, prescription=prescription
        )
        return self._respond(prescription)

    @action(detail=True, methods=["post"], url_path="cancel")
    def cancel(self, request, pk=None):
        """Cancel the prescriber's own Draft or Finalized
        prescription (US2-4, P-07; reason required)."""
        prescription = self.get_object()
        prescription = cancel_prescription(
            user=request.user,
            prescription=prescription,
            reason=request.data.get("reason"),
        )
        return self._respond(prescription)
