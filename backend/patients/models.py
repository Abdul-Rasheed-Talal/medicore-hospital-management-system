"""Patient identity (Spec 001, M3).

Patient, DuplicateCandidate and PatientCorrection. Business rules live
here, not in views:

- MRN is auto-generated ``MC-YYYY-NNNNNN`` (D-01), sequence resets
  each 1 January; uniqueness is enforced by a database constraint.
- Required: full name, date of birth, phone (9-15 digits, optional
  leading ``+``), sex (Male / Female / Other, D-11), national_id
  CNIC / B-Form (13 digits, D-12). Optional: blood group (D-13),
  address, emergency contact.
- national_id is encrypted at rest (Fernet) and unique via a
  deterministic HMAC-SHA256 hash (D-07/D-12, see ``crypto.py``). The
  encrypted value is never queried, logged, or exposed; the hash is
  never exposed via the API.
- Statuses Active / Inactive / Merged / Archived (D-05). No hard delete
  of patients — status changes carry a reason; merges are Admin-only
  and the losing record becomes Merged, never deleted.
"""

import re
import uuid

from django.conf import settings
from django.core.exceptions import ValidationError
from django.db import models
from django.utils import timezone

from organization.models import BloodGroup

from .crypto import (
    decrypt_national_id,
    encrypt_national_id,
    hash_national_id,
    mask_national_id,
    normalize_national_id,
)

PHONE_RE = re.compile(r"^\+?[0-9]{9,15}$")


class Patient(models.Model):
    """A person receiving care. Distinct from a staff user account."""

    class Sex(models.TextChoices):
        MALE = "Male", "Male"
        FEMALE = "Female", "Female"
        OTHER = "Other", "Other"

    class Status(models.TextChoices):
        ACTIVE = "Active", "Active"
        INACTIVE = "Inactive", "Inactive"
        MERGED = "Merged", "Merged"
        ARCHIVED = "Archived", "Archived"

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    mrn = models.CharField(
        max_length=20,
        unique=True,
        editable=False,
        blank=True,
        db_index=True,
        help_text="Auto-generated MC-YYYY-NNNNNN (D-01). Staff never type it.",
    )
    full_name = models.CharField(max_length=255)
    date_of_birth = models.DateField()
    sex = models.CharField(max_length=10, choices=Sex.choices)
    phone = models.CharField(
        max_length=20,
        help_text="9-15 digits, optional leading +.",
    )
    blood_group = models.CharField(
        max_length=3,
        choices=BloodGroup.choices,
        blank=True,
        null=True,
        help_text="Optional for all patients (D-13).",
    )
    address = models.TextField(blank=True)
    emergency_contact_name = models.CharField(max_length=255, blank=True)
    emergency_contact_phone = models.CharField(max_length=20, blank=True)
    national_id_encrypted = models.TextField(
        help_text="Fernet-encrypted 13 digits (D-07/D-12). Never query, "
        "log, or expose this value.",
    )
    national_id_hash = models.CharField(
        max_length=128,
        unique=True,
        editable=False,
        db_index=True,
        help_text="Deterministic HMAC-SHA256 of the 13 digits. Enforces "
        "CNIC / B-Form uniqueness, since the encrypted value cannot be "
        "queried. Never exposed via the API.",
    )
    status = models.CharField(
        max_length=10, choices=Status.choices, default=Status.ACTIVE
    )
    merged_into = models.ForeignKey(
        "self",
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="merged_records",
        help_text="Set only by an Admin merge: points at the surviving record.",
    )
    status_reason = models.TextField(
        blank=True, null=True, help_text="Reason for the latest status change."
    )
    created_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="patients_created",
        help_text="Staff user who registered the patient.",
    )
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        ordering = ["full_name", "mrn"]
        indexes = [
            models.Index(fields=["full_name", "date_of_birth"]),
            models.Index(fields=["phone"]),
            models.Index(fields=["status"]),
            models.Index(fields=["created_at"]),
        ]

    def clean(self):
        if self.date_of_birth and self.date_of_birth > timezone.now().date():
            raise ValidationError(
                {"date_of_birth": "Date of birth cannot be in the future."}
            )
        if self.phone and not PHONE_RE.fullmatch(self.phone):
            raise ValidationError(
                {"phone": "Phone must be 9-15 digits, optional leading +."}
            )
        if self.emergency_contact_phone and not PHONE_RE.fullmatch(
            self.emergency_contact_phone
        ):
            raise ValidationError(
                {
                    "emergency_contact_phone": "Phone must be 9-15 digits, "
                    "optional leading +."
                }
            )

    def set_national_id(self, value):
        """Validate, encrypt and hash a CNIC / B-Form number.

        Returns the 13 digits. Call before saving; the encrypted value
        and the hash are stored, the plaintext is never stored.
        """
        digits = normalize_national_id(value)
        self.national_id_encrypted = encrypt_national_id(digits)
        self.national_id_hash = hash_national_id(digits)
        return digits

    def get_national_id(self):
        """Decrypt the stored value back to 13 digits. Callers must
        already have checked the role may see the full value."""
        return decrypt_national_id(self.national_id_encrypted)

    @property
    def national_id_masked(self):
        """Masked form (last 4 digits) for roles that may not see the
        full number (D-07)."""
        return mask_national_id(self.get_national_id())

    def _next_mrn(self):
        """Next free MC-YYYY-NNNNNN for the current year (D-01). The
        database unique constraint is the guard against a race; the
        registration service retries on collision."""
        year = timezone.now().year
        prefix = f"MC-{year}-"
        taken = Patient.objects.filter(mrn__startswith=prefix).values_list(
            "mrn", flat=True
        )
        highest = 0
        for value in taken:
            try:
                highest = max(highest, int(value.rsplit("-", 1)[1]))
            except (IndexError, ValueError):
                continue
        return f"{prefix}{highest + 1:06d}"

    def save(self, *args, **kwargs):
        if not self.mrn:
            self.mrn = self._next_mrn()
        self.full_clean(
            exclude=["mrn", "national_id_encrypted", "national_id_hash"],
            validate_unique=False,
        )
        super().save(*args, **kwargs)

    def __str__(self):
        return f"{self.mrn} — {self.full_name}"


