"""Reporting backend tests (Spec 009, M10-T03).

Covers tasks.md T03 verification: 7-role permission matrix,
scope isolation (rows and totals), reconciliation, money bucketing
(counter vs gateway same-method, SET_NULL recorder), period
boundaries Asia/Karachi, identifier ceiling (name+MRN only),
CSV export shape/cap/audit/no stored file, pagination, zero-count
breakdowns. Dates derive from the runtime clock, never hard-coded.

Run: backend/.venv/bin/python -m pytest reporting/tests/
"""

import itertools
from datetime import date, datetime, time, timedelta
from decimal import Decimal
from zoneinfo import ZoneInfo

import pytest
from django.contrib.auth import get_user_model
from django.core.management import call_command
from django.test import Client
from django.utils import timezone

from appointments.models import Appointment
from audit.models import AuditEvent
from billing.models import Invoice, Payment, Refund
from encounters.models import Encounter
from laboratory.models import LabRequest
from organization.models import Department, StaffProfile, VisitType
from patients.models import DuplicateCandidate, Patient
from payments.models import OnlinePayment
from prescriptions.models import Prescription

User = get_user_model()
PKT = ZoneInfo("Asia/Karachi")
_counter = itertools.count(1)

ALL_ROLES = (
    "admin", "doctor", "nurse", "receptionist",
    "lab_technician", "pharmacist", "billing",
)

# slug -> allowed roles (plan.md registry table)
ALLOWED = {
    "appointments": {"admin", "receptionist", "doctor", "nurse"},
    "registrations": {"admin", "receptionist"},
    "encounters": {"admin", "doctor"},
    "lab": {"admin", "lab_technician", "doctor"},
    "prescriptions": {"admin", "doctor"},
    "invoices": {"billing", "admin"},
    "payments": {"billing", "admin"},
    "refunds": {"billing", "admin"},
    "financial": {"billing", "admin"},
}


@pytest.fixture(autouse=True)
def _seed_role_groups():
    call_command("seed_roles")


def make_user(role, username=None):
    n = next(_counter)
    user = User.objects.create_user(
        username=username or f"{role}{n}", password="Str0ng!Passw0rd", role=role
    )
    user.assign_role(role)
    return user


def client_for(role, username=None):
    user = make_user(role, username)
    client = Client()
    client.force_login(user)
    client.user = user
    return client


def today():
    return timezone.localdate()


def pkt_dt(day, hour=10, minute=0, second=0):
    return datetime.combine(day, time(hour, minute, second), tzinfo=PKT)


def make_patient(name=None, status="Active", created_at=None):
    n = next(_counter)
    patient = Patient(
        full_name=name or f"Patient {n}",
        date_of_birth=date(1990, 1, 1),
        sex="Male",
        phone=f"+9230012345{n:02d}",
        status=status,
    )
    patient.set_national_id(f"35202{n:07d}1"[:13].ljust(13, "1"))
    patient.save()
    if created_at is not None:
        Patient.objects.filter(pk=patient.pk).update(created_at=created_at)
        patient.refresh_from_db()
    return patient


def make_department(code=None):
    n = next(_counter)
    return Department.objects.create(
        name=f"Dept {code or n}", code=code or f"D{n}"
    )


def make_profile(role="doctor", department=None, user=None, name=None):
    n = next(_counter)
    return StaffProfile.objects.create(
        full_name=name or f"Staff {n}",
        job_title="Consultant",
        department=department,
        role=role,
        user=user,
    )


def make_visit_type():
    return VisitType.objects.create(name=f"Visit {next(_counter)}")


def make_appointment(patient, provider, department, visit_type,
                     start=None, status="Scheduled", arrived_at=None):
    start = start or pkt_dt(today(), 9)
    return Appointment.objects.create(
        patient=patient, provider=provider, department=department,
        visit_type=visit_type, scheduled_start=start,
        scheduled_end=start + timedelta(minutes=30),
        status=status, arrived_at=arrived_at,
    )


def make_encounter(patient, clinician, when=None, status="Draft",
                   appointment=None, finalised_at=None):
    return Encounter.objects.create(
        patient=patient, clinician=clinician, appointment=appointment,
        encounter_datetime=when or pkt_dt(today(), 10),
        reason_for_visit="SECRET REASON", status=status,
        finalised_at=finalised_at,
    )


def make_lab(patient, encounter, requester, status="Requested",
             created_at=None, test_name="CBC"):
    lab = LabRequest.objects.create(
        patient=patient, encounter=encounter, requester=requester,
        test_name=test_name, status=status,
    )
    if created_at is not None:
        LabRequest.objects.filter(pk=lab.pk).update(created_at=created_at)
        lab.refresh_from_db()
    return lab


