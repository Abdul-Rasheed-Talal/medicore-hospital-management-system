"""Serializers for laboratory requests and results (Spec 007, M6).

Backend validation is authoritative. The write serializers never
call ``save()`` themselves — creating, advancing, cancelling,
entering results, and correcting go through ``services`` (business
rules + audit).

Privacy (L-06, permissions table): every representation carries
patient identity as MRN + name only — no national_id in any lab
representation, in any form. Lab staff see the queue, the request,
its specimen details, and its results — not the patient's full
record, encounter notes, diagnosis, or prescriptions.
"""

from rest_framework import serializers

from encounters.models import Encounter
from patients.models import Patient

from .models import LabRequest, LabResult, LabResultCorrection


class _PatientRefSerializer(serializers.ModelSerializer):
    """Patient as shown with a lab request: name + MRN only — no
    national_id in any form (Spec 001, L-06)."""

    class Meta:
        model = Patient
        fields = ("id", "mrn", "full_name")
        read_only_fields = fields


class _UserRefSerializer(serializers.ModelSerializer):
    full_name = serializers.SerializerMethodField()

    class Meta:
        model = LabRequest._meta.get_field("requester").related_model
        fields = ("id", "username", "full_name")
        read_only_fields = fields

    def get_full_name(self, obj):
        return obj.get_full_name() or obj.username


class _EncounterRefSerializer(serializers.ModelSerializer):
    """The linked encounter's request context only — id, status, and
    when the visit happened. No notes, diagnosis, or prescriptions."""

    class Meta:
        model = Encounter
        fields = ("id", "status", "encounter_datetime")
        read_only_fields = fields


class LabResultCorrectionSerializer(serializers.ModelSerializer):
    author = serializers.SerializerMethodField()

    class Meta:
        model = LabResultCorrection
        fields = (
            "id",
            "field",
            "old_value",
            "new_value",
            "author",
            "reason",
            "created_at",
        )
        read_only_fields = fields

    def get_author(self, obj):
        return obj.author.username if obj.author_id else None


class LabResultSerializer(serializers.ModelSerializer):
    """One result: value, unit, reference range, author, timestamps,
    approval status (always "Not required" in v1, L-10), and its
    correction history."""

    author = serializers.SerializerMethodField()
    approved_by = serializers.SerializerMethodField()
    corrections = LabResultCorrectionSerializer(many=True, read_only=True)

    class Meta:
        model = LabResult
        fields = (
            "id",
            "value",
            "unit",
            "reference_range",
            "author",
            "entered_at",
            "approved_by",
            "approved_at",
            "approval_status",
            "corrections",
            "created_at",
        )
        read_only_fields = fields

    def get_author(self, obj):
        return obj.author.username if obj.author_id else None

    def get_approved_by(self, obj):
        return obj.approved_by.username if obj.approved_by_id else None


class LabResultCreateSerializer(serializers.ModelSerializer):
    """Write serializer for entering a result (POST .../results/).
    Value, unit, and reference range are all required (L-07)."""

    class Meta:
        model = LabResult
        fields = ("value", "unit", "reference_range")
        extra_kwargs = {
            "value": {"required": True, "allow_blank": False},
            "unit": {"required": True, "allow_blank": False},
            "reference_range": {"required": True, "allow_blank": False},
        }


class LabRequestCreateSerializer(serializers.ModelSerializer):
    """Write serializer for creating a request (POST).

    ``specimen_type`` is optional at creation (FR-014a: required at
    the Collected step, not at creation). The requester is the
    signed-in Doctor — never client-supplied (services judgement
    call #12). A client-supplied ``status`` is ignored; every
    request starts Requested.
    """

    patient = serializers.PrimaryKeyRelatedField(queryset=Patient.objects.all())
    encounter = serializers.PrimaryKeyRelatedField(
        queryset=Encounter.objects.all()
    )

    class Meta:
        model = LabRequest
        fields = ("patient", "encounter", "test_name", "specimen_type")
        extra_kwargs = {
            "test_name": {"required": True, "allow_blank": False},
            "specimen_type": {"required": False, "allow_blank": True},
        }


class LabRequestSerializer(serializers.ModelSerializer):
    """Full request representation for Lab staff and the requesting
    Doctor (api-contract §11): patient (MRN + name only), encounter
    context, requester, test name, specimen details, status, results
    nested (judgement call #7), and cancellation details."""

    patient = _PatientRefSerializer(read_only=True)
    encounter = _EncounterRefSerializer(read_only=True)
    requester = _UserRefSerializer(read_only=True)
    collected_by = serializers.SerializerMethodField()
    created_by = serializers.SerializerMethodField()
    cancelled_by = serializers.SerializerMethodField()
    results = LabResultSerializer(many=True, read_only=True)

    class Meta:
        model = LabRequest
        fields = (
            "id",
            "patient",
            "encounter",
            "requester",
            "test_name",
            "specimen_type",
            "collected_at",
            "collected_by",
            "status",
            "results",
            "created_by",
            "created_at",
            "updated_at",
            "cancelled_by",
            "cancelled_at",
            "cancellation_reason",
        )
        read_only_fields = fields

    def get_collected_by(self, obj):
        return obj.collected_by.username if obj.collected_by_id else None

    def get_created_by(self, obj):
        return obj.created_by.username if obj.created_by_id else None

    def get_cancelled_by(self, obj):
        return obj.cancelled_by.username if obj.cancelled_by_id else None
