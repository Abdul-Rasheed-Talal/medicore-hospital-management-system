"""Prescription models (Spec 006, M7).

Business rules live in services.py, not here:

- One record covers exactly one medication (P-11); multiple
  medications are multiple records, and the same medication may be
  prescribed twice for one encounter — there is deliberately no
  uniqueness constraint on patient/encounter/prescriber/medication/
  status (P-08: duplicate checking is out of scope).
- Prescriptions attach to the prescriber's own finalised encounter
  only (P-02, P-13); the patient is derived server-side from that
  encounter and kept in agreement by the patient-merge re-pointing
  contract (plan.md).
- Structured fields are prescriber-entered free text; there is no
  medication catalog in v1 (P-06), no safety checking (P-08), no
  Pharmacist access/dispensing (P-09), and no print step (P-10).
- State machine (FR-013b): Draft → Finalized, Draft → Cancelled,
  Finalized → Cancelled. Cancelled is terminal; a finalised
  prescription is never edited in place — change means cancel with
  a reason and reissue (P-03). Transitions are enforced in the
  service layer and the status values by a database check
  constraint.
- No hard delete of prescriptions, ever (FR-022); there is no
  prescription delete endpoint.
"""

import uuid

from django.conf import settings
from django.db import models
from django.db.models import Q

from encounters.models import Encounter
from patients.models import Patient


class Prescription(models.Model):
    """One structured medication instruction, linked to a finalised
    encounter, its patient, and the prescribing Doctor."""

    class Status(models.TextChoices):
        DRAFT = "Draft", "Draft"
        FINALIZED = "Finalized", "Finalized"
        CANCELLED = "Cancelled", "Cancelled"

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    encounter = models.ForeignKey(
        Encounter,
        on_delete=models.PROTECT,
        related_name="prescriptions",
        help_text="The prescriber's own finalised encounter this "
        "prescription was created on (P-02, P-13). Required — there "
        "are no standalone prescriptions.",
    )
    patient = models.ForeignKey(
        Patient,
        on_delete=models.PROTECT,
        related_name="prescriptions",
        help_text="Derived server-side from the encounter at creation; "
        "re-pointed to the surviving record on patient merge.",
    )
    prescriber = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.PROTECT,
        related_name="prescriptions_as_prescriber",
        help_text="The authoring Doctor and encounter clinician "
        "(P-13). Only the prescriber edits, finalises, cancels, or "
        "sees the record (P-04, P-07, P-12).",
    )
    medication_name = models.CharField(
        max_length=255,
        help_text="Free text in v1; no medication catalog (P-06).",
    )
    strength = models.CharField(
        max_length=100, help_text='e.g. "500 mg" (required, P-01).'
    )
    dosage = models.CharField(
        max_length=100,
        help_text='e.g. "1 tablet" (required, P-01); prescriber-entered, '
        "never calculated (FR-013d).",
    )
    route = models.CharField(
        max_length=50,
        help_text='e.g. "Oral" (required, P-01); free text, no coded '
        "value list (P-06).",
    )
    frequency = models.CharField(
        max_length=100, help_text='e.g. "twice daily" (required, P-01).'
    )
    duration = models.CharField(
        max_length=100, help_text='e.g. "7 days" (required, P-01).'
    )
    instructions = models.TextField(
        blank=True,
        default="",
        help_text="Optional free text (P-01); empty when the prescriber "
        "has no extra instructions — never defaulted.",
    )
    status = models.CharField(
        max_length=12, choices=Status.choices, default=Status.DRAFT
    )
    created_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="prescriptions_created",
        help_text="Staff user who created the prescription (the prescriber).",
    )
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)
    finalised_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="prescriptions_finalised",
        help_text="The prescriber who finalised it (P-04).",
    )
    finalised_at = models.DateTimeField(
        null=True, blank=True, help_text="Finalisation timestamp."
    )
    cancelled_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="prescriptions_cancelled",
        help_text="The prescriber who cancelled it — nobody else may "
        "(P-07).",
    )
    cancelled_at = models.DateTimeField(
        null=True, blank=True, help_text="Cancellation timestamp."
    )
    cancellation_reason = models.TextField(
        blank=True,
        default="",
        help_text="Required when cancelling (P-03).",
    )

    class Meta:
        # Prescription history reads newest first (plan.md); -id is
        # the deterministic tie-breaker (FR-024).
        ordering = ["-created_at", "-id"]
        constraints = [
            models.CheckConstraint(
                condition=Q(
                    status__in=("Draft", "Finalized", "Cancelled")
                ),
                name="prescription_status_valid",
            ),
        ]
        indexes = [
            models.Index(fields=["patient", "created_at"]),
            models.Index(fields=["encounter", "created_at"]),
            models.Index(fields=["prescriber", "created_at"]),
            models.Index(fields=["status", "created_at"]),
        ]

    def __str__(self):
        return f"{self.patient.mrn} — {self.medication_name} ({self.status})"
