"""Patient registration API (Spec 001, M3).

- POST   /api/patients/ — register (Receptionist/Admin). 201 with the
  patient, 409 with the duplicate-candidate payload when an exact
  name+DOB or national_id match blocks, 201 with a ``warnings`` array
  when only the phone matches (non-blocking).
- GET    /api/patients/?search=&status=&page= — search by MRN (exact),
  name (min 3 chars) or phone. No CNIC search, by design (D-06).
  List views carry no national_id in any form.
- GET    /api/patients/{id}/ — patient summary (FR-010). In v1 the
  visit history is an empty list (later features fill it).
- PATCH  /api/patients/{id}/ — correct demographics (FR-008). Status
  changes go through the status action, not PATCH.
- POST   /api/patients/{id}/duplicate-review/ — resolve a duplicate
  warning with a decision + mandatory reason (FR-007).
- GET    /api/patients/{id}/corrections/ — correction history.
- GET    /api/patients/{id}/duplicates/ — duplicate-review history.
- POST   /api/patients/{id}/merge/ — Admin only; loser becomes Merged.
- POST   /api/patients/{id}/status/ — Inactive/Archived with a reason.

There is no DELETE endpoint: patients are never hard-deleted (FR-009).
Every mutation is audited with actor / action / target / outcome, and
audit metadata never contains a full national_id (D-07).
"""

import re

from django.db.models import Q
from django.shortcuts import get_object_or_404
from rest_framework import mixins, status, viewsets
from rest_framework.decorators import action
from rest_framework.exceptions import (
    MethodNotAllowed,
    ValidationError as DRFValidationError,
)
from rest_framework.filters import OrderingFilter
from rest_framework.response import Response

from .models import DuplicateCandidate, Patient, PatientCorrection
from .permissions import PatientAccess
from .serializers import (
    DuplicateCandidateSerializer,
    PatientCorrectionSerializer,
    PatientCreateSerializer,
    PatientDetailSerializer,
    PatientListSerializer,
)
from .services import (
    DuplicateFound,
    _phone_variants,
    change_patient_status,
    correct_patient,
    merge_patients,
    register_patient,
    resolve_duplicate_review,
)


