"""Encounter models (Spec 005, M5).

An encounter is the actual care interaction / visit record — distinct
from an Appointment, which only reserves a visit (E-02). Business
rules live in services.py, not here:

- Statuses Draft / Finalized only (E-08); Finalized is terminal, and a
  finalised encounter changes only through a traceable correction
  (E-11). Status transitions are enforced in the service layer and by
  a database check constraint.
- One open (Draft) encounter per patient at a time (E-05), enforced by
  a partial unique index as well as the service check.
- One encounter per appointment (plan data model sketch): an
  appointment is one visit, and it already has its record once an
  encounter was started from it.
- Diagnosis entries are free text in v1; no coding system (E-03).
- Notes are a single "Clinical notes" text area in v1 (E-10) — one
  EncounterNote per encounter.
- No hard delete of encounters, ever (E-08, FR-022); there is no
  encounter delete endpoint, and corrections are append-only.
"""

import uuid

from django.conf import settings
from django.db import models
from django.db.models import Q

from appointments.models import Appointment
from patients.models import Patient


class Encounter(models.Model):
    """The record of the actual care interaction for one visit."""

    class Status(models.TextChoices):
        DRAFT = "Draft", "Draft"
        FINALIZED = "Finalized", "Finalized"

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    patient = models.ForeignKey(
        Patient,
        on_delete=models.PROTECT,
        related_name="encounters",
        help_text="Registered patient (Spec 001). Encounters are never "
        "started for an unregistered person.",
    )
    appointment = models.ForeignKey(
        Appointment,
        on_delete=models.PROTECT,
        null=True,
        blank=True,
        related_name="encounters",
        help_text="The arrived appointment this encounter started from. "
        "Null for an approved walk-in encounter (E-09).",
    )
    clinician = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.PROTECT,
        related_name="encounters_as_clinician",
        help_text="Responsible clinician — the authoring Doctor (E-07).",
    )
    encounter_datetime = models.DateTimeField(
        help_text="When the visit happened; never in the future (FR-021). "
        "Stored in UTC, displayed in Asia/Karachi."
    )
    reason_for_visit = models.TextField(
        help_text="Required to save a draft (FR-021, E-04)."
    )
    status = models.CharField(
        max_length=10, choices=Status.choices, default=Status.DRAFT
    )
    created_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="encounters_created",
        help_text="Staff user who started the encounter (the clinician).",
    )
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)
    finalised_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="encounters_finalised",
        help_text="Doctor who finalised the encounter.",
    )
    finalised_at = models.DateTimeField(
        null=True, blank=True, help_text="Finalisation timestamp (FR-012)."
    )

    class Meta:
        ordering = ["-encounter_datetime"]
        constraints = [
            models.CheckConstraint(
                condition=Q(status__in=("Draft", "Finalized")),
                name="encounter_status_draft_or_finalized",
            ),
            # E-05: one open (Draft) encounter per patient at a time.
            models.UniqueConstraint(
                fields=["patient"],
                condition=Q(status="Draft"),
                name="one_open_encounter_per_patient",
            ),
            # One encounter per appointment: an appointment is one visit.
            models.UniqueConstraint(
                fields=["appointment"],
                condition=Q(appointment__isnull=False),
                name="one_encounter_per_appointment",
            ),
        ]
        indexes = [
            models.Index(fields=["patient", "encounter_datetime"]),
            models.Index(fields=["clinician", "encounter_datetime"]),
            models.Index(fields=["status"]),
        ]

    def __str__(self):
        return f"{self.patient.mrn} — {self.clinician} {self.encounter_datetime:%Y-%m-%d %H:%M} ({self.status})"


class EncounterNote(models.Model):
    """The structured notes of one encounter.

    A single "Clinical notes" text area in v1 (E-10) — one note row
    per encounter, created when notes are first saved. A draft's notes
    are editable by the author; a finalised encounter's notes change
    only via EncounterCorrection.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    encounter = models.OneToOneField(
        Encounter,
        on_delete=models.CASCADE,
        related_name="note",
    )
    content = models.TextField(help_text="Clinical notes (E-10).")
    author = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="encounter_notes",
    )
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    def __str__(self):
        return f"Notes for {self.encounter_id}"


class DiagnosisEntry(models.Model):
    """One clinical assessment attached to an encounter (E-03).

    Free text in v1, no code. Each entry is a separate row with its
    own author and timestamp; entries are never merged into one text
    block.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    encounter = models.ForeignKey(
        Encounter,
        on_delete=models.CASCADE,
        related_name="diagnoses",
    )
    diagnosis_text = models.TextField(help_text="Free-text diagnosis (E-03).")
    author = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="diagnosis_entries",
    )
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ["created_at"]

    def __str__(self):
        return f"{self.encounter_id}: {self.diagnosis_text[:40]}"


class EncounterCorrection(models.Model):
    """One traceable change to a finalised encounter (FR-012d).

    Append-only: the original value stays visible in the history, and
    the correction records field, old value, new value, author,
    timestamp, and a reason (required).
    """

    class Field(models.TextChoices):
        REASON_FOR_VISIT = "reason_for_visit", "Reason for visit"
        NOTES = "notes", "Clinical notes"
        DIAGNOSIS = "diagnosis", "Diagnosis entry"

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    encounter = models.ForeignKey(
        Encounter,
        on_delete=models.CASCADE,
        related_name="corrections",
    )
    field = models.CharField(max_length=20, choices=Field.choices)
    diagnosis_entry = models.ForeignKey(
        DiagnosisEntry,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="corrections",
        help_text="The corrected entry, for field=diagnosis.",
    )
    old_value = models.TextField()
    new_value = models.TextField()
    author = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="encounter_corrections",
    )
    reason = models.TextField(help_text="Reason for the correction (required).")
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ["created_at"]

    def __str__(self):
        return f"{self.encounter_id}: {self.field} corrected"