def make_prescription(patient, encounter, prescriber, status="Draft",
                      created_at=None, finalised_at=None,
                      medication="SECRET MEDICATION"):
    rx = Prescription.objects.create(
        patient=patient, encounter=encounter, prescriber=prescriber,
        medication_name=medication, status=status, finalised_at=finalised_at,
    )
    if created_at is not None:
        Prescription.objects.filter(pk=rx.pk).update(created_at=created_at)
        rx.refresh_from_db()
    return rx


def make_invoice(patient, total="1000.00", balance=None, status="Unpaid",
                 created_at=None, encounter=None):
    n = next(_counter)
    if encounter is None:
        # Invoice requires an appointment or encounter (Spec 008).
        encounter = make_encounter(patient, make_user("doctor"), status="Finalized")
    invoice = Invoice.objects.create(
        invoice_number=f"INV-2026-{n:06d}", patient=patient,
        encounter=encounter, status=status,
        subtotal=Decimal(total), discount_total=Decimal("0.00"),
        tax_total=Decimal("0.00"), total=Decimal(total),
        balance=Decimal(balance if balance is not None else total),
    )
    if created_at is not None:
        Invoice.objects.filter(pk=invoice.pk).update(created_at=created_at)
        invoice.refresh_from_db()
    return invoice


def make_payment(invoice, amount="500.00", method="Cash", pay_date=None,
                 recorded_by=None):
    n = next(_counter)
    return Payment.objects.create(
        invoice=invoice, amount=Decimal(amount), method=method,
        date=pay_date or today(), receipt_reference=f"RCPT-2026-{n:06d}",
        recorded_by=recorded_by,
    )


def make_online(invoice, payment=None, status="Paid", gateway="Easypaisa",
                amount="500.00", expires_at=None, updated_at=None):
    n = next(_counter)
    online = OnlinePayment.objects.create(
        gateway_reference=f"GW-{n}", invoice=invoice, payment=payment,
        amount=Decimal(amount), gateway=gateway, status=status,
        expires_at=expires_at or (timezone.now() + timedelta(hours=24)),
    )
    if updated_at is not None:
        OnlinePayment.objects.filter(pk=online.pk).update(updated_at=updated_at)
        online.refresh_from_db()
    return online


def make_refund(invoice, amount="1000.00", method="Cash", refund_date=None):
    n = next(_counter)
    return Refund.objects.create(
        invoice=invoice, amount=Decimal(amount), method=method,
        date=refund_date or today(), reference=f"REF-SECRET-{n}",
        reason="SECRET REFUND REASON",
    )


def get(client, path):
    return client.get(path)


# --- Permission matrix -------------------------------------------------------

@pytest.mark.django_db
@pytest.mark.parametrize("role", ALL_ROLES)
def test_dashboard_any_authenticated_role(role):
    resp = get(client_for(role), "/api/reports/dashboard/")
    assert resp.status_code == 200
    assert resp.json()["role"] == role
    assert "sections" in resp.json()


@pytest.mark.django_db
def test_unauthenticated_401_everywhere():
    client = Client()
    for path in (
        "/api/reports/dashboard/", "/api/reports/", "/api/reports/financial/",
        "/api/reports/appointments/", "/api/reports/payments/export/",
    ):
        assert client.get(path).status_code == 401, path


@pytest.mark.django_db
@pytest.mark.parametrize("slug", sorted(ALLOWED))
def test_report_detail_role_matrix(slug):
    for role in ALL_ROLES:
        resp = get(client_for(role), f"/api/reports/{slug}/")
        expected = 200 if role in ALLOWED[slug] else 403
        assert resp.status_code == expected, (slug, role, resp.content)
        if expected == 403:
            assert b"patient" not in resp.content.lower() or b"permission" in resp.content.lower()


@pytest.mark.django_db
@pytest.mark.parametrize("slug", sorted(ALLOWED))
def test_export_role_matrix(slug):
    for role in ALL_ROLES:
        resp = get(client_for(role), f"/api/reports/{slug}/export/")
        expected = 200 if role in ALLOWED[slug] else 403
        assert resp.status_code == expected, (slug, role)


@pytest.mark.django_db
def test_unknown_slug_404_detail_and_export():
    admin = client_for("admin")
    assert get(admin, "/api/reports/nope/").status_code == 404
    assert get(admin, "/api/reports/nope/export/").status_code == 404


@pytest.mark.django_db
def test_write_methods_405():
    admin = client_for("admin")
    for method in ("post", "put", "patch", "delete"):
        for path in ("/api/reports/dashboard/", "/api/reports/",
                     "/api/reports/appointments/", "/api/reports/financial/",
                     "/api/reports/payments/export/"):
            resp = getattr(admin, method)(path)
            assert resp.status_code == 405, (method, path)


@pytest.mark.django_db
def test_pharmacist_empty_dashboard_and_list():
    client = client_for("pharmacist")
    dash = get(client, "/api/reports/dashboard/").json()
    assert dash["sections"] == {}
    listing = get(client, "/api/reports/").json()
    assert listing["results"] == []


