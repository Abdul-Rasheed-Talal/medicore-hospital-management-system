"""Seed synthetic demo data (Spec 011 VR-03, M11-T03).

Creates exactly one user per role (7), hospital setup, synthetic
patients and one complete journey (registration -> appointment ->
encounter -> lab -> prescription -> invoice -> payment), with dates
relative to the run day so dashboards are non-empty whenever the
demo runs. All data is synthetic; never seed real patient records.

Safety rules (plan.md seed design):
- Refuses a non-empty database (any existing user or patient) with a
  clear message. It never duplicates or overwrites existing records.
  To reset a demo: flush/drop the database, migrate, re-run.
- Passwords are read from the MEDICORE_DEMO_PASSWORD environment
  variable or the --password argument at runtime, validated against
  the password policy, and printed once to the operator. They are
  never defaulted in code and never committed. Demo credentials
  belong in the operator's run sheet only.
- --volume N additionally creates N synthetic patients with
  appointments (for the VR-06 performance check), same refusal rule.

Usage:
    MEDICORE_DEMO_PASSWORD=... python manage.py seed_demo_data
    MEDICORE_DEMO_PASSWORD=... python manage.py seed_demo_data --volume 1500
"""

import os
from datetime import date, datetime, time, timedelta
from decimal import Decimal
from zoneinfo import ZoneInfo

from django.contrib.auth import get_user_model
from django.contrib.auth.password_validation import validate_password
from django.core.exceptions import ValidationError
from django.core.management import call_command
from django.core.management.base import BaseCommand, CommandError
from django.db import transaction
from django.utils import timezone

from accounts.models import Role
from appointments.models import Appointment
from billing.models import BillingSequence, Invoice, InvoiceLineItem, Payment
from encounters.models import DiagnosisEntry, Encounter, EncounterNote
from laboratory.models import LabRequest, LabResult
from organization.models import (
    Department,
    Service,
    ServiceCategory,
    StaffProfile,
    VisitType,
)
from patients.models import Patient
from prescriptions.models import Prescription

PKT = ZoneInfo("Asia/Karachi")

# (role, username, display name, job title)
DEMO_STAFF = [
    (Role.ADMIN, "demo_admin", "Demo Admin", "System Administrator"),
    (Role.DOCTOR, "demo_doctor", "Demo Doctor", "Consultant Physician"),
    (Role.NURSE, "demo_nurse", "Demo Nurse", "Staff Nurse"),
    (Role.RECEPTIONIST, "demo_receptionist", "Demo Receptionist", "Receptionist"),
    (Role.LAB_TECHNICIAN, "demo_lab", "Demo Lab Technician", "Lab Technician"),
    (Role.PHARMACIST, "demo_pharmacist", "Demo Pharmacist", "Pharmacist"),
    (Role.BILLING, "demo_billing", "Demo Billing Officer", "Billing Officer"),
]


def _pkt(day, hour, minute=0):
    return datetime.combine(day, time(hour, minute), tzinfo=PKT)


