"""Laboratory models (Spec 007, M6).

Business rules live in services.py, not here:

- One test per request (L-01); one request may have one or more
  results (a panel is one request with multiple result rows).
- Requests attach to a finalised encounter only, and always link
  patient + encounter (L-02); a request without an encounter is
  refused in the service layer.
- State machine (L-04): Requested → Collected → Received →
  In-progress → Completed; any of Requested / Collected / Received /
  In-progress → Cancelled. Completed is terminal (L-05). Transitions
  are enforced in the service layer and the status values by a
  database check constraint.
- Test name is free text in v1; there is no test catalog (L-08).
- Result value, unit, and reference range are all required at result
  entry (L-07); the reference range is entered per result by Lab
  staff (L-09).
- No separate result-approval step in v1 (L-10): the approval fields
  exist in the data model but stay unused — every result is
  "Not required".
- No out-of-range flagging in v1 (L-11); no turnaround/overdue rule
  (L-13).
- Corrections are traceable, never silent overwrites (FR-015c); any
  Lab staff member may correct a completed result with a reason
  (L-12).
- No hard delete of requests, results, or corrections, ever
  (FR-022); there is no lab delete endpoint.
"""

import uuid

from django.conf import settings
from django.db import models
from django.db.models import Q

from encounters.models import Encounter
from patients.models import Patient


class LabRequest(models.Model):
    """One laboratory test request, linked to a patient and a
    finalised encounter."""

    class Status(models.TextChoices):
        REQUESTED = "Requested", "Requested"
        COLLECTED = "Collected", "Collected"
        RECEIVED = "Received", "Received"
        IN_PROGRESS = "In-progress", "In-progress"
        COMPLETED = "Completed", "Completed"
        CANCELLED = "Cancelled", "Cancelled"

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    patient = models.ForeignKey(
        Patient,
        on_delete=models.PROTECT,
        related_name="lab_requests",
        help_text="Registered patient (Spec 001). The request's patient "
        "must agree with the encounter's patient.",
    )
    encounter = models.ForeignKey(
        Encounter,
        on_delete=models.PROTECT,
        related_name="lab_requests",
        help_text="The finalised encounter this request was ordered from "
        "(L-02). Required — there are no standalone requests in v1.",
    )
    requester = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.PROTECT,
        related_name="lab_requests_as_requester",
        help_text="The Doctor who ordered the test (L-03).",
    )
    test_name = models.CharField(
        max_length=255,
        help_text="Free text in v1; no test catalog yet (L-08).",
    )
    specimen_type = models.CharField(
        max_length=255,
        null=True,
        blank=True,
        help_text="Required at the Collected step (FR-014a); may be given "
        "at creation.",
    )
    collected_at = models.DateTimeField(
        null=True,
        blank=True,
        help_text="When the specimen was taken; never in the future.",
    )
    collected_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="lab_requests_collected",
        help_text="Lab staff member who collected the specimen.",
    )
    status = models.CharField(
        max_length=12, choices=Status.choices, default=Status.REQUESTED
    )
    created_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="lab_requests_created",
        help_text="Staff user who created the request (the requester).",
    )
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)
    cancelled_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="lab_requests_cancelled",
        help_text="Who cancelled the request (requesting Doctor or Lab "
        "staff).",
    )
    cancelled_at = models.DateTimeField(
        null=True, blank=True, help_text="Cancellation timestamp (L-05)."
    )
    cancellation_reason = models.TextField(
        blank=True,
        default="",
        help_text="Required when cancelling (L-05).",
    )

    class Meta:
        # FIFO queue discipline (services judgement call #8): the lab
        # works the oldest outstanding request first.
        ordering = ["created_at"]
        constraints = [
            models.CheckConstraint(
                condition=Q(
                    status__in=(
                        "Requested",
                        "Collected",
                        "Received",
                        "In-progress",
                        "Completed",
                        "Cancelled",
                    )
                ),
                name="lab_request_status_valid",
            ),
        ]
        indexes = [
            models.Index(fields=["patient", "created_at"]),
            models.Index(fields=["encounter", "created_at"]),
            models.Index(fields=["requester", "created_at"]),
            models.Index(fields=["status", "created_at"]),
        ]

    def __str__(self):
        return f"{self.patient.mrn} — {self.test_name} ({self.status})"


class LabResult(models.Model):
    """One result on a request. One request may have one or more
    results (L-01) — a panel is multiple result rows, not multiple
    requests."""

    class ApprovalStatus(models.TextChoices):
        PENDING = "Pending", "Pending"
        APPROVED = "Approved", "Approved"
        NOT_REQUIRED = "Not required", "Not required"

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    request = models.ForeignKey(
        LabRequest,
        on_delete=models.CASCADE,
        related_name="results",
        help_text="The request this result belongs to (required).",
    )
    value = models.TextField(
        help_text="Result value — numeric or textual, per the test (L-07)."
    )
    unit = models.CharField(
        max_length=100, help_text="Required at result entry (L-07)."
    )
    reference_range = models.CharField(
        max_length=255,
        help_text="Entered per result by Lab staff (L-07, L-09).",
    )
    author = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="lab_results",
        help_text="Lab staff member who entered the result.",
    )
    entered_at = models.DateTimeField(auto_now_add=True)
    approved_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="lab_results_approved",
        help_text="Unused in v1 — there is no approval step (L-10).",
    )
    approved_at = models.DateTimeField(
        null=True,
        blank=True,
        help_text="Unused in v1 — there is no approval step (L-10).",
    )
    approval_status = models.CharField(
        max_length=20,
        choices=ApprovalStatus.choices,
        default=ApprovalStatus.NOT_REQUIRED,
        help_text="In v1 every result is 'Not required' (L-10).",
    )
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        ordering = ["entered_at", "created_at"]

    def __str__(self):
        return f"{self.request_id}: {self.value} {self.unit}"


class LabResultCorrection(models.Model):
    """One traceable change to a completed result (FR-015c).

    Append-only: the original value stays visible in the history, and
    the correction records field, old value, new value, author,
    timestamp, and a reason (required). Any Lab staff member may
    correct a completed result (L-12).
    """

    class Field(models.TextChoices):
        VALUE = "value", "Result value"
        UNIT = "unit", "Unit"
        REFERENCE_RANGE = "reference_range", "Reference range"

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    result = models.ForeignKey(
        LabResult,
        on_delete=models.CASCADE,
        related_name="corrections",
    )
    field = models.CharField(max_length=20, choices=Field.choices)
    old_value = models.TextField()
    new_value = models.TextField()
    author = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="lab_result_corrections",
    )
    reason = models.TextField(help_text="Reason for the correction (required).")
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ["created_at"]

    def __str__(self):
        return f"{self.result_id}: {self.field} corrected"
