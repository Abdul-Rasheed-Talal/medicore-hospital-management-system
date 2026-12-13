"""Serializers for prescriptions (Spec 006, M7).

Backend validation is authoritative. The write serializers never
call ``save()`` themselves — creating, editing, finalising, and
cancelling go through ``services`` (business rules + audit).

Privacy (plan.md API contract): every representation carries
patient identity as id + MRN + name only — no national_id in any
prescription representation, in any form — and encounter context as
id + status + datetime only, never encounter notes or diagnoses.
No representation suggests a medication, dose, or duration
(FR-013d).
"""

from rest_framework import serializers

from encounters.models import Encounter
from patients.models import Patient

from .models import Prescription

STRUCTURED_FIELDS = (
    "medication_name",
    "strength",
    "dosage",
    "route",
    "frequency",
    "duration",
)


class _PatientRefSerializer(serializers.ModelSerializer):
    """Patient as shown with a prescription: id + MRN + name only —
    no national_id in any form (Spec 001)."""

    class Meta:
        model = Patient
        fields = ("id", "mrn", "full_name")
        read_only_fields = fields


class _UserRefSerializer(serializers.ModelSerializer):
    full_name = serializers.SerializerMethodField()

    class Meta:
        model = Prescription._meta.get_field("prescriber").related_model
        fields = ("id", "username", "full_name")
        read_only_fields = fields

    def get_full_name(self, obj):
        return obj.get_full_name() or obj.username


class _EncounterRefSerializer(serializers.ModelSerializer):
    """The linked encounter's context only — id, status, and when
    the visit happened. No notes or diagnoses."""

    class Meta:
        model = Encounter
        fields = ("id", "status", "encounter_datetime")
        read_only_fields = fields


class PrescriptionCreateSerializer(serializers.ModelSerializer):
    """Write serializer for creating a prescription (POST).

    Only the encounter and the medication fields are accepted.
    Patient, prescriber, status, actor fields, and timestamps are
    server-derived (services judgement call #1) — client-supplied
    values for them are not fields here and are ignored. The six
    structured fields are required and non-blank; instructions are
    optional (P-01).
    """

    encounter = serializers.PrimaryKeyRelatedField(
        queryset=Encounter.objects.all()
    )

    class Meta:
        model = Prescription
        fields = ("encounter",) + STRUCTURED_FIELDS + ("instructions",)
        extra_kwargs = {
            **{
                field: {"required": True, "allow_blank": False}
                for field in STRUCTURED_FIELDS
            },
            "instructions": {
                "required": False,
                "allow_blank": True,
                "allow_null": True,
            },
        }


class PrescriptionUpdateSerializer(serializers.ModelSerializer):
    """Write serializer for editing a Draft (PATCH).

    Only medication fields and instructions may change; encounter,
    patient, prescriber, and status are not fields here, so values
    supplied for them are ignored (plan.md API contract). Partial:
    omitted fields keep their values; a required field that is
    supplied must be non-blank (P-01).
    """

    class Meta:
        model = Prescription
        fields = STRUCTURED_FIELDS + ("instructions",)
        extra_kwargs = {
            **{
                field: {"required": False, "allow_blank": False}
                for field in STRUCTURED_FIELDS
            },
            "instructions": {
                "required": False,
                "allow_blank": True,
                "allow_null": True,
            },
        }


class PrescriptionSerializer(serializers.ModelSerializer):
    """Full prescription representation (api-contract §10), the same
    for list and detail: patient (id/MRN/name only), encounter
    context, prescriber, structured fields, status, and
    created/finalised/cancelled actors and timestamps. Actor fields
    other than prescriber follow the laboratory convention
    (username or null)."""

    patient = _PatientRefSerializer(read_only=True)
    encounter = _EncounterRefSerializer(read_only=True)
    prescriber = _UserRefSerializer(read_only=True)
    created_by = serializers.SerializerMethodField()
    finalised_by = serializers.SerializerMethodField()
    cancelled_by = serializers.SerializerMethodField()

    class Meta:
        model = Prescription
        fields = (
            "id",
            "patient",
            "encounter",
            "prescriber",
            "medication_name",
            "strength",
            "dosage",
            "route",
            "frequency",
            "duration",
            "instructions",
            "status",
            "created_by",
            "created_at",
            "updated_at",
            "finalised_by",
            "finalised_at",
            "cancelled_by",
            "cancelled_at",
            "cancellation_reason",
        )
        read_only_fields = fields

    def get_created_by(self, obj):
        return obj.created_by.username if obj.created_by_id else None

    def get_finalised_by(self, obj):
        return obj.finalised_by.username if obj.finalised_by_id else None

    def get_cancelled_by(self, obj):
        return obj.cancelled_by.username if obj.cancelled_by_id else None
