"""Laboratory API (Spec 007, M6).

- POST   /api/lab-requests/ — create (Doctor). 201 Requested, or
  400 with a field/business error (no test name, no encounter,
  draft encounter, inactive patient, patient/encounter mismatch).
- GET    /api/lab-requests/?patient=&encounter=&status=&requester=
  — list in the caller's authorised scope, paginated, default
  ordering oldest first (FIFO queue). Lab staff see the whole queue
  with MRN + name only; Doctors see only their own requests.
- GET    /api/lab-requests/{id}/ — detail (same scoping rules),
  with results nested.
- POST   /api/lab-requests/{id}/advance/ — move exactly one step
  forward in the state machine (Lab staff only). Specimen details
  required at Collected. Completed is reached only by entering a
  result; Cancelled only via cancel/.
- POST   /api/lab-requests/{id}/cancel/ — cancel before completion
  (requesting Doctor or Lab staff; reason required). Refused once
  Completed.
- POST   /api/lab-requests/{id}/results/ — enter a result (Lab staff
  only; from In-progress, or a further panel result on a Completed
  request). Value, unit, and reference range required. Entering a
  result completes the request (L-10, no approval step).
- GET    /api/lab-results/{id}/ — result detail with author,
  timestamps, approval status ("Not required" in v1), and correction
  history.
- GET    /api/lab-results/{id}/corrections/ — correction history,
  chronological, paginated.
- POST   /api/lab-results/{id}/corrections/ — record a correction to
  a completed result (any Lab staff; reason required).

There is no approve endpoint in v1 (L-10) and no DELETE endpoint
for requests or results: lab records are never hard-deleted
(FR-022). Every mutation is audited with actor / action / target /
outcome, and audit metadata never contains clinical content.
"""

from rest_framework import mixins, status, viewsets
from rest_framework.decorators import action
from rest_framework.filters import OrderingFilter
from rest_framework.response import Response

from accounts.models import Role
from accounts.permissions import user_has_role

from .models import LabRequest, LabResult
from .permissions import LabRequestAccess, LabResultAccess
from .serializers import (
    LabRequestCreateSerializer,
    LabRequestSerializer,
    LabResultCorrectionSerializer,
    LabResultCreateSerializer,
    LabResultSerializer,
)
from .services import (
    advance_request,
    cancel_request,
    create_request,
    enter_result,
    record_result_correction,
)