@pytest.mark.django_db
def test_report_list_role_filtered():
    doctor = get(client_for("doctor"), "/api/reports/").json()
    slugs = {r["slug"] for r in doctor["results"]}
    assert slugs == {"appointments", "encounters", "lab", "prescriptions"}
    billing = get(client_for("billing"), "/api/reports/").json()
    assert {r["slug"] for r in billing["results"]} == {
        "invoices", "payments", "refunds", "financial"
    }
    admin = get(client_for("admin"), "/api/reports/").json()
    assert len(admin["results"]) == 9


@pytest.mark.django_db
@pytest.mark.parametrize("role", ["doctor", "nurse", "receptionist",
                                  "lab_technician", "pharmacist"])
def test_money_absent_for_non_money_roles(role):
    dash = get(client_for(role), "/api/reports/dashboard/").json()
    assert "financial" not in dash["sections"]
    assert "collections" not in str(dash)


@pytest.mark.django_db
def test_money_present_for_billing_and_admin():
    for role in ("billing", "admin"):
        dash = get(client_for(role), "/api/reports/dashboard/").json()
        assert "financial" in dash["sections"]
        assert dash["sections"]["financial"]["currency"] == "PKR"


# --- Scope isolation ---------------------------------------------------------

def _doctor_setup():
    dept = make_department("OPD")
    visit = make_visit_type()
    doc_a = client_for("doctor")
    doc_b = client_for("doctor")
    profile_a = make_profile(department=dept, user=doc_a.user, name="Dr A")
    profile_b = make_profile(department=dept, user=doc_b.user, name="Dr B")
    patient = make_patient()
    return dept, visit, doc_a, doc_b, profile_a, profile_b, patient


@pytest.mark.django_db
def test_doctor_appointments_own_scope_rows_and_totals():
    dept, visit, doc_a, doc_b, pa, pb, patient = _doctor_setup()
    make_appointment(patient, pa, dept, visit)
    make_appointment(patient, pb, dept, visit, start=pkt_dt(today(), 11))
    make_appointment(patient, pb, dept, visit, start=pkt_dt(today(), 12))
    resp = get(doc_a, "/api/reports/appointments/?range=today").json()
    assert resp["totals"]["count"] == 1
    assert resp["count"] == 1
    assert resp["results"][0]["provider_name"] == "Dr A"


@pytest.mark.django_db
def test_doctor_unlinked_profile_empty_not_error():
    dept, visit, doc_a, doc_b, pa, pb, patient = _doctor_setup()
    make_appointment(patient, pa, dept, visit)
    unlinked = client_for("doctor")
    resp = get(unlinked, "/api/reports/appointments/?range=today")
    assert resp.status_code == 200
    assert resp.json()["totals"]["count"] == 0
    assert resp.json()["results"] == []


@pytest.mark.django_db
def test_doctor_encounters_lab_prescriptions_own_scope():
    dept, visit, doc_a, doc_b, pa, pb, patient = _doctor_setup()
    enc_a = make_encounter(patient, doc_a.user, status="Finalized")
    enc_b = make_encounter(make_patient(), doc_b.user, status="Finalized")
    make_lab(patient, enc_a, doc_a.user)
    make_lab(patient, enc_b, doc_b.user)
    make_lab(patient, enc_b, doc_b.user)
    make_prescription(patient, enc_a, doc_a.user)
    make_prescription(patient, enc_b, doc_b.user)
    for slug, expected in (("encounters", 1), ("lab", 1), ("prescriptions", 1)):
        resp = get(doc_a, f"/api/reports/{slug}/?range=today").json()
        assert resp["totals"]["count"] == expected, slug
        assert resp["count"] == expected, slug


@pytest.mark.django_db
def test_nurse_department_scope_and_department_param_400():
    dept_a, dept_b = make_department("AAA"), make_department("BBB")
    visit = make_visit_type()
    nurse = client_for("nurse")
    make_profile(role="nurse", department=dept_a, user=nurse.user)
    provider = make_profile(department=dept_a)
    patient = make_patient()
    make_appointment(patient, provider, dept_a, visit)
    make_appointment(patient, provider, dept_b, visit, start=pkt_dt(today(), 11))
    resp = get(nurse, "/api/reports/appointments/?range=today").json()
    assert resp["totals"]["count"] == 1
    assert resp["results"][0]["department_name"] == dept_a.name
    bad = get(nurse, f"/api/reports/appointments/?range=today&department={dept_b.pk}")
    assert bad.status_code == 400
    assert "department" in bad.json()


@pytest.mark.django_db
def test_nurse_no_profile_empty():
    dept = make_department("OPD")
    visit = make_visit_type()
    provider = make_profile(department=dept)
    make_appointment(make_patient(), provider, dept, visit)
    nurse = client_for("nurse")
    resp = get(nurse, "/api/reports/appointments/?range=today").json()
    assert resp["totals"]["count"] == 0
    dash = get(nurse, "/api/reports/dashboard/").json()
    assert dash["sections"]["appointments_today_by_status"]["count"] == 0


