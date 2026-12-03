"""Encounter API (Spec 005, M5).

- POST   /api/encounters/ — start (Doctor). 201 Draft, or 400 with a
  field/business error (not Arrived, second open draft, inactive
  patient, future datetime, neither appointment nor walk-in).
- GET    /api/encounters/?patient=&status=&clinician=&date_from=
  &date_to= — list in the caller's authorised scope, paginated,
  default ordering newest first. Doctors see only their own
  encounters; Receptionists see schedule context only (no clinical
  content).
- GET    /api/encounters/{id}/ — detail (same scoping rules).
- PATCH  /api/encounters/{id}/ — edit own draft (author only).
  Refused on a finalised encounter.
- POST   /api/encounters/{id}/finalize/ — Draft → Finalized (author
  only). Refused without reason for visit, notes, and at least one
  diagnosis entry. The linked appointment status does NOT change
  (E-15).
- POST   /api/encounters/{id}/corrections/ — record a correction to
  a finalised encounter (author only; reason required).
- GET    /api/encounters/{id}/corrections/ — correction history,
  chronological, paginated.
- DELETE /api/encounters/{id}/diagnoses/{entry_id}/ — remove a
  diagnosis entry from an own draft only (204).

There is no DELETE endpoint for encounters: they are never
hard-deleted (E-08, FR-022). Every mutation is audited with actor /
action / target / outcome, and audit metadata never contains
clinical content (E-06).
"""

from django.db.models import Q
from rest_framework import mixins, status, viewsets
from rest_framework.decorators import action
from rest_framework.exceptions import MethodNotAllowed
from rest_framework.filters import OrderingFilter
from rest_framework.response import Response

from accounts.models import Role
from accounts.permissions import user_has_role

from .models import DiagnosisEntry, Encounter
from .permissions import EncounterAccess
from .serializers import (
    EncounterCorrectionSerializer,
    EncounterCreateSerializer,
    EncounterScheduleSerializer,
    EncounterSerializer,
    EncounterUpdateSerializer,
)
from .services import (
    finalize_encounter,
    record_correction,
    remove_diagnosis,
    start_encounter,
    update_encounter,
)


