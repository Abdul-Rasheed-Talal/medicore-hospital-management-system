"""Seed the E2E admin account (and the E2E doctor account).

Test-only: runs against the local dev / CI throwaway SQLite database via
``python manage.py shell`` from e2e/global-setup.ts. Idempotent — each
account is created only if it is missing, and its password is always
reset to the E2E password below. The accounts have no forced password
change, so the E2E journeys sign straight in.

The doctor account (M5-T05) is the clinician for the encounters
journey: encounters are started by a signed-in Doctor, and the
appointment detail's "own appointment" rule needs the Doctor user
linked to the appointment's provider staff profile (linked in the
encounters spec, after the staff profile is created).

The lab account (M6-T05) is the Lab Technician for the laboratory
journey: it works the request queue, enters results, and corrects
them. The receptionist / nurse / pharmacist / billing accounts are
the no-lab-access probes for the same journey — each must see "no lab
access" on /lab.
"""

import os

from django.contrib.auth import get_user_model
from django.core.management import call_command

call_command("seed_roles")

User = get_user_model()


def _seed(username, password, role):
    user, created = User.objects.get_or_create(
        username=username, defaults={"role": role}
    )
    user.role = role
    user.set_password(password)
    user.must_change_password = False
    user.is_active = True
    user.save()
    user.assign_role(role)
    print(f"E2E {role} ready: {username} (created={created})")


_seed(
    os.environ.get("E2E_ADMIN_USERNAME", "e2e-admin"),
    os.environ.get("E2E_ADMIN_PASSWORD", "E2EAdminPass123"),
    "admin",
)
_seed(
    os.environ.get("E2E_DOCTOR_USERNAME", "e2e-doctor"),
    os.environ.get("E2E_DOCTOR_PASSWORD", "E2EDoctorPass123"),
    "doctor",
)
_seed(
    os.environ.get("E2E_LAB_USERNAME", "e2e-lab"),
    os.environ.get("E2E_LAB_PASSWORD", "E2ELabPass123"),
    "lab_technician",
)
_seed(
    os.environ.get("E2E_RECEPTIONIST_USERNAME", "e2e-receptionist"),
    os.environ.get("E2E_RECEPTIONIST_PASSWORD", "E2EReceptionistPass123"),
    "receptionist",
)
_seed(
    os.environ.get("E2E_NURSE_USERNAME", "e2e-nurse"),
    os.environ.get("E2E_NURSE_PASSWORD", "E2ENursePass123"),
    "nurse",
)
_seed(
    os.environ.get("E2E_PHARMACIST_USERNAME", "e2e-pharmacist"),
    os.environ.get("E2E_PHARMACIST_PASSWORD", "E2EPharmacistPass123"),
    "pharmacist",
)
_seed(
    os.environ.get("E2E_BILLING_USERNAME", "e2e-billing"),
    os.environ.get("E2E_BILLING_PASSWORD", "E2EBillingPass123"),
    "billing",
)