@pytest.mark.django_db
def test_admin_encounters_prescriptions_aggregate_only():
    dept, visit, doc_a, doc_b, pa, pb, patient = _doctor_setup()
    enc = make_encounter(patient, doc_a.user, status="Finalized")
    make_prescription(patient, enc, doc_a.user, status="Finalized")
    admin = client_for("admin")
    for slug in ("encounters", "prescriptions"):
        resp = get(admin, f"/api/reports/{slug}/?range=today")
        assert resp.status_code == 200
        body = resp.json()
        assert body["aggregate_only"] is True
        assert body["results"] == []
        assert body["totals"]["count"] == 1
        assert patient.full_name not in resp.content.decode()
        assert "SECRET" not in resp.content.decode()


@pytest.mark.django_db
def test_admin_lab_rows_no_result_values():
    dept, visit, doc_a, doc_b, pa, pb, patient = _doctor_setup()
    enc = make_encounter(patient, doc_a.user, status="Finalized")
    make_lab(patient, enc, doc_a.user, test_name="CBC")
    admin = client_for("admin")
    resp = get(admin, "/api/reports/lab/?range=today").json()
    assert resp["results"][0]["test_name"] == "CBC"
    assert set(resp["results"][0]) == {
        "created_at", "patient_name", "patient_mrn", "test_name", "status"
    }


# --- Reconciliation + totals -------------------------------------------------

@pytest.mark.django_db
def test_appointments_totals_reconcile_and_zero_breakdown():
    dept, visit, doc_a, doc_b, pa, pb, patient = _doctor_setup()
    make_appointment(patient, pa, dept, visit, status="Scheduled")
    make_appointment(patient, pa, dept, visit, status="Arrived",
                     start=pkt_dt(today(), 11))
    make_appointment(patient, pa, dept, visit, status="Arrived",
                     start=pkt_dt(today(), 12))
    admin = client_for("admin")
    resp = get(admin, "/api/reports/appointments/?range=today").json()
    assert resp["totals"]["count"] == Appointment.objects.count() == 3
    by_status = {r["status"]: r["count"] for r in resp["totals"]["by_status"]}
    assert by_status == {
        "Scheduled": 1, "Arrived": 2, "Completed": 0,
        "Cancelled": 0, "No-show": 0,
    }
    assert resp["totals"]["by_department"][0]["count"] == 3
    filtered = get(
        admin, "/api/reports/appointments/?range=today&status=Arrived"
    ).json()
    assert filtered["totals"]["count"] == 2
    assert filtered["count"] == 2


@pytest.mark.django_db
def test_registrations_report_and_status_filter():
    make_patient(status="Active")
    make_patient(status="Inactive")
    receptionist = client_for("receptionist")
    resp = get(receptionist, "/api/reports/registrations/?range=today").json()
    assert resp["totals"]["count"] == 2
    by_status = {r["status"]: r["count"] for r in resp["totals"]["by_status"]}
    assert by_status["Active"] == 1 and by_status["Merged"] == 0
    assert set(resp["results"][0]) == {
        "created_at", "patient_name", "patient_mrn", "status"
    }


@pytest.mark.django_db
def test_invoices_totals_outstanding_reconcile():
    patient = make_patient()
    make_invoice(patient, total="1000.00", balance="1000.00", status="Unpaid")
    make_invoice(patient, total="2000.00", balance="500.00",
                 status="Partially paid")
    make_invoice(patient, total="3000.00", balance="0.00", status="Paid")
    billing = client_for("billing")
    resp = get(billing, "/api/reports/invoices/?range=today").json()
    assert resp["totals"]["count"] == 3
    assert resp["totals"]["outstanding"] == "1500.00"
    by_status = {r["status"]: r for r in resp["totals"]["by_status"]}
    assert by_status["Paid"]["total"] == "3000.00"
    assert by_status["Voided"]["count"] == 0


@pytest.mark.django_db
def test_admin_department_filter_appointments_and_encounters():
    dept_a, dept_b = make_department("AAA"), make_department("BBB")
    visit = make_visit_type()
    doc = client_for("doctor")
    provider = make_profile(department=dept_a, user=doc.user)
    patient = make_patient()
    appt_a = make_appointment(patient, provider, dept_a, visit)
    make_appointment(patient, provider, dept_b, visit, start=pkt_dt(today(), 11))
    make_encounter(patient, doc.user, appointment=appt_a)
    make_encounter(make_patient(), doc.user, appointment=None)  # walk-in
    admin = client_for("admin")
    resp = get(
        admin, f"/api/reports/appointments/?range=today&department={dept_a.pk}"
    ).json()
    assert resp["totals"]["count"] == 1
    resp = get(
        admin, f"/api/reports/encounters/?range=today&department={dept_a.pk}"
    ).json()
    assert resp["totals"]["count"] == 1  # walk-in excluded when filter set
    unknown = get(admin, "/api/reports/appointments/?department=999999")
    assert unknown.status_code == 400
    assert "department" in unknown.json()


