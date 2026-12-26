"""Per-report row allow-lists (DR-06).

Patient identifiers never exceed name + MRN, and only on
patient-level reports for authorised roles. ``national_id``, phone
and date of birth are never serialised; neither are clinical notes,
diagnoses, reasons, lab result values, or refund reference/reason.
Rows are built by explicit field extraction from the registry
allow-list, so a new model field can never leak by default.
"""

from decimal import Decimal

from django.utils import timezone


def _iso(value):
    if value is None:
        return None
    if hasattr(value, "isoformat"):
        if hasattr(value, "tzinfo") and value.tzinfo is not None:
            value = timezone.localtime(value)
        return value.isoformat()
    return value


def _money(value):
    return str(Decimal(value).quantize(Decimal("0.01")))


def _patient(obj):
    patient = obj.patient
    return patient.full_name, patient.mrn


def row_for(slug, obj):
    """Serialise one source record through its report allow-list."""
    if slug == "appointments":
        name, mrn = _patient(obj)
        return {
            "scheduled_start": _iso(obj.scheduled_start),
            "patient_name": name,
            "patient_mrn": mrn,
            "provider_name": obj.provider.full_name,
            "department_name": obj.department.name,
            "visit_type_name": obj.visit_type.name,
            "status": obj.status,
        }
    if slug == "registrations":
        return {
            "created_at": _iso(obj.created_at),
            "patient_name": obj.full_name,
            "patient_mrn": obj.mrn,
            "status": obj.status,
        }
    if slug == "encounters":
        name, mrn = _patient(obj)
        return {
            "encounter_datetime": _iso(obj.encounter_datetime),
            "patient_name": name,
            "patient_mrn": mrn,
            "status": obj.status,
        }
    if slug == "lab":
        name, mrn = _patient(obj)
        return {
            "created_at": _iso(obj.created_at),
            "patient_name": name,
            "patient_mrn": mrn,
            "test_name": obj.test_name,
            "status": obj.status,
        }
    if slug == "prescriptions":
        name, mrn = _patient(obj)
        return {
            "created_at": _iso(obj.created_at),
            "finalised_at": _iso(obj.finalised_at),
            "patient_name": name,
            "patient_mrn": mrn,
            "medication_name": obj.medication_name,
            "status": obj.status,
        }
    if slug == "invoices":
        name, mrn = _patient(obj)
        return {
            "created_at": _iso(obj.created_at),
            "invoice_number": obj.invoice_number,
            "patient_name": name,
            "patient_mrn": mrn,
            "status": obj.status,
            "total": _money(obj.total),
            "balance": _money(obj.balance),
        }
    if slug == "payments":
        name, mrn = _patient(obj.invoice)
        return {
            "date": _iso(obj.date),
            "receipt_reference": obj.receipt_reference,
            "invoice_number": obj.invoice.invoice_number,
            "patient_name": name,
            "patient_mrn": mrn,
            "method": obj.method,
            # Annotated by services.annotate_route (Exists OnlinePayment).
            "route": "online" if getattr(obj, "is_online", False) else "cash",
            "amount": _money(obj.amount),
        }
    if slug == "refunds":
        name, mrn = _patient(obj.invoice)
        return {
            "date": _iso(obj.date),
            "invoice_number": obj.invoice.invoice_number,
            "patient_name": name,
            "patient_mrn": mrn,
            "method": obj.method,
            "amount": _money(obj.amount),
        }
    raise ValueError(f"No row serializer for report {slug!r}")