class EncounterViewSet(
    mixins.CreateModelMixin,
    mixins.RetrieveModelMixin,
    mixins.UpdateModelMixin,
    mixins.ListModelMixin,
    viewsets.GenericViewSet,
):
    """Encounters. No destroy mixin — encounters are never deleted."""

    permission_classes = [EncounterAccess]
    queryset = Encounter.objects.select_related(
        "patient", "appointment", "clinician", "created_by", "finalised_by"
    ).prefetch_related("diagnoses", "corrections", "note")
    filter_backends = [OrderingFilter]
    ordering_fields = ["encounter_datetime", "created_at"]
    ordering = ["-encounter_datetime"]

    def get_serializer_class(self):
        if self.action in ("create",):
            return EncounterCreateSerializer
        if self.action in ("partial_update", "update"):
            return EncounterUpdateSerializer
        if user_has_role(self.request.user, Role.RECEPTIONIST):
            return EncounterScheduleSerializer
        return EncounterSerializer

    def get_queryset(self):
        qs = super().get_queryset()
        if self.action != "list":
            return qs
        user = self.request.user
        # Role scoping for the list (permissions table): Doctors see
        # only their own encounters. Receptionists see all encounters
        # but only through the schedule serializer (no clinical
        # content). Detail requests are not scoped here — the object
        # permission returns 403 instead of a 404.
        if user_has_role(user, Role.DOCTOR):
            qs = qs.filter(clinician=user)
        return self._apply_filters(qs)

    def _apply_filters(self, qs):
        """?patient= (UUID), ?status= (Draft/Finalized), ?clinician=
        (user id), ?date_from/?date_to (encounter date)."""
        params = self.request.query_params
        patient = params.get("patient")
        if patient:
            qs = qs.filter(patient_id=patient)
        wanted = params.get("status")
        if wanted in Encounter.Status.values:
            qs = qs.filter(status=wanted)
        clinician = params.get("clinician")
        if clinician:
            qs = qs.filter(clinician_id=clinician)
        date_from = params.get("date_from")
        if date_from:
            qs = qs.filter(encounter_datetime__date__gte=date_from)
        date_to = params.get("date_to")
        if date_to:
            qs = qs.filter(encounter_datetime__date__lte=date_to)
        return qs

    def _fresh(self, encounter):
        """Re-fetch the encounter after a mutation. ``get_object()``
        prefetches diagnoses/corrections before the service runs, so
        serializing that same instance would read the stale prefetch
        cache (e.g. a diagnosis added by this PATCH would be missing
        from the response)."""
        return self.get_queryset().get(pk=encounter.pk)

    # -- Start ----------------------------------------------------------------

    def create(self, request, *args, **kwargs):
        serializer = EncounterCreateSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        encounter = start_encounter(user=request.user, data=serializer.validated_data)
        return Response(
            EncounterSerializer(encounter, context={"request": request}).data,
            status=status.HTTP_201_CREATED,
        )

    # -- Edit draft -------------------------------------------------------------

    def update(self, request, *args, **kwargs):
        # Full PUT is not part of the contract; draft edits are PATCH.
        raise MethodNotAllowed("PUT is not supported for encounters; use PATCH.")

    def partial_update(self, request, *args, **kwargs):
        encounter = self.get_object()
        serializer = EncounterUpdateSerializer(
            encounter, data=request.data, partial=True
        )
        serializer.is_valid(raise_exception=True)
        encounter = update_encounter(
            user=request.user,
            encounter=encounter,
            changes=serializer.validated_data,
        )
        return Response(
            EncounterSerializer(
                self._fresh(encounter), context={"request": request}
            ).data
        )

    # -- Finalise ---------------------------------------------------------------

    @action(detail=True, methods=["post"], url_path="finalize")
    def finalize(self, request, pk=None):
        """Finalise an own draft (US2, E-04): Draft → Finalized, with
        finalised-by/at recorded. The linked appointment status does
        not change (E-15)."""
        encounter = self.get_object()
        encounter = finalize_encounter(user=request.user, encounter=encounter)
        return Response(
            EncounterSerializer(
                self._fresh(encounter), context={"request": request}
            ).data
        )

    # -- Corrections --------------------------------------------------------------

    @action(detail=True, methods=["get", "post"], url_path="corrections")
    def corrections(self, request, pk=None):
        """GET: correction history in chronological order, paginated.
        POST: record a correction to a finalised encounter (author
        only; reason required)."""
        encounter = self.get_object()
        if request.method == "POST":
            correction = record_correction(
                user=request.user,
                encounter=encounter,
                target=request.data.get("target"),
                new_value=request.data.get("new_value"),
                reason=request.data.get("reason"),
                diagnosis_id=request.data.get("diagnosis_id"),
            )
            return Response(
                EncounterCorrectionSerializer(correction).data,
                status=status.HTTP_201_CREATED,
            )
        qs = encounter.corrections.all()
        page = self.paginate_queryset(qs)
        if page is not None:
            return self.get_paginated_response(
                EncounterCorrectionSerializer(page, many=True).data
            )
        return Response(EncounterCorrectionSerializer(qs, many=True).data)

    # -- Diagnosis entries ---------------------------------------------------------

    @action(
        detail=True,
        methods=["delete"],
        url_path=r"diagnoses/(?P<entry_id>[^/.]+)",
    )
    def delete_diagnosis(self, request, pk=None, entry_id=None):
        """Remove a diagnosis entry from an own draft only (204).
        Finalised entries change only through a correction."""
        encounter = self.get_object()
        try:
            entry = encounter.diagnoses.get(pk=entry_id)
        except (DiagnosisEntry.DoesNotExist, ValueError):
            return Response(
                {"detail": "No such diagnosis entry on this encounter."},
                status=status.HTTP_404_NOT_FOUND,
            )
        remove_diagnosis(user=request.user, encounter=encounter, entry=entry)
        return Response(status=status.HTTP_204_NO_CONTENT)