# --- Money bucketing -----------------------------------------------------------

@pytest.mark.django_db
def test_money_bucketing_counter_vs_gateway_same_method():
    patient = make_patient()
    invoice = make_invoice(patient, total="5000.00", balance="0.00", status="Paid")
    billing = client_for("billing")
    # Counter Easypaisa (manual) vs gateway Easypaisa (online).
    make_payment(invoice, "1000.00", method="Easypaisa",
                 recorded_by=billing.user)
    gateway_payment = make_payment(invoice, "2000.00", method="Easypaisa",
                                   recorded_by=None)
    make_online(invoice, payment=gateway_payment, gateway="Easypaisa",
                amount="2000.00")
    # Counter Card/JazzCash/Bank Transfer/Cash all cash bucket.
    make_payment(invoice, "500.00", method="Card", recorded_by=billing.user)
    make_payment(invoice, "250.00", method="Cash", recorded_by=billing.user)

    fin = get(billing, "/api/reports/financial/?range=today").json()
    assert fin["collections_cash"] == "1750.00"
    assert fin["collections_online"] == "2000.00"
    assert fin["collections_total"] == "3750.00"
    by_method = {r["method"]: r["total"] for r in fin["collections_by_method"]}
    assert by_method["Easypaisa"] == "3000.00"
    assert by_method["Cash"] == "250.00"

    payments = get(billing, "/api/reports/payments/?range=today").json()
    assert payments["totals"]["total"] == "3750.00"
    routes = {r["route"]: r["total"] for r in payments["totals"]["by_route"]}
    assert routes == {"cash": "1750.00", "online": "2000.00"}
    online_only = get(
        billing, "/api/reports/payments/?range=today&route=online"
    ).json()
    assert online_only["count"] == 1
    assert online_only["results"][0]["route"] == "online"
    cash_only = get(billing, "/api/reports/payments/?range=today&route=cash").json()
    assert cash_only["count"] == 3


@pytest.mark.django_db
def test_manual_payment_recorder_deleted_stays_cash():
    patient = make_patient()
    invoice = make_invoice(patient, status="Paid", balance="0.00")
    recorder = make_user("billing")
    make_payment(invoice, "700.00", method="JazzCash", recorded_by=recorder)
    recorder.delete()  # SET_NULL
    assert Payment.objects.get().recorded_by is None
    billing = client_for("billing")
    fin = get(billing, "/api/reports/financial/?range=today").json()
    assert fin["collections_cash"] == "700.00"
    assert fin["collections_online"] == "0.00"


@pytest.mark.django_db
def test_refunds_separate_never_netted():
    patient = make_patient()
    invoice = make_invoice(patient, total="1000.00", balance="0.00",
                           status="Refunded")
    make_payment(invoice, "1000.00", method="Cash")
    make_refund(invoice, "1000.00", method="Cash")
    billing = client_for("billing")
    fin = get(billing, "/api/reports/financial/?range=today").json()
    assert fin["collections_total"] == "1000.00"
    assert fin["refunds_total"] == "1000.00"
    assert fin["refunds_count"] == 1
    refunds = get(billing, "/api/reports/refunds/?range=today")
    assert refunds.json()["totals"]["total"] == "1000.00"
    assert "SECRET" not in refunds.content.decode()
    assert set(refunds.json()["results"][0]) == {
        "date", "invoice_number", "patient_name", "patient_mrn",
        "method", "amount",
    }


@pytest.mark.django_db
def test_failed_pending_excluded_from_collections():
    patient = make_patient()
    invoice = make_invoice(patient)
    make_online(invoice, status="Failed", updated_at=pkt_dt(today(), 12))
    make_online(make_invoice(patient), status="Initiated",
                expires_at=timezone.now() + timedelta(hours=2))
    make_online(make_invoice(patient), status="Initiated",
                expires_at=timezone.now() - timedelta(hours=2))
    billing = client_for("billing")
    fin = get(billing, "/api/reports/financial/?range=today").json()
    assert fin["collections_total"] == "0.00"
    assert fin["online_failed_in_period"] == 1
    assert fin["online_pending_now"] == 1
    # Reporting never mutates lazy-expiry state.
    assert OnlinePayment.objects.filter(status="Initiated").count() == 2


@pytest.mark.django_db
def test_outstanding_snapshot_unaffected_by_period():
    patient = make_patient()
    old = pkt_dt(today() - timedelta(days=90), 10)
    make_invoice(patient, total="4000.00", balance="4000.00",
                 status="Unpaid", created_at=old)
    billing = client_for("billing")
    fin = get(billing, "/api/reports/financial/?range=today").json()
    assert fin["outstanding_now"] == "4000.00"
    assert "as_of" in fin
    by_status = {r["status"]: r for r in fin["invoices_by_status_now"]}
    assert by_status["Unpaid"]["balance"] == "4000.00"


