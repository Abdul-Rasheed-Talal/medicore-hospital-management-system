"""Serializers for encounters (Spec 005, M5).

Backend validation is authoritative. The write serializers never call
``save()`` themselves — starting, editing, finalising, and correcting
go through ``services`` (business rules + audit).

Privacy (E-06, E-12, permissions table): the full representation
carries clinical content (reason for visit, notes, diagnoses,
corrections) and is served only to the authoring Doctor. The schedule
representation (``EncounterScheduleSerializer``) carries patient
identity, appointment, clinician, date/time, and status only — no
clinical content — and is what a Receptionist sees. No national_id
appears in any encounter representation.
"""

from rest_framework import serializers

from appointments.models import Appointment
from patients.models import Patient

from .models import (
    DiagnosisEntry,
    Encounter,
    EncounterCorrection,
    EncounterNote,
)


class _PatientRefSerializer(serializers.ModelSerializer):
    """Patient as shown with an encounter: name + MRN only — no
    national_id in any form (Spec 001)."""

    class Meta:
        model = Patient
        fields = ("id", "mrn", "full_name")
        read_only_fields = fields


class _ClinicianRefSerializer(serializers.ModelSerializer):
    full_name = serializers.SerializerMethodField()

    class Meta:
        model = Encounter._meta.get_field("clinician").related_model
        fields = ("id", "username", "full_name")
        read_only_fields = fields

    def get_full_name(self, obj):
        return obj.get_full_name() or obj.username


class _AppointmentRefSerializer(serializers.ModelSerializer):
    class Meta:
        model = Appointment
        fields = ("id", "scheduled_start", "status")
        read_only_fields = fields


class DiagnosisEntrySerializer(serializers.ModelSerializer):
    author = serializers.SerializerMethodField()

    class Meta:
        model = DiagnosisEntry
        fields = ("id", "diagnosis_text", "author", "created_at")
        read_only_fields = fields

    def get_author(self, obj):
        return obj.author.username if obj.author_id else None


class EncounterCorrectionSerializer(serializers.ModelSerializer):
    author = serializers.SerializerMethodField()
    diagnosis_entry = serializers.SerializerMethodField()

    class Meta:
        model = EncounterCorrection
        fields = (
            "id",
            "field",
            "diagnosis_entry",
            "old_value",
            "new_value",
            "author",
            "reason",
            "created_at",
        )
        read_only_fields = fields

    def get_author(self, obj):
        return obj.author.username if obj.author_id else None

    def get_diagnosis_entry(self, obj):
        return str(obj.diagnosis_entry_id) if obj.diagnosis_entry_id else None


class EncounterCreateSerializer(serializers.ModelSerializer):
    """Write serializer for starting an encounter (POST).

    ``walk_in`` marks the approved walk-in path (E-09); ``appointment``
    marks the appointment-linked path. Exactly one of the two must be
    given (enforced in services). ``encounter_datetime`` defaults to
    now when omitted (services judgement call #1).
    """

    patient = serializers.PrimaryKeyRelatedField(queryset=Patient.objects.all())
    appointment = serializers.PrimaryKeyRelatedField(
        queryset=Appointment.objects.all(), required=False, allow_null=True
    )
    walk_in = serializers.BooleanField(required=False, default=False)

    class Meta:
        model = Encounter
        fields = (
            "patient",
            "appointment",
            "walk_in",
            "encounter_datetime",
            "reason_for_visit",
        )
        extra_kwargs = {
            "encounter_datetime": {"required": False},
            "reason_for_visit": {"required": True, "allow_blank": False},
        }


class EncounterUpdateSerializer(serializers.ModelSerializer):
    """Write serializer for editing an own draft (PATCH).

    ``diagnoses`` appends new diagnosis entries (each a free-text
    string); it never replaces or merges existing entries.
    """

    diagnoses = serializers.ListField(
        child=serializers.CharField(allow_blank=False),
        required=False,
    )
    notes = serializers.CharField(required=False, allow_blank=True)

    class Meta:
        model = Encounter
        fields = ("encounter_datetime", "reason_for_visit", "notes", "diagnoses")
        extra_kwargs = {
            "reason_for_visit": {"required": False, "allow_blank": False},
        }


class EncounterSerializer(serializers.ModelSerializer):
    """Full detail / list representation for the authoring Doctor
    (api-contract §9). Carries clinical content."""

    patient = _PatientRefSerializer(read_only=True)
    appointment = _AppointmentRefSerializer(read_only=True)
    clinician = _ClinicianRefSerializer(read_only=True)
    notes = serializers.SerializerMethodField()
    diagnoses = DiagnosisEntrySerializer(many=True, read_only=True)
    corrections = EncounterCorrectionSerializer(many=True, read_only=True)
    finalised_by = serializers.SerializerMethodField()
    created_by = serializers.SerializerMethodField()

    class Meta:
        model = Encounter
        fields = (
            "id",
            "patient",
            "appointment",
            "clinician",
            "encounter_datetime",
            "reason_for_visit",
            "status",
            "notes",
            "diagnoses",
            "corrections",
            "finalised_by",
            "finalised_at",
            "created_by",
            "created_at",
            "updated_at",
        )
        read_only_fields = fields

    def get_notes(self, obj):
        try:
            return obj.note.content
        except EncounterNote.DoesNotExist:
            return None

    def get_finalised_by(self, obj):
        return obj.finalised_by.username if obj.finalised_by_id else None

    def get_created_by(self, obj):
        return obj.created_by.username if obj.created_by_id else None


class EncounterScheduleSerializer(serializers.ModelSerializer):
    """Schedule-context representation for a Receptionist
    (permissions table): patient identity, appointment, clinician,
    date/time, status — no clinical content of any kind."""

    patient = _PatientRefSerializer(read_only=True)
    appointment = _AppointmentRefSerializer(read_only=True)
    clinician = _ClinicianRefSerializer(read_only=True)

    class Meta:
        model = Encounter
        fields = (
            "id",
            "patient",
            "appointment",
            "clinician",
            "encounter_datetime",
            "status",
            "created_at",
        )
        read_only_fields = fields