class PatientViewSet(
    mixins.CreateModelMixin,
    mixins.RetrieveModelMixin,
    mixins.UpdateModelMixin,
    mixins.ListModelMixin,
    viewsets.GenericViewSet,
):
    """Patient records. No destroy mixin — patients are never deleted."""

    permission_classes = [PatientAccess]
    queryset = Patient.objects.select_related("created_by").all()
    filter_backends = [OrderingFilter]
    # Api-contract §7.2: default sort full_name then mrn.
    ordering_fields = ["full_name", "created_at", "mrn"]
    ordering = ["full_name", "mrn"]

    def get_serializer_class(self):
        if self.action == "list":
            return PatientListSerializer
        if self.action in ("create", "partial_update", "update"):
            return PatientCreateSerializer
        return PatientDetailSerializer

    def get_queryset(self):
        qs = super().get_queryset()
        if self.action != "list":
            return qs
        qs = self._apply_search(qs)
        wanted = self.request.query_params.get("status")
        if wanted in Patient.Status.values:
            qs = qs.filter(status=wanted)
        return qs

    def _apply_search(self, qs):
        """?search= matches MRN (exact), full name (minimum 3 chars),
        or phone. A shorter term matches nothing — it is not an error,
        and it never returns the whole register (D-06)."""
        term = (self.request.query_params.get("search") or "").strip()
        if not term:
            return qs
        filters = Q(mrn__iexact=term)
        if len(term) >= 3:
            filters |= Q(full_name__icontains=term)
        digits = re.sub(r"\D", "", term)
        if digits:
            filters |= Q(phone__in=_phone_variants(term))
        return qs.filter(filters)

    # -- Registration ---------------------------------------------------------

    def create(self, request, *args, **kwargs):
        serializer = PatientCreateSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        review_ids = request.data.get("duplicate_review_ids") or []
        if isinstance(review_ids, str):
            review_ids = [review_ids]
        try:
            patient, warnings = register_patient(
                user=request.user,
                data=serializer.validated_data,
                duplicate_review_ids=review_ids,
            )
        except DuplicateFound as exc:
            return Response(
                self._duplicate_payload(exc), status=status.HTTP_409_CONFLICT
            )
        data = PatientDetailSerializer(
            patient, context={"request": request}
        ).data
        if warnings:
            data["warnings"] = [
                self._candidate_payload(candidate, blocking=False)
                for candidate in warnings
            ]
        return Response(data, status=status.HTTP_201_CREATED)

    def _candidate_payload(self, candidate, blocking=True):
        patient = candidate.candidate_patient
        return {
            "patient_id": str(patient.pk),
            "mrn": patient.mrn,
            "full_name": patient.full_name,
            "date_of_birth": str(patient.date_of_birth),
            "matched_on": candidate.matched_on,
            "blocking": blocking,
        }

    def _duplicate_payload(self, exc):
        """409 payload (api-contract §7.1): candidates, the first
        blocking review id, and the full list of review ids."""
        blocking = exc.candidates
        return {
            "detail": "A possible duplicate patient record exists.",
            "code": "duplicate_candidate",
            "candidates": [
                self._candidate_payload(candidate) for candidate in blocking
            ],
            "duplicate_review_id": str(blocking[0].pk),
            "duplicate_review_ids": [str(c.pk) for c in blocking],
            "blocking": True,
        }

    # -- Correction ------------------------------------------------------------

    def update(self, request, *args, **kwargs):
        # Full PUT is not part of the contract; corrections are PATCH.
        raise MethodNotAllowed(
            "PUT is not supported for patient records; use PATCH."
        )

    def partial_update(self, request, *args, **kwargs):
        patient = self.get_object()
        serializer = PatientCreateSerializer(
            patient, data=request.data, partial=True
        )
        serializer.is_valid(raise_exception=True)
        patient, _corrections = correct_patient(
            user=request.user,
            patient=patient,
            changes=serializer.validated_data,
        )
        return Response(
            PatientDetailSerializer(patient, context={"request": request}).data
        )

    # -- Duplicate review ------------------------------------------------------

    @action(detail=True, methods=["post"], url_path="duplicate-review")
    def duplicate_review(self, request, pk=None):
        """Resolve a duplicate warning (US3). ``{id}`` is the existing
        (candidate) patient; the body carries ``duplicate_review_id``,
        ``decision`` and a mandatory ``reason``."""
        patient = self.get_object()
        review_id = request.data.get("duplicate_review_id")
        if not review_id:
            raise DRFValidationError(
                {"duplicate_review_id": "This field is required."}
            )
        review = get_object_or_404(
            DuplicateCandidate, pk=review_id, candidate_patient=patient
        )
        review = resolve_duplicate_review(
            user=request.user,
            review=review,
            decision=request.data.get("decision"),
            reason=request.data.get("reason"),
        )
        return Response(
            {
                "decision": review.decision,
                "patient_id": (
                    str(patient.pk)
                    if review.decision
                    == DuplicateCandidate.Decision.SAME_PERSON
                    else None
                ),
            }
        )

    @action(detail=True, methods=["get"], url_path="duplicates")
    def duplicates(self, request, pk=None):
        """Duplicate-review history for this patient (US3-4)."""
        patient = self.get_object()
        rows = patient.duplicate_candidates.all()
        page = self.paginate_queryset(rows)
        serializer = DuplicateCandidateSerializer(page or rows, many=True)
        if page is not None:
            return self.get_paginated_response(serializer.data)
        return Response(serializer.data)

    # -- Corrections -----------------------------------------------------------

    @action(detail=True, methods=["get"], url_path="corrections")
    def corrections(self, request, pk=None):
        """Correction history, oldest first (US4-2)."""
        patient = self.get_object()
        rows = patient.corrections.all()
        page = self.paginate_queryset(rows)
        serializer = PatientCorrectionSerializer(page or rows, many=True)
        if page is not None:
            return self.get_paginated_response(serializer.data)
        return Response(serializer.data)

    # -- Status and merge ------------------------------------------------------

    @action(detail=True, methods=["post"], url_path="status")
    def set_status(self, request, pk=None):
        """Change status to Inactive / Archived with a mandatory reason
        (FR-009). Merged is set by the merge endpoint only."""
        patient = self.get_object()
        patient = change_patient_status(
            user=request.user,
            patient=patient,
            status=request.data.get("status"),
            reason=request.data.get("reason"),
        )
        return Response(
            PatientDetailSerializer(patient, context={"request": request}).data
        )

    @action(detail=True, methods=["post"], url_path="merge")
    def merge(self, request, pk=None):
        """Merge two records (US3-5). Admin only (PatientAccess). The
        losing record becomes Merged and points at the surviving one."""
        kept = self.get_object()
        losing_id = request.data.get("losing_patient_id")
        if not losing_id:
            raise DRFValidationError(
                {"losing_patient_id": "This field is required."}
            )
        losing = get_object_or_404(Patient, pk=losing_id)
        kept, losing = merge_patients(
            user=request.user,
            kept=kept,
            losing=losing,
            reason=request.data.get("reason"),
        )
        return Response(
            {"kept_mrn": kept.mrn, "archived_mrn": losing.mrn}
        )
