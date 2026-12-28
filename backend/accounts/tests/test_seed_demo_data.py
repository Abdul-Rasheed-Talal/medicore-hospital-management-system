"""seed_demo_data tests (Spec 011 VR-03, M11-T03).

Refusal on non-empty DB, exactly 7 role users, complete journey,
relative dates, money visible Billing/Admin only, --volume, and no
password default. Dates derive from the runtime clock.
"""

import pytest
from django.contrib.auth import get_user_model
from django.core.management import call_command
from django.core.management.base import CommandError
from django.test import Client
from django.utils import timezone

from accounts.models import Role
from appointments.models import Appointment
from billing.models import Invoice, Payment
from encounters.models import Encounter
from laboratory.models import LabRequest
from patients.models import Patient
from prescriptions.models import Prescription

User = get_user_model()
DEMO_PASSWORD = "Demo-Seed-Pass-2026!"


def run_seed(**kwargs):
    kwargs.setdefault("password", DEMO_PASSWORD)
    call_command("seed_demo_data", verbosity=0, **kwargs)


@pytest.mark.django_db
def test_seed_creates_seven_role_users_and_journey():
    run_seed()
    users = User.objects.all()
    assert users.count() == 7
    assert {u.role for u in users} == {r.value for r in Role}
    for user in users:
        assert user.groups.filter(name=user.role).exists()
        assert user.check_password(DEMO_PASSWORD)
        assert not user.must_change_password

    today = timezone.localdate()
    appointment = Appointment.objects.filter(
        status=Appointment.Status.COMPLETED,
        scheduled_start__date=today,
    ).get()
    encounter = Encounter.objects.get(appointment=appointment)
    assert encounter.status == Encounter.Status.FINALIZED
    lab = LabRequest.objects.get(
        encounter=encounter, status=LabRequest.Status.COMPLETED
    )
    assert lab.results.count() == 1
    assert Prescription.objects.filter(
        encounter=encounter, status=Prescription.Status.FINALIZED
    ).exists()
    invoice = Invoice.objects.get(encounter=encounter)
    assert invoice.status == Invoice.Status.PAID
    assert invoice.balance == 0
    payment = Payment.objects.get(invoice=invoice)
    assert payment.amount == invoice.total
    assert payment.date == today
    assert Patient.objects.count() == 3


@pytest.mark.django_db
def test_seed_refuses_non_empty_database():
    run_seed()
    counts = (User.objects.count(), Patient.objects.count())
    with pytest.raises(CommandError, match="not empty"):
        run_seed()
    assert (User.objects.count(), Patient.objects.count()) == counts


@pytest.mark.django_db
def test_seed_refuses_without_password(monkeypatch):
    monkeypatch.delenv("MEDICORE_DEMO_PASSWORD", raising=False)
    with pytest.raises(CommandError, match="No demo password"):
        call_command("seed_demo_data", verbosity=0)
    assert User.objects.count() == 0


@pytest.mark.django_db
def test_seed_money_visible_billing_admin_only():
    run_seed()
    for role in Role:
        user = User.objects.get(role=role.value)
        client = Client()
        client.force_login(user)
        response = client.get("/api/reports/dashboard/")
        assert response.status_code == 200, role
        body = response.content.decode()
        if role in (Role.BILLING, Role.ADMIN):
            assert "collections" in body or "money" in body, role
        else:
            assert "collections_total" not in body, role
            assert "2300" not in body, role


@pytest.mark.django_db
def test_seed_volume_adds_patients_and_appointments():
    run_seed(volume=25)
    assert Patient.objects.count() == 28
    assert Appointment.objects.count() >= 27
