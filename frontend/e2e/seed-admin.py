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
