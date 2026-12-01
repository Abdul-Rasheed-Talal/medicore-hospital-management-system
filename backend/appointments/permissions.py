"""Permissions for appointments (Spec 004 permissions table).

- Create / reschedule / cancel / check-in / no-show: Receptionist and
  Admin only. Doctors may NOT create appointments in v1 (D-10).
- Mark Completed: Receptionist / Admin, or the Doctor on their own
  appointments only (FR-009, D-08).
- Read (list/detail): Receptionist / Admin (all); Doctor (own only);
  Nurse (own department, read-only). Lab Technician / Pharmacist /
  Billing have no appointment access in v1 (least privilege).
- "Own" means the appointment's provider profile is linked to the
  signed-in user (provider.user); a Doctor with no linked profile sees
  nothing. A Nurse's department comes from their linked staff profile.

Enforced on the backend — frontend hiding alone is insufficient.
Object-level checks run in has_object_permission; list scoping runs in
the viewset's get_queryset (list action only, so a detail request for
another provider's appointment is a 403, not a 404).
"""

from rest_framework.permissions import SAFE_METHODS, BasePermission

from accounts.models import Role
from accounts.permissions import user_has_role


def _linked_staff_profile(user):
    """The StaffProfile linked to this user, if any."""
    return getattr(user, "staff_profile", None)


class AppointmentAccess(BasePermission):
    """Role gate for /api/appointments/. Deny by default."""

    def has_permission(self, request, view):
        user = request.user
        if not user or not user.is_authenticated:
            return False
        if user_has_role(user, Role.LAB_TECHNICIAN, Role.PHARMACIST, Role.BILLING):
            return False
        action = getattr(view, "action", None)
        if action == "complete":
            return user_has_role(
                user, Role.RECEPTIONIST, Role.ADMIN, Role.DOCTOR
            )
        if request.method in SAFE_METHODS:
            return user_has_role(
                user, Role.RECEPTIONIST, Role.ADMIN, Role.DOCTOR, Role.NURSE
            )
        return user_has_role(user, Role.RECEPTIONIST, Role.ADMIN)

    def has_object_permission(self, request, view, obj):
        user = request.user
        if user_has_role(user, Role.ADMIN, Role.RECEPTIONIST):
            return True
        profile = _linked_staff_profile(user)
        if profile is None:
            return False
        if user_has_role(user, Role.DOCTOR):
            return obj.provider.user_id == user.pk
        if user_has_role(user, Role.NURSE):
            return obj.department_id == profile.department_id
        return False