# --- Period resolution ---------------------------------------------------------

@pytest.mark.django_db
def test_period_presets_echoed():
    admin = client_for("admin")
    dash = get(admin, "/api/reports/dashboard/").json()
    assert dash["period"]["range"] == "today"
    assert dash["period"]["date_from"] == today().isoformat()
    assert dash["period"]["timezone"] == "Asia/Karachi"
    resp = get(admin, "/api/reports/registrations/?range=7d").json()
    assert resp["period"]["date_from"] == (today() - timedelta(days=6)).isoformat()
    assert resp["period"]["date_to"] == today().isoformat()
    resp = get(admin, "/api/reports/registrations/").json()
    assert resp["period"]["range"] == "30d"
    assert resp["period"]["date_from"] == (today() - timedelta(days=29)).isoformat()


@pytest.mark.django_db
def test_period_custom_inclusive_and_validation():
    admin = client_for("admin")
    day = today() - timedelta(days=3)
    make_patient(created_at=pkt_dt(day, 23, 59, 59))
    make_patient(created_at=pkt_dt(day + timedelta(days=1), 0, 0, 0))
    resp = get(
        admin,
        f"/api/reports/registrations/?range=custom"
        f"&date_from={day.isoformat()}&date_to={day.isoformat()}",
    ).json()
    assert resp["totals"]["count"] == 1
    for path, field in (
        ("/api/reports/registrations/?range=custom", "date_from"),
        ("/api/reports/registrations/?range=custom&date_from=2026-01-02"
         "&date_to=2026-01-01", "date_to"),
        ("/api/reports/registrations/?range=custom&date_from=2020-01-01"
         "&date_to=2026-01-01", "date_to"),
        ("/api/reports/registrations/?range=bogus", "range"),
        ("/api/reports/registrations/?range=custom&date_from=nope"
         "&date_to=2026-01-01", "date_from"),
    ):
        resp = get(admin, path)
        assert resp.status_code == 400, path
        assert field in resp.json(), path


@pytest.mark.django_db
def test_datetime_boundary_pkt_midnight():
    dept, visit, doc_a, doc_b, pa, pb, patient = _doctor_setup()
    make_appointment(patient, pa, dept, visit,
                     start=pkt_dt(today(), 23, 59, 59))
    make_appointment(patient, pa, dept, visit,
                     start=pkt_dt(today() + timedelta(days=1), 0, 0, 0))
    admin = client_for("admin")
    resp = get(admin, "/api/reports/appointments/?range=today").json()
    assert resp["totals"]["count"] == 1


@pytest.mark.django_db
def test_datefield_boundary_payments():
    patient = make_patient()
    invoice = make_invoice(patient, status="Paid", balance="0.00")
    make_payment(invoice, "100.00", pay_date=today())
    make_payment(invoice, "200.00", pay_date=today() - timedelta(days=1))
    billing = client_for("billing")
    resp = get(billing, "/api/reports/payments/?range=today").json()
    assert resp["totals"]["total"] == "100.00"
    resp = get(billing, "/api/reports/payments/?range=7d").json()
    assert resp["totals"]["total"] == "300.00"


@pytest.mark.django_db
def test_filter_validation_400s():
    billing = client_for("billing")
    admin = client_for("admin")
    cases = (
        (admin, "/api/reports/appointments/?status=Bogus", "status"),
        (admin, "/api/reports/registrations/?method=Cash", "method"),
        (billing, "/api/reports/payments/?method=Bogus", "method"),
        (billing, "/api/reports/payments/?route=bogus", "route"),
        (billing, "/api/reports/refunds/?route=cash", "route"),
        (billing, "/api/reports/invoices/?department=1", "department"),
        (admin, "/api/reports/lab/?department=1", "department"),
    )
    for client, path, field in cases:
        resp = get(client, path)
        assert resp.status_code == 400, path
        assert field in resp.json(), path


# --- Dashboard composition -----------------------------------------------------

@pytest.mark.django_db
def test_dashboard_admin_sections():
    dash = get(client_for("admin"), "/api/reports/dashboard/").json()
    assert set(dash["sections"]) == {
        "appointments_today_by_status", "registrations_in_period",
        "encounters_in_period_by_status", "lab_pending_now",
        "lab_completed_in_period", "prescriptions_issued_in_period",
        "invoices_by_status_now", "financial",
    }