class Command(BaseCommand):
    help = "Seed synthetic demo data (7 role users + full journey). Refuses non-empty DB."

    def add_arguments(self, parser):
        parser.add_argument(
            "--password",
            default=None,
            help="Demo password for all seeded users. Prefer the "
            "MEDICORE_DEMO_PASSWORD environment variable.",
        )
        parser.add_argument(
            "--volume",
            type=int,
            default=0,
            help="Extra synthetic patients+appointments for perf checks.",
        )

    def handle(self, *args, **options):
        User = get_user_model()
        if User.objects.exists() or Patient.objects.exists():
            raise CommandError(
                "Database is not empty (existing users or patients). "
                "seed_demo_data refuses to run so it can never duplicate "
                "or overwrite records. Reset first: flush/drop the "
                "database, run migrate, then re-run seed_demo_data."
            )
        password = options["password"] or os.environ.get("MEDICORE_DEMO_PASSWORD")
        if not password:
            raise CommandError(
                "No demo password supplied. Set MEDICORE_DEMO_PASSWORD "
                "or pass --password. Passwords are never defaulted in code."
            )
        try:
            validate_password(password)
        except ValidationError as exc:
            raise CommandError(
                "Demo password does not satisfy the password policy: "
                + "; ".join(exc.messages)
            )
        volume = options["volume"]
        if volume < 0:
            raise CommandError("--volume must be zero or positive.")

        with transaction.atomic():
            summary = self._seed(password, volume)

        self.stdout.write(self.style.SUCCESS("Seeded synthetic demo data:"))
        for line in summary:
            self.stdout.write(f"  {line}")
        self.stdout.write(
            "Demo logins (password as supplied, shown once — record in "
            "the run sheet, never commit):"
        )
        for _role, username, _name, _title in DEMO_STAFF:
            self.stdout.write(f"  {username} / {password}")

    def _seed(self, password, volume):
        User = get_user_model()
        import io

        call_command("seed_roles", stdout=io.StringIO())
        today = timezone.localdate()

        department = Department.objects.create(
            name="General Medicine", code="GEN-MED",
            description="Synthetic demo department.",
        )
        lab_department = Department.objects.create(
            name="Laboratory", code="LAB",
            description="Synthetic demo department.",
        )
        visit_type = VisitType.objects.create(name="OPD Consultation")
        category = ServiceCategory.objects.create(name="Consultation")
        consult = Service.objects.create(
            name="General consultation", code="CONS-GEN",
            price=Decimal("1500.00"), category=category,
            department=department,
        )
        lab_service = Service.objects.create(
            name="Complete blood count", code="LAB-CBC",
            price=Decimal("800.00"), category=category,
            department=lab_department,
        )

        users = {}
        profiles = {}
        for role, username, name, title in DEMO_STAFF:
            user = User.objects.create_user(
                username=username,
                email=f"{username}@demo.invalid",
                password=password,
                role=role.value,
                first_name=name.split()[0],
                last_name=" ".join(name.split()[1:]),
                is_staff=role == Role.ADMIN,
                must_change_password=False,
            )
            user.assign_role(role)
            users[role.value] = user
            dept = lab_department if role == Role.LAB_TECHNICIAN else department
            profiles[role.value] = StaffProfile.objects.create(
                full_name=name, job_title=title, department=dept,
                role=role.value, user=user,
            )

        receptionist = users[Role.RECEPTIONIST.value]
        doctor = users[Role.DOCTOR.value]
        lab_tech = users[Role.LAB_TECHNICIAN.value]
        billing = users[Role.BILLING.value]

        # --- Synthetic patients (invented national IDs) ---
        patient_specs = [
            ("Demo Patient One", date(1990, 5, 12), "Female", "3520200000001"),
            ("Demo Patient Two", date(1985, 9, 3), "Male", "3520200000002"),
            ("Demo Patient Three", date(2001, 1, 20), "Female", "3520200000003"),
        ]
        patients = []
        for i, (name, dob, sex, nid) in enumerate(patient_specs, start=1):
            patient = Patient(
                full_name=name, date_of_birth=dob, sex=sex,
                phone=f"+92300000000{i}", created_by=receptionist,
            )
            patient.set_national_id(nid)
            patient.save()
            patients.append(patient)
        journey_patient = patients[0]

        # --- Complete journey, relative to today ---
        appointment = Appointment.objects.create(
            patient=journey_patient,
            provider=profiles[Role.DOCTOR.value],
            department=department, visit_type=visit_type,
            scheduled_start=_pkt(today, 9), scheduled_end=_pkt(today, 9, 30),
            duration_minutes=30, status=Appointment.Status.COMPLETED,
            arrived_at=_pkt(today, 8, 55), created_by=receptionist,
            notes="Synthetic demo appointment.",
        )
        # Upcoming appointment so reception/doctor queues are non-empty.
        Appointment.objects.create(
            patient=patients[1],
            provider=profiles[Role.DOCTOR.value],
            department=department, visit_type=visit_type,
            scheduled_start=_pkt(today + timedelta(days=1), 10),
            scheduled_end=_pkt(today + timedelta(days=1), 10, 30),
            duration_minutes=30, status=Appointment.Status.SCHEDULED,
            created_by=receptionist, notes="Synthetic demo appointment.",
        )

        encounter = Encounter.objects.create(
            patient=journey_patient, appointment=appointment,
            clinician=doctor, encounter_datetime=_pkt(today, 9, 10),
            reason_for_visit="Synthetic demo visit: routine check-up.",
            status=Encounter.Status.FINALIZED, created_by=doctor,
            finalised_by=doctor, finalised_at=_pkt(today, 9, 40),
        )
        EncounterNote.objects.create(
            encounter=encounter, author=doctor,
            content="Synthetic demo note: patient stable, routine review.",
        )
        DiagnosisEntry.objects.create(
            encounter=encounter, author=doctor,
            diagnosis_text="Synthetic demo diagnosis: general check-up.",
        )

        lab = LabRequest.objects.create(
            patient=journey_patient, encounter=encounter, requester=doctor,
            test_name="Complete blood count", specimen_type="Blood",
            collected_at=_pkt(today, 9, 20), collected_by=lab_tech,
            status=LabRequest.Status.COMPLETED, created_by=doctor,
        )
        LabResult.objects.create(
            request=lab, value="13.5", unit="g/dL",
            reference_range="12.0-15.5", author=lab_tech,
        )
        # Pending lab so the lab queue is non-empty.
        LabRequest.objects.create(
            patient=patients[1], encounter=encounter, requester=doctor,
            test_name="Fasting blood sugar", specimen_type="Blood",
            status=LabRequest.Status.REQUESTED, created_by=doctor,
        )

        Prescription.objects.create(
            encounter=encounter, patient=journey_patient, prescriber=doctor,
            medication_name="Paracetamol", strength="500 mg",
            dosage="1 tablet", route="Oral", frequency="twice daily",
            duration="3 days", instructions="Synthetic demo prescription.",
            status=Prescription.Status.FINALIZED, created_by=doctor,
            finalised_by=doctor, finalised_at=_pkt(today, 9, 45),
        )

        total = consult.price + lab_service.price
        invoice = Invoice.objects.create(
            invoice_number=self._next_number(BillingSequence.Kind.INVOICE, "INV"),
            patient=journey_patient, appointment=appointment,
            encounter=encounter, status=Invoice.Status.PAID,
            subtotal=total, discount_total=Decimal("0.00"),
            tax_total=Decimal("0.00"), total=total, balance=Decimal("0.00"),
            created_by=billing,
        )
        for service in (consult, lab_service):
            InvoiceLineItem.objects.create(
                invoice=invoice, service=service, description=service.name,
                quantity=1, unit_price=service.price, line_total=service.price,
            )
        Payment.objects.create(
            invoice=invoice, amount=total, method="Cash", date=today,
            receipt_reference=self._next_number(BillingSequence.Kind.RECEIPT, "RCPT"),
            recorded_by=billing,
        )
        # Unpaid invoice so billing outstanding is non-empty.
        unpaid = Invoice.objects.create(
            invoice_number=self._next_number(BillingSequence.Kind.INVOICE, "INV"),
            patient=patients[1], appointment=appointment,
            status=Invoice.Status.UNPAID, subtotal=consult.price,
            discount_total=Decimal("0.00"), tax_total=Decimal("0.00"),
            total=consult.price, balance=consult.price, created_by=billing,
        )
        InvoiceLineItem.objects.create(
            invoice=unpaid, service=consult, description=consult.name,
            quantity=1, unit_price=consult.price, line_total=consult.price,
        )

        summary = [
            f"7 role users, 2 departments, {len(patients)} patients",
            f"journey: appointment {appointment.pk} -> encounter -> "
            f"lab completed -> prescription -> invoice "
            f"{invoice.invoice_number} Paid PKR {total}",
        ]

        if volume:
            self._seed_volume(volume, today, receptionist, profiles, department, visit_type)
            summary.append(f"volume: +{volume} patients/appointments")
        return summary

    def _next_number(self, kind, prefix):
        year = timezone.localdate().year
        seq, _ = BillingSequence.objects.get_or_create(kind=kind, year=year)
        seq.last_value += 1
        seq.save(update_fields=["last_value"])
        return f"{prefix}-{year}-{seq.last_value:06d}"

    def _seed_volume(self, volume, today, receptionist, profiles, department, visit_type):
        provider = profiles[Role.DOCTOR.value]
        for i in range(1, volume + 1):
            patient = Patient(
                full_name=f"Volume Patient {i:05d}",
                date_of_birth=date(1970 + (i % 40), (i % 12) + 1, (i % 27) + 1),
                sex="Female" if i % 2 else "Male",
                phone=f"+92301{i:07d}"[:13],
                created_by=receptionist,
            )
            patient.set_national_id(f"35203{i:08d}"[:13])
            patient.save()
            day = today - timedelta(days=i % 30)
            Appointment.objects.create(
                patient=patient, provider=provider, department=department,
                visit_type=visit_type,
                scheduled_start=_pkt(day, 9), scheduled_end=_pkt(day, 9, 30),
                duration_minutes=30,
                status=Appointment.Status.COMPLETED,
                created_by=receptionist,
            )
