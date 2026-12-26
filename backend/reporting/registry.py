"""Report registry (Spec 009, M10-T03).

Each report is defined exactly once here: allowed roles, declared
filters, closed status/method/route enums, department-filter
capability, row allow-list and export columns. The dashboard, report
detail and CSV export all read these definitions through
``services`` so a figure cannot leak through one surface and be
denied on another (plan.md, FR-008).

Judgement calls recorded for the M10-T06 review (also in plan.md):
prescriptions date basis is ``created_at`` (Draft/Cancelled stay
visible; issued figure uses ``finalised_at``); lab-completed and
online-failed figures use ``updated_at`` proxies; default ranges are
today (dashboard) / 30d (reports, financial); sensitive-view audit set
is financial/payments/invoices/refunds; dashboard carries counts +
report links, never embedded patient rows.
"""

from dataclasses import dataclass, field

from accounts.models import Role
from appointments.models import Appointment
from billing.models import Invoice, PaymentMethod, Refund
from encounters.models import Encounter
from laboratory.models import LabRequest
from patients.models import Patient
from prescriptions.models import Prescription

ROUTES = ("cash", "online")


@dataclass(frozen=True)
class ReportDef:
    slug: str
    title: str
    description: str
    roles: tuple
    filters: tuple = ()
    status_enum: tuple = ()
    method_enum: tuple = ()
    route_enum: tuple = ()
    department_filter: bool = False
    row_fields: tuple = ()
    export_fields: tuple = ()
    # Roles for whom this report is aggregate-only (no rows at all).
    aggregate_only_roles: tuple = ()
    sensitive: bool = False


def _statuses(choices):
    return tuple(value for value, _label in choices)


_METHODS = _statuses(PaymentMethod.choices)

REPORTS = {
    "appointments": ReportDef(
        slug="appointments",
        title="Appointments",
        description="Appointments in the selected period, by status.",
        roles=(Role.ADMIN, Role.RECEPTIONIST, Role.DOCTOR, Role.NURSE),
        filters=("range", "status", "department"),
        status_enum=_statuses(Appointment.Status.choices),
        department_filter=True,
        row_fields=(
            "scheduled_start", "patient_name", "patient_mrn",
            "provider_name", "department_name", "visit_type_name", "status",
        ),
        export_fields=(
            "scheduled_start", "patient_name", "patient_mrn",
            "provider_name", "department_name", "visit_type_name", "status",
        ),
    ),
    "registrations": ReportDef(
        slug="registrations",
        title="Patient registrations",
        description="Patients registered in the selected period, by status.",
        roles=(Role.ADMIN, Role.RECEPTIONIST),
        filters=("range", "status"),
        status_enum=_statuses(Patient.Status.choices),
        row_fields=("created_at", "patient_name", "patient_mrn", "status"),
        export_fields=("created_at", "patient_name", "patient_mrn", "status"),
    ),
    "encounters": ReportDef(
        slug="encounters",
        title="Encounters",
        description="Encounters in the selected period, by status.",
        roles=(Role.ADMIN, Role.DOCTOR),
        filters=("range", "status", "department"),
        status_enum=_statuses(Encounter.Status.choices),
        department_filter=True,
        row_fields=("encounter_datetime", "patient_name", "patient_mrn", "status"),
        export_fields=("encounter_datetime", "patient_name", "patient_mrn", "status"),
        aggregate_only_roles=(Role.ADMIN,),
    ),
    "lab": ReportDef(
        slug="lab",
        title="Laboratory requests",
        description="Lab requests created in the selected period, by status.",
        roles=(Role.ADMIN, Role.LAB_TECHNICIAN, Role.DOCTOR),
        filters=("range", "status"),
        status_enum=_statuses(LabRequest.Status.choices),
        row_fields=("created_at", "patient_name", "patient_mrn", "test_name", "status"),
        export_fields=("created_at", "patient_name", "patient_mrn", "test_name", "status"),
    ),
    "prescriptions": ReportDef(
        slug="prescriptions",
        title="Prescriptions",
        description="Prescriptions created in the selected period, by status.",
        roles=(Role.ADMIN, Role.DOCTOR),
        filters=("range", "status"),
        status_enum=_statuses(Prescription.Status.choices),
        # Medication is on-screen Doctor-only; exports never carry
        # clinical content (FR-005).
        row_fields=(
            "created_at", "finalised_at", "patient_name", "patient_mrn",
            "medication_name", "status",
        ),
        export_fields=(
            "created_at", "finalised_at", "patient_name", "patient_mrn", "status",
        ),
        aggregate_only_roles=(Role.ADMIN,),
    ),
    "invoices": ReportDef(
        slug="invoices",
        title="Invoices",
        description="Invoices created in the selected period, by status.",
        roles=(Role.BILLING, Role.ADMIN),
        filters=("range", "status"),
        status_enum=_statuses(Invoice.Status.choices),
        row_fields=(
            "created_at", "invoice_number", "patient_name", "patient_mrn",
            "status", "total", "balance",
        ),
        export_fields=(
            "created_at", "invoice_number", "patient_name", "patient_mrn",
            "status", "total", "balance",
        ),
        sensitive=True,
    ),
    "payments": ReportDef(
        slug="payments",
        title="Payments",
        description="Payments received in the selected period, counter vs online.",
        roles=(Role.BILLING, Role.ADMIN),
        filters=("range", "method", "route"),
        method_enum=_METHODS,
        route_enum=ROUTES,
        row_fields=(
            "date", "receipt_reference", "invoice_number", "patient_name",
            "patient_mrn", "method", "route", "amount",
        ),
        export_fields=(
            "date", "receipt_reference", "invoice_number", "patient_name",
            "patient_mrn", "method", "route", "amount",
        ),
        sensitive=True,
    ),
    "refunds": ReportDef(
        slug="refunds",
        title="Refunds",
        description="Refunds processed in the selected period.",
        roles=(Role.BILLING, Role.ADMIN),
        filters=("range", "method"),
        method_enum=_METHODS,
        # Never reference or reason (plan.md registry table).
        row_fields=(
            "date", "invoice_number", "patient_name", "patient_mrn",
            "method", "amount",
        ),
        export_fields=(
            "date", "invoice_number", "patient_name", "patient_mrn",
            "method", "amount",
        ),
        sensitive=True,
    ),
    "financial": ReportDef(
        slug="financial",
        title="Financial summary",
        description="Collections, refunds and outstanding balances.",
        roles=(Role.BILLING, Role.ADMIN),
        filters=("range",),
        row_fields=(),
        export_fields=("metric", "value"),
        aggregate_only_roles=(Role.BILLING, Role.ADMIN),
        sensitive=True,
    ),
}

SENSITIVE_SLUGS = frozenset(s for s, d in REPORTS.items() if d.sensitive)
