"""Serializers for patient registration (Spec 001, M3).

Backend validation is authoritative (FR-003): required fields, phone
format, 13-digit national_id (dashes optional on input), sex and
blood-group enums, date of birth not in the future.

Privacy (D-07/D-12): the full national_id appears in detail responses
only for Receptionist/Admin; every other permitted role sees only the
masked form (last 4 digits). List responses carry no national_id at
all. ``national_id_hash`` is never exposed. The write serializer never
calls ``save()`` itself — registration goes through
``services.register_patient`` (duplicate check + audit), and
corrections through ``services.correct_patient``.
"""

from django.utils import timezone

from rest_framework import serializers

from .crypto import format_national_id, normalize_national_id
from .models import PHONE_RE, DuplicateCandidate, Patient, PatientCorrection


def _can_see_full_national_id(request):
    """Full national_id is visible only to Receptionist and Admin
    (Spec 001 D-07/D-12). Checks group membership, never the role
    field directly."""
    user = getattr(request, "user", None)
    return bool(
        user
        and user.is_authenticated
        and user.groups.filter(name__in=["receptionist", "admin"]).exists()
    )


class PatientCreateSerializer(serializers.ModelSerializer):
    """Write serializer for registration (POST) and correction (PATCH)."""

    national_id = serializers.CharField(write_only=True)

    class Meta:
        model = Patient
        fields = (
            "full_name",
            "date_of_birth",
            "sex",
            "phone",
            "blood_group",
            "address",
            "emergency_contact_name",
            "emergency_contact_phone",
            "national_id",
        )
        extra_kwargs = {
            "blood_group": {"required": False, "allow_null": True},
            "address": {"required": False},
            "emergency_contact_name": {"required": False},
            "emergency_contact_phone": {"required": False},
        }

    def validate_full_name(self, value):
        value = (value or "").strip()
        if not value:
            raise serializers.ValidationError("Full name is required.")
        return value

    def validate_date_of_birth(self, value):
        if value and value > timezone.now().date():
            raise serializers.ValidationError(
                "Date of birth cannot be in the future."
            )
        return value

    def validate_phone(self, value):
        value = (value or "").strip()
        if not PHONE_RE.fullmatch(value):
            raise serializers.ValidationError(
                "Phone must be 9-15 digits, optional leading +."
            )
        return value

    def validate_emergency_contact_phone(self, value):
        if value in ("", None):
            return ""
        value = value.strip()
        if not PHONE_RE.fullmatch(value):
            raise serializers.ValidationError(
                "Phone must be 9-15 digits, optional leading +."
            )
        return value

    def validate_national_id(self, value):
        # Normalises to 13 digits; raises a field error otherwise (D-12).
        return normalize_national_id(value)

    def validate_blood_group(self, value):
        return value or None


class PatientListSerializer(serializers.ModelSerializer):
    """List view (api-contract §7.2): permitted summary fields only —
    no national_id in any form."""

    class Meta:
        model = Patient
        fields = (
            "id",
            "mrn",
            "full_name",
            "date_of_birth",
            "sex",
            "phone",
            "blood_group",
            "status",
            "created_at",
        )
        read_only_fields = fields


class PatientDetailSerializer(serializers.ModelSerializer):
    """Detail view (api-contract §7.4): full demographics plus the
    masked national_id for every role, and the full national_id only
    for Receptionist/Admin."""

    national_id = serializers.SerializerMethodField()
    national_id_masked = serializers.SerializerMethodField()
    created_by = serializers.SerializerMethodField()
    visit_history = serializers.SerializerMethodField()

    class Meta:
        model = Patient
        fields = (
            "id",
            "mrn",
            "full_name",
            "date_of_birth",
            "sex",
            "phone",
            "blood_group",
            "address",
            "emergency_contact_name",
            "emergency_contact_phone",
            "national_id",
            "national_id_masked",
            "status",
            "created_by",
            "created_at",
            "updated_at",
            "visit_history",
        )
        read_only_fields = fields

    def get_visit_history(self, obj):
        # Api-contract §7.3: in v1 the visit history is an empty list;
        # appointments/encounters fill it once those features exist.
        return []

    def get_national_id(self, obj):
        if _can_see_full_national_id(self.context.get("request")):
            return format_national_id(obj.get_national_id())
        return None

    def get_national_id_masked(self, obj):
        return obj.national_id_masked

    def get_created_by(self, obj):
        return obj.created_by.username if obj.created_by_id else None

    def to_representation(self, instance):
        data = super().to_representation(instance)
        if data.get("national_id") is None:
            # Roles that may not see the full number get no key at all.
            data.pop("national_id", None)
        return data


class DuplicateCandidateSerializer(serializers.ModelSerializer):
    """One duplicate-review record (US3-4): what matched, the decision,
    who decided, and the reason. Never carries a national_id."""

    patient_id = serializers.UUIDField(source="candidate_patient.id", read_only=True)
    mrn = serializers.CharField(source="candidate_patient.mrn", read_only=True)
    full_name = serializers.CharField(
        source="candidate_patient.full_name", read_only=True
    )
    date_of_birth = serializers.DateField(
        source="candidate_patient.date_of_birth", read_only=True
    )
    decided_by = serializers.SerializerMethodField()

    class Meta:
        model = DuplicateCandidate
        fields = (
            "id",
            "patient_id",
            "mrn",
            "full_name",
            "date_of_birth",
            "matched_on",
            "is_blocking",
            "decision",
            "decided_by",
            "decided_at",
            "reason",
            "created_at",
        )
        read_only_fields = fields

    def get_decided_by(self, obj):
        return obj.decided_by.username if obj.decided_by_id else None


class PatientCorrectionSerializer(serializers.ModelSerializer):
    """One correction-history row (US4). national_id values are stored
    masked in history, never in full."""

    author = serializers.SerializerMethodField()

    class Meta:
        model = PatientCorrection
        fields = ("id", "field", "old_value", "new_value", "author", "created_at")
        read_only_fields = fields

    def get_author(self, obj):
        return obj.author.username if obj.author_id else None
