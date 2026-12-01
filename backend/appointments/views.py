"""Appointment API (Spec 004, M4).

- POST   /api/appointments/ — book (Receptionist/Admin). 201, or 400
  with a field/business error (missing field, past date, unaligned
  slot, inactive reference, provider/patient conflict).
- GET    /api/appointments/?date=&provider=&department=&status=
  &patient=&date_from=&date_to=&search= — daily schedule, paginated,
  default ordering scheduled_start. Doctors see only their own
  appointments; Nurses only their department's.
- GET    /api/appointments/{id}/ — detail (same scoping rules).
- PATCH  /api/appointments/{id}/ — reschedule / edit (Receptionist/
  Admin; Scheduled only for scheduling fields, notes-only on Arrived).
- POST   /api/appointments/{id}/check-in/ — Scheduled → Arrived,
  inside the ±30 minute window (D-11).
- POST   /api/appointments/{id}/complete/ — Arrived → Completed
  (Receptionist/Admin, or the Doctor on their own appointment).
- POST   /api/appointments/{id}/cancel/ — Scheduled/Arrived →
  Cancelled, reason mandatory (D-05).
- POST   /api/appointments/{id}/no-show/ — Scheduled → No-show,
  manual only (D-12), reason mandatory.

There is no DELETE endpoint: appointments are never hard-deleted
(D-04, FR-014). Every mutation is audited with actor / action /
target / outcome, and audit metadata never contains patient CNIC data.
"""

from django.db.models import Q
from rest_framework import mixins, status, viewsets
from rest_framework.decorators import action
from rest_framework.exceptions import MethodNotAllowed
from rest_framework.filters import OrderingFilter
from rest_framework.response import Response

from accounts.models import Role
from accounts.permissions import user_has_role

from .models import Appointment
from .permissions import AppointmentAccess
from .serializers import AppointmentCreateSerializer, AppointmentSerializer
from .services import (
    cancel_appointment,
    check_in_appointment,
    complete_appointment,
    create_appointment,
    no_show_appointment,
    update_appointment,
)


class AppointmentViewSet(
    mixins.CreateModelMixin,
    mixins.RetrieveModelMixin,
    mixins.UpdateModelMixin,
    mixins.ListModelMixin,
    viewsets.GenericViewSet,
):
    """Appointments. No destroy mixin — appointments are never deleted."""

    permission_classes = [AppointmentAccess]
    queryset = Appointment.objects.select_related(
        "patient", "provider", "department", "visit_type", "created_by"
    ).all()
    filter_backends = [OrderingFilter]
    ordering_fields = ["scheduled_start", "created_at"]
    ordering = ["scheduled_start"]

    def get_serializer_class(self):
        if self.action in ("create", "partial_update", "update"):
            return AppointmentCreateSerializer
        return AppointmentSerializer

    def get_queryset(self):
        qs = super().get_queryset()
        if self.action != "list":
            return qs
        user = self.request.user
        # Role scoping for the schedule list (permissions table):
        # Doctors see their own appointments; Nurses their
        # department's. Detail requests are not scoped here — the
        # object permission returns 403 instead of a 404.
        if user_has_role(user, Role.DOCTOR):
            qs = qs.filter(provider__user=user)
        elif user_has_role(user, Role.NURSE):
            profile = getattr(user, "staff_profile", None)
            if profile is None or profile.department_id is None:
                return qs.none()
            qs = qs.filter(department=profile.department)
        return self._apply_filters(qs)

    def _apply_filters(self, qs):
        """?date= (daily schedule), ?date_from/?date_to, ?provider=,
        ?department=, ?status=, ?patient= (UUID), ?search= (patient MRN
        exact or name, min 3 chars — Spec 001 search rules)."""
        params = self.request.query_params
        day = params.get("date")
        if day:
            qs = qs.filter(scheduled_start__date=day)
        date_from = params.get("date_from")
        if date_from:
            qs = qs.filter(scheduled_start__date__gte=date_from)
        date_to = params.get("date_to")
        if date_to:
            qs = qs.filter(scheduled_start__date__lte=date_to)
        provider = params.get("provider")
        if provider:
            qs = qs.filter(provider_id=provider)
        department = params.get("department")
        if department:
            qs = qs.filter(department_id=department)
        wanted = params.get("status")
        if wanted in Appointment.Status.values:
            qs = qs.filter(status=wanted)
        patient = params.get("patient")
        if patient:
            qs = qs.filter(patient_id=patient)
        term = (params.get("search") or "").strip()
        if term:
            filters = Q(patient__mrn__iexact=term)
            if len(term) >= 3:
                filters |= Q(patient__full_name__icontains=term)
            qs = qs.filter(filters)
        return qs

    # -- Booking --------------------------------------------------------------

    def create(self, request, *args, **kwargs):
        serializer = AppointmentCreateSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        appointment = create_appointment(user=request.user, data=serializer.validated_data)
        return Response(
            AppointmentSerializer(appointment, context={"request": request}).data,
            status=status.HTTP_201_CREATED,
        )

    # -- Reschedule / edit ------------------------------------------------------

    def update(self, request, *args, **kwargs):
        # Full PUT is not part of the contract; rescheduling is PATCH.
        raise MethodNotAllowed("PUT is not supported for appointments; use PATCH.")

    def partial_update(self, request, *args, **kwargs):
        appointment = self.get_object()
        serializer = AppointmentCreateSerializer(
            appointment, data=request.data, partial=True
        )
        serializer.is_valid(raise_exception=True)
        appointment = update_appointment(
            user=request.user,
            appointment=appointment,
            changes=serializer.validated_data,
        )
        return Response(
            AppointmentSerializer(appointment, context={"request": request}).data
        )

    # -- Status actions -----------------------------------------------------------

    def _act(self, request, service, **kwargs):
        appointment = self.get_object()
        appointment = service(user=request.user, appointment=appointment, **kwargs)
        return Response(
            AppointmentSerializer(appointment, context={"request": request}).data
        )

    @action(detail=True, methods=["post"], url_path="check-in")
    def check_in(self, request, pk=None):
        """Record arrival (US2, FR-008): Scheduled → Arrived, inside the
        ±30 minute window (D-11)."""
        return self._act(request, check_in_appointment)

    @action(detail=True, methods=["post"], url_path="complete")
    def complete(self, request, pk=None):
        """Mark an Arrived appointment Completed (US6-1, FR-009)."""
        return self._act(request, complete_appointment)

    @action(detail=True, methods=["post"], url_path="cancel")
    def cancel(self, request, pk=None):
        """Cancel with a mandatory reason (US4, FR-007, D-05)."""
        return self._act(
            request, cancel_appointment, reason=request.data.get("reason")
        )

    @action(detail=True, methods=["post"], url_path="no-show")
    def no_show(self, request, pk=None):
        """Mark a Scheduled appointment No-show, manually (US6-2, D-12)."""
        return self._act(
            request, no_show_appointment, reason=request.data.get("reason")
        )