@pytest.mark.django_db
def test_dashboard_receptionist_sections_and_counts():
    dept, visit, doc_a, doc_b, pa, pb, patient = _doctor_setup()
    make_appointment(patient, pa, dept, visit, status="Arrived",
                     arrived_at=pkt_dt(today(), 9, 30))
    DuplicateCandidate.objects.create(
        candidate_patient=patient, new_registration_data={},
        matched_on="phone", is_blocking=False, decision="pending",
    )
    dash = get(client_for("receptionist"), "/api/reports/dashboard/").json()
    assert set(dash["sections"]) == {
        "appointments_today_by_status", "check_ins_today",
        "duplicate_reviews_pending_now",
    }
    assert dash["sections"]["check_ins_today"]["count"] == 1
    assert dash["sections"]["duplicate_reviews_pending_now"]["count"] == 1


@pytest.mark.django_db
def test_dashboard_doctor_lab_billing_sections():
    doctor = get(client_for("doctor"), "/api/reports/dashboard/").json()
    assert set(doctor["sections"]) == {
        "my_appointments_today_by_status",
        "my_encounters_in_period_by_status",
        "my_draft_encounters_now", "my_lab_pending_now",
    }
    lab = get(client_for("lab_technician"), "/api/reports/dashboard/").json()
    assert set(lab["sections"]) == {
        "lab_queue_now_by_status", "lab_completed_in_period"
    }
    billing = get(client_for("billing"), "/api/reports/dashboard/").json()
    assert set(billing["sections"]) == {
        "invoices_by_status_now", "unpaid_or_partial_now", "financial"
    }


@pytest.mark.django_db
def test_dashboard_figure_matches_report():
    dept, visit, doc_a, doc_b, pa, pb, patient = _doctor_setup()
    make_appointment(patient, pa, dept, visit)
    make_appointment(patient, pa, dept, visit, start=pkt_dt(today(), 11))
    admin = client_for("admin")
    dash = get(admin, "/api/reports/dashboard/?range=today").json()
    report = get(admin, "/api/reports/appointments/?range=today").json()
    assert (
        dash["sections"]["appointments_today_by_status"]["count"]
        == report["totals"]["count"] == 2
    )


# --- Identifiers -----------------------------------------------------------------

@pytest.mark.django_db
def test_no_sensitive_identifiers_anywhere():
    dept, visit, doc_a, doc_b, pa, pb, patient = _doctor_setup()
    enc = make_encounter(patient, doc_a.user, status="Finalized")
    make_lab(patient, enc, doc_a.user)
    make_prescription(patient, enc, doc_a.user, status="Finalized",
                      finalised_at=pkt_dt(today(), 12))
    invoice = make_invoice(patient, status="Paid", balance="0.00")
    make_payment(invoice, "100.00")
    admin = client_for("admin")
    billing = client_for("billing")
    bodies = []
    for slug in ("appointments", "registrations", "encounters", "lab",
                 "prescriptions", "invoices", "payments", "financial"):
        client = billing if slug in ("invoices", "payments", "financial") else admin
        bodies.append(get(client, f"/api/reports/{slug}/?range=today").content.decode())
        bodies.append(get(client, f"/api/reports/{slug}/export/?range=today").content.decode())
    bodies.append(get(admin, "/api/reports/dashboard/").content.decode())
    joined = "\n".join(bodies)
    assert "national_id" not in joined
    assert patient.phone not in joined
    assert "1990-01-01" not in joined
    assert "SECRET" not in joined
    assert patient.mrn in joined  # name+MRN ceiling is present


@pytest.mark.django_db
def test_prescriptions_export_excludes_medication_screen_includes():
    dept, visit, doc_a, doc_b, pa, pb, patient = _doctor_setup()
    enc = make_encounter(patient, doc_a.user, status="Finalized")
    make_prescription(patient, enc, doc_a.user, medication="Amoxicillin")
    screen = get(doc_a, "/api/reports/prescriptions/?range=today")
    assert "Amoxicillin" in screen.content.decode()
    export = get(doc_a, "/api/reports/prescriptions/export/?range=today")
    assert "Amoxicillin" not in export.content.decode()
    assert "medication_name" not in export.content.decode()


# --- CSV export --------------------------------------------------------------------

@pytest.mark.django_db
def test_csv_shape_bom_preamble_filename():
    make_patient(name="Ayesha Khan")
    admin = client_for("admin")
    resp = get(admin, "/api/reports/registrations/export/?range=today")
    assert resp.status_code == 200
    assert resp["Content-Type"].startswith("text/csv")
    assert "medicore-registrations-" in resp["Content-Disposition"]
    assert resp.content.startswith(b"\xef\xbb\xbf")
    text = resp.content.decode("utf-8-sig")
    lines = text.splitlines()
    assert lines[0].startswith("# MediCore report:")
    assert lines[1].startswith("# Generated:")
    assert lines[2] == "created_at,patient_name,patient_mrn,status"
    assert "Ayesha Khan" in text


