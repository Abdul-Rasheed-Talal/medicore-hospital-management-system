"""Serializers for appointments (Spec 004, M4).

Backend validation is authoritative: required fields, slot alignment
(:00/:30, D-14), duration on the 30-minute grid (D-09). The write
serializer never calls ``save()`` itself — creation and rescheduling go
through ``services`` (conflict checks + audit), and status changes go
through the action endpoints.

Privacy (Spec 001 / FR-016): the schedule shows patient name and MRN
only — no national_id in any form, and no other patient detail. The
same representation serves every permitted role; a Nurse sees the
department schedule without patient search or patient detail beyond
name and MRN.
"""

from django.utils import timezone

from rest_framework import serializers

from organization.models import Department, StaffProfile, VisitType
from patients.models import Patient

from .models import Appointment
from .services import (
    DEFAULT_DURATION_MINUTES,
    MAX_DURATION_MINUTES,
    SLOT_MINUTES,
    _is_slot_aligned,
)


class _PatientRefSerializer(serializers.ModelSerializer):
    """Patient as shown in the schedule: name + MRN only (FR-016)."""

    class Meta:
        model = Patient
        fields = ("id", "mrn", "full_name")
        read_only_fields = fields


class _ProviderRefSerializer(serializers.ModelSerializer):
    class Meta:
        model = StaffProfile
        fields = ("id", "staff_id", "full_name")
        read_only_fields = fields


class _DepartmentRefSerializer(serializers.ModelSerializer):
    class Meta:
        model = Department
        fields = ("id", "code", "name")
        read_only_fields = fields


class _VisitTypeRefSerializer(serializers.ModelSerializer):
    class Meta:
        model = VisitType
        fields = ("id", "name")
        read_only_fields = fields


class AppointmentCreateSerializer(serializers.ModelSerializer):
    """Write serializer for booking (POST) and rescheduling (PATCH).

    Accepts ``duration_minutes`` (default 30) or ``scheduled_end`` —
    the pre-spec api-contract listed scheduled_end; the two must agree
    when both are sent (services judgement call #3).
    """

    patient = serializers.PrimaryKeyRelatedField(queryset=Patient.objects.all())
    provider = serializers.PrimaryKeyRelatedField(
        queryset=StaffProfile.objects.all()
    )
    visit_type = serializers.PrimaryKeyRelatedField(
        queryset=VisitType.objects.all()
    )
    department = serializers.PrimaryKeyRelatedField(
        queryset=Department.objects.all(), required=False, allow_null=True
    )
    scheduled_end = serializers.DateTimeField(required=False)

    class Meta:
        model = Appointment
        fields = (
            "patient",
            "provider",
            "visit_type",
            "department",
            "scheduled_start",
            "duration_minutes",
            "scheduled_end",
            "notes",
        )
        extra_kwargs = {
            "duration_minutes": {"required": False},
            "notes": {"required": False},
        }

    def validate_scheduled_start(self, value):
        if value is None:
            return value
        if not _is_slot_aligned(value):
            raise serializers.ValidationError(
                "Appointments start on fixed 30-minute slots (:00 or :30)."
            )
        return value

    def validate_duration_minutes(self, value):
        if value is None:
            return value
        if (
            value <= 0
            or value % SLOT_MINUTES != 0
            or value > MAX_DURATION_MINUTES
        ):
            raise serializers.ValidationError(
                "Duration must be a positive multiple of 30 minutes, up to "
                f"{MAX_DURATION_MINUTES}."
            )
        return value

    def validate(self, attrs):
        start = attrs.get("scheduled_start")
        end = attrs.get("scheduled_end")
        duration = attrs.get("duration_minutes")
        if end is not None and start is not None:
            minutes = int((end - start).total_seconds() // 60)
            if minutes <= 0 or minutes % SLOT_MINUTES != 0:
                raise serializers.ValidationError(
                    {
                        "scheduled_end": "scheduled_end must be after "
                        "scheduled_start by a multiple of 30 minutes."
                    }
                )
            if duration is not None and duration != minutes:
                raise serializers.ValidationError(
                    {
                        "scheduled_end": "scheduled_end disagrees with "
                        "duration_minutes."
                    }
                )
            attrs["duration_minutes"] = minutes
            attrs.pop("scheduled_end", None)
        elif end is not None and self.instance is not None:
            # PATCH with scheduled_end only: keep it so the service can
            # derive the duration from the appointment's existing start.
            pass
        else:
            attrs.pop("scheduled_end", None)
        if self.instance is None and duration is None and end is None:
            # Creation only: the default belongs to new bookings, never
            # to a PATCH that leaves the duration untouched.
            attrs["duration_minutes"] = DEFAULT_DURATION_MINUTES
        return attrs


class AppointmentSerializer(serializers.ModelSerializer):
    """Detail / list representation (api-contract §8)."""

    patient = _PatientRefSerializer(read_only=True)
    provider = _ProviderRefSerializer(read_only=True)
    department = _DepartmentRefSerializer(read_only=True)
    visit_type = _VisitTypeRefSerializer(read_only=True)
    created_by = serializers.SerializerMethodField()

    class Meta:
        model = Appointment
        fields = (
            "id",
            "patient",
            "provider",
            "department",
            "visit_type",
            "scheduled_start",
            "scheduled_end",
            "duration_minutes",
            "status",
            "status_reason",
            "notes",
            "arrived_at",
            "created_by",
            "created_at",
            "updated_at",
        )
        read_only_fields = fields

    def get_created_by(self, obj):
        return obj.created_by.username if obj.created_by_id else None
