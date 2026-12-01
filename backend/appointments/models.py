"""Appointment model (Spec 004, M4).

An appointment is a scheduled visit reservation — distinct from an
Encounter, which records the actual care (Spec 004 D-07). Business
rules live in services.py, not here:

- Statuses Scheduled / Arrived / Completed / Cancelled / No-show, with
  the transition table in Spec 004 D-01. Terminal states never move.
- Provider is always a named Doctor-role staff profile (D-13); there
  are no department-only appointments in v1. Department is derived
  from the provider (Spec 004 data fields).
- Start times align to fixed 30-minute slots (:00/:30, D-14);
  duration defaults to 30 minutes and is editable per appointment
  (D-09). ``scheduled_end`` is stored (start + duration) so the
  overlap check can run in the database.
- No hard delete of appointments, ever (D-04); cancellation is the
  controlled end state.
"""

import uuid
from datetime import timedelta

from django.conf import settings
from django.db import models

from organization.models import Department, StaffProfile, VisitType
from patients.models import Patient


class Appointment(models.Model):
    """A scheduled visit reservation for a registered patient."""

    class Status(models.TextChoices):
        SCHEDULED = "Scheduled", "Scheduled"
        ARRIVED = "Arrived", "Arrived"
        COMPLETED = "Completed", "Completed"
        CANCELLED = "Cancelled", "Cancelled"
        NO_SHOW = "No-show", "No-show"

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    patient = models.ForeignKey(
        Patient,
        on_delete=models.PROTECT,
        related_name="appointments",
        help_text="Registered patient (Spec 001). Appointments are never "
        "booked for an unregistered person (D-06).",
    )
    provider = models.ForeignKey(
        StaffProfile,
        on_delete=models.PROTECT,
        related_name="appointments",
        help_text="Named Doctor-role provider (D-13). No department-only "
        "appointments in v1.",
    )
    department = models.ForeignKey(
        Department,
        on_delete=models.PROTECT,
        related_name="appointments",
        help_text="Derived from the provider's department.",
    )
    visit_type = models.ForeignKey(
        VisitType,
        on_delete=models.PROTECT,
        related_name="appointments",
        help_text="Kind of visit. Visit types carry no duration in v1 (D-09).",
    )
    scheduled_start = models.DateTimeField(
        help_text="Start, aligned to a fixed 30-minute slot (:00/:30, D-14)."
    )
    scheduled_end = models.DateTimeField(
        editable=False,
        help_text="Start + duration. Stored so overlap checks run in the database.",
    )
    duration_minutes = models.PositiveSmallIntegerField(
        default=30,
        help_text="Default 30 minutes, editable per appointment (D-09).",
    )
    status = models.CharField(
        max_length=10, choices=Status.choices, default=Status.SCHEDULED
    )
    status_reason = models.TextField(
        blank=True,
        null=True,
        help_text="Reason for cancellation / no-show (mandatory then).",
    )
    notes = models.TextField(
        blank=True, help_text="Front-desk notes only — no clinical content."
    )
    arrived_at = models.DateTimeField(
        null=True, blank=True, help_text="Check-in timestamp (FR-008)."
    )
    created_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="appointments_created",
        help_text="Staff user who booked the appointment.",
    )
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        ordering = ["scheduled_start"]
        indexes = [
            models.Index(fields=["provider", "scheduled_start"]),
            models.Index(fields=["patient", "scheduled_start"]),
            models.Index(fields=["department", "scheduled_start"]),
            models.Index(fields=["status"]),
        ]

    def save(self, *args, **kwargs):
        # scheduled_end is derived, never typed by staff.
        if self.scheduled_start is not None and self.duration_minutes:
            self.scheduled_end = self.scheduled_start + timedelta(
                minutes=self.duration_minutes
            )
        super().save(*args, **kwargs)

    def __str__(self):
        return f"{self.patient.mrn} — {self.provider.staff_id} {self.scheduled_start:%Y-%m-%d %H:%M}"