@pytest.mark.django_db
def test_csv_formula_injection_guard():
    make_patient(name="=2+5+cmd")
    make_patient(name="@SUM(A1:A9)")
    admin = client_for("admin")
    text = get(
        admin, "/api/reports/registrations/export/?range=today"
    ).content.decode("utf-8-sig")
    assert "'=2+5+cmd" in text
    assert "'@SUM(A1:A9)" in text


@pytest.mark.django_db
def test_csv_aggregate_export_no_identifiers():
    dept, visit, doc_a, doc_b, pa, pb, patient = _doctor_setup()
    make_encounter(patient, doc_a.user, status="Finalized")
    admin = client_for("admin")
    text = get(
        admin, "/api/reports/encounters/export/?range=today"
    ).content.decode("utf-8-sig")
    assert "status,count" in text
    assert patient.full_name not in text
    assert patient.mrn not in text


@pytest.mark.django_db
def test_csv_financial_metric_value():
    patient = make_patient()
    invoice = make_invoice(patient, status="Paid", balance="0.00")
    make_payment(invoice, "300.00", method="Cash")
    billing = client_for("billing")
    text = get(
        billing, "/api/reports/financial/export/?range=today"
    ).content.decode("utf-8-sig")
    assert "metric,value" in text
    assert "collections_cash,300.00" in text
    assert patient.full_name not in text


@pytest.mark.django_db
def test_export_cap_refusal(monkeypatch):
    from reporting import services

    monkeypatch.setattr(services, "EXPORT_CAP", 2)
    for _ in range(3):
        make_patient()
    admin = client_for("admin")
    resp = get(admin, "/api/reports/registrations/export/?range=today")
    assert resp.status_code == 400
    assert "narrow" in str(resp.json()).lower()


@pytest.mark.django_db
def test_export_audit_success_and_denied():
    make_patient()
    admin = client_for("admin")
    get(admin, "/api/reports/registrations/export/?range=today")
    event = AuditEvent.objects.get(action="report.export", outcome="success")
    assert event.target_type == "Report"
    assert event.target_id == "registrations"
    assert event.metadata["row_count"] == 1
    assert event.metadata["format"] == "csv"
    assert "patient" not in str(event.metadata).lower()

    doctor = client_for("doctor")
    resp = get(doctor, "/api/reports/payments/export/")
    assert resp.status_code == 403
    denied = AuditEvent.objects.get(action="report.export", outcome="failure")
    assert denied.metadata == {"slug": "payments"}


@pytest.mark.django_db
def test_sensitive_view_audit_operational_not():
    billing = client_for("billing")
    get(billing, "/api/reports/financial/?range=today")
    get(billing, "/api/reports/invoices/?range=today")
    admin = client_for("admin")
    get(admin, "/api/reports/appointments/?range=today")
    get(admin, "/api/reports/dashboard/")
    views = AuditEvent.objects.filter(action="report.view")
    assert {e.target_id for e in views} == {"financial", "invoices"}


@pytest.mark.django_db
def test_export_no_file_created(tmp_path, monkeypatch, settings):
    monkeypatch.chdir(tmp_path)
    settings.MEDIA_ROOT = str(tmp_path / "media")
    make_patient()
    admin = client_for("admin")
    resp = get(admin, "/api/reports/registrations/export/?range=today")
    assert resp.status_code == 200
    assert list(tmp_path.rglob("*.csv")) == []


# --- Pagination / ordering / empty ----------------------------------------------

@pytest.mark.django_db
def test_pagination_and_ordering():
    for _ in range(25):
        make_patient()
    admin = client_for("admin")
    resp = get(admin, "/api/reports/registrations/?range=today").json()
    assert resp["count"] == 25
    assert len(resp["results"]) == 20
    assert resp["next"] is not None
    page2 = get(admin, "/api/reports/registrations/?range=today&page=2").json()
    assert len(page2["results"]) == 5
    capped = get(
        admin, "/api/reports/registrations/?range=today&page_size=500"
    ).json()
    assert len(capped["results"]) == 25


@pytest.mark.django_db
def test_empty_scope_explicit_zeros():
    admin = client_for("admin")
    resp = get(admin, "/api/reports/appointments/?range=today")
    assert resp.status_code == 200
    body = resp.json()
    assert body["totals"]["count"] == 0
    assert body["results"] == []
    assert all(r["count"] == 0 for r in body["totals"]["by_status"])


@pytest.mark.django_db
def test_prescriptions_issued_figure():
    dept, visit, doc_a, doc_b, pa, pb, patient = _doctor_setup()
    enc = make_encounter(patient, doc_a.user, status="Finalized")
    make_prescription(patient, enc, doc_a.user, status="Finalized",
                      finalised_at=pkt_dt(today(), 12))
    make_prescription(patient, enc, doc_a.user, status="Draft")
    resp = get(doc_a, "/api/reports/prescriptions/?range=today").json()
    assert resp["totals"]["count"] == 2
    assert resp["totals"]["issued_in_period"] == 1