class DuplicateCandidate(models.Model):
    """A flagged possible match between a new registration and an
    existing patient. A candidate is created, never an automatic merge
    (FR-006/FR-007)."""

    class Decision(models.TextChoices):
        PENDING = "pending", "Pending"
        DIFFERENT_PERSON = "different_person", "Different person"
        SAME_PERSON = "same_person", "Same person"

    class MatchedOn(models.TextChoices):
        NAME_DOB = "name_dob", "Name + date of birth"
        NATIONAL_ID = "national_id", "CNIC / B-Form number"
        PHONE = "phone", "Phone number"

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    candidate_patient = models.ForeignKey(
        Patient, on_delete=models.CASCADE, related_name="duplicate_candidates"
    )
    new_registration_data = models.JSONField(
        default=dict,
        blank=True,
        help_text="Submitted fields that triggered the warning, stored "
        "for review — not as a patient. The national_id is stored masked "
        "plus its hash only, never in plaintext.",
    )
    matched_on = models.CharField(max_length=20, choices=MatchedOn.choices)
    is_blocking = models.BooleanField(
        default=True,
        help_text="True for name+DOB and national_id matches; False for "
        "phone-only (weak secondary signal).",
    )
    decision = models.CharField(
        max_length=20, choices=Decision.choices, default=Decision.PENDING
    )
    decided_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="duplicate_decisions",
    )
    decided_at = models.DateTimeField(null=True, blank=True)
    reason = models.TextField(
        blank=True, help_text="Mandatory written reason when deciding."
    )
    created_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="duplicate_candidates_created",
        help_text="The registering Receptionist.",
    )
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        ordering = ["-created_at"]

    def __str__(self):
        return (
            f"{self.get_matched_on_display()} → {self.candidate_patient.mrn} "
            f"({self.get_decision_display()})"
        )


class PatientCorrection(models.Model):
    """One demographic change: field, old value, new value, author,
    timestamp. Append-only; the current value lives on Patient, the
    history lives here, never overwritten (FR-008)."""

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    patient = models.ForeignKey(
        Patient, on_delete=models.CASCADE, related_name="corrections"
    )
    field = models.CharField(max_length=100)
    old_value = models.TextField(blank=True, null=True)
    new_value = models.TextField(blank=True, null=True)
    author = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="patient_corrections",
    )
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ["created_at"]

    def __str__(self):
        return f"{self.patient.mrn}: {self.field} changed ({self.created_at:%Y-%m-%d})"