class LabRequestViewSet(
    mixins.CreateModelMixin,
    mixins.RetrieveModelMixin,
    mixins.ListModelMixin,
    viewsets.GenericViewSet,
):
    """Lab requests. No update/destroy mixins — requests are never
    edited in place or deleted; status changes only via advance/
    cancel/, results only via results/."""

    permission_classes = [LabRequestAccess]
    serializer_class = LabRequestSerializer
    queryset = LabRequest.objects.select_related(
        "patient",
        "encounter",
        "requester",
        "collected_by",
        "created_by",
        "cancelled_by",
    ).prefetch_related("results", "results__corrections")
    filter_backends = [OrderingFilter]
    ordering_fields = ["created_at", "status"]
    ordering = ["created_at"]

    def get_queryset(self):
        qs = super().get_queryset()
        if self.action != "list":
            return qs
        user = self.request.user
        # Role scoping for the list (permissions table): Doctors see
        # only their own requests. Lab staff see the whole queue.
        # Detail requests are not scoped here — the object permission
        # returns 403 instead of a 404.
        if user_has_role(user, Role.DOCTOR):
            qs = qs.filter(requester=user)
        return self._apply_filters(qs)

    def _apply_filters(self, qs):
        """?patient= (UUID), ?encounter= (UUID), ?status= (one of the
        six), ?requester= (user id)."""
        params = self.request.query_params
        patient = params.get("patient")
        if patient:
            qs = qs.filter(patient_id=patient)
        encounter = params.get("encounter")
        if encounter:
            qs = qs.filter(encounter_id=encounter)
        wanted = params.get("status")
        if wanted in LabRequest.Status.values:
            qs = qs.filter(status=wanted)
        requester = params.get("requester")
        if requester:
            qs = qs.filter(requester_id=requester)
        return qs

    def _fresh(self, request_obj):
        """Re-fetch the request after a mutation so the response
        carries the new status (and any new result) instead of the
        pre-mutation prefetch cache (encounters M5-T03 lesson)."""
        return self.get_queryset().get(pk=request_obj.pk)

    # -- Create ---------------------------------------------------------------

    def create(self, request, *args, **kwargs):
        serializer = LabRequestCreateSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        lab_request = create_request(
            user=request.user, data=serializer.validated_data
        )
        return Response(
            LabRequestSerializer(lab_request, context={"request": request}).data,
            status=status.HTTP_201_CREATED,
        )

    # -- Advance --------------------------------------------------------------

    @action(detail=True, methods=["post"], url_path="advance")
    def advance(self, request, pk=None):
        """Advance exactly one step forward (US2, L-04): Lab staff
        only. Specimen details required at Collected."""
        lab_request = self.get_object()
        lab_request = advance_request(
            user=request.user,
            request=lab_request,
            target_status=request.data.get("status"),
            specimen_type=request.data.get("specimen_type"),
            collected_at=request.data.get("collected_at"),
        )
        return Response(
            LabRequestSerializer(
                self._fresh(lab_request), context={"request": request}
            ).data
        )

    # -- Cancel ---------------------------------------------------------------

    @action(detail=True, methods=["post"], url_path="cancel")
    def cancel(self, request, pk=None):
        """Cancel before completion (US2-6, L-05): requesting Doctor
        (own requests) or Lab staff; reason required."""
        lab_request = self.get_object()
        lab_request = cancel_request(
            user=request.user,
            request=lab_request,
            reason=request.data.get("reason"),
        )
        return Response(
            LabRequestSerializer(
                self._fresh(lab_request), context={"request": request}
            ).data
        )

    # -- Results --------------------------------------------------------------

    @action(detail=True, methods=["post"], url_path="results")
    def results(self, request, pk=None):
        """Enter a result (US2-3, L-10): Lab staff only, from
        In-progress (or a further panel result on a Completed
        request). Entering a result completes the request."""
        lab_request = self.get_object()
        serializer = LabResultCreateSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        result = enter_result(
            user=request.user,
            request=lab_request,
            data=serializer.validated_data,
        )
        return Response(
            LabResultSerializer(result).data,
            status=status.HTTP_201_CREATED,
        )


class LabResultViewSet(
    mixins.RetrieveModelMixin,
    viewsets.GenericViewSet,
):
    """Lab results: detail + corrections only. No list (results are
    reached through their request), no update/destroy — a result
    changes only through a recorded correction (FR-015c)."""

    permission_classes = [LabResultAccess]
    serializer_class = LabResultSerializer
    queryset = LabResult.objects.select_related(
        "request",
        "request__patient",
        "request__requester",
        "author",
        "approved_by",
    ).prefetch_related("corrections")

    # -- Corrections ----------------------------------------------------------

    @action(detail=True, methods=["get", "post"], url_path="corrections")
    def corrections(self, request, pk=None):
        """GET: correction history in chronological order, paginated.
        POST: record a correction to a completed result (any Lab
        staff; reason required)."""
        result = self.get_object()
        if request.method == "POST":
            correction = record_result_correction(
                user=request.user,
                result=result,
                field=request.data.get("field"),
                new_value=request.data.get("new_value"),
                reason=request.data.get("reason"),
            )
            return Response(
                LabResultCorrectionSerializer(correction).data,
                status=status.HTTP_201_CREATED,
            )
        qs = result.corrections.all()
        page = self.paginate_queryset(qs)
        if page is not None:
            return self.get_paginated_response(
                LabResultCorrectionSerializer(page, many=True).data
            )
        return Response(LabResultCorrectionSerializer(qs, many=True).data)
