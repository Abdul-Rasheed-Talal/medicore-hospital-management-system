"""Permissions for patient records (Spec 001 permissions table).

- Read (list/detail/corrections/duplicates): Receptionist, Admin,
  Doctor (read-only).
- Mutations (register, correct, duplicate review, status): Receptionist
  and Admin only.
- Merge: Admin only.
- Nurse / Lab Technician / Pharmacist / Billing have no patient access
  in v1 (least privilege); their specs grant access when their
  workflows are specified.

Enforced on the backend — frontend hiding alone is insufficient.
"""

from rest_framework.permissions import SAFE_METHODS, BasePermission

from accounts.models import Role
from accounts.permissions import user_has_role

READ_ROLES = (Role.RECEPTIONIST, Role.ADMIN, Role.DOCTOR)
WRITE_ROLES = (Role.RECEPTIONIST, Role.ADMIN)


class PatientAccess(BasePermission):
    """Role gate for /api/patients/. Deny by default."""

    def has_permission(self, request, view):
        user = request.user
        if not user or not user.is_authenticated:
            return False
        if getattr(view, "action", None) == "merge":
            return user_has_role(user, Role.ADMIN)
        if request.method in SAFE_METHODS:
            return user_has_role(user, *READ_ROLES)
        return user_has_role(user, *WRITE_ROLES)
