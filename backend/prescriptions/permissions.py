"""Permissions for prescriptions (Spec 006 permissions table,
P-07/P-09/P-12/P-13).

- Every action: Doctor only. Admin, Receptionist, Nurse, Lab
  Technician, Pharmacist (P-09 — no access in v1; dispensing is
  M12), and Billing have NO prescription access — no list, no
  detail, no create, even for administration (Master Plan §5: no
  automatic entitlement to clinical content).
- View / edit / finalise / cancel: the prescriber only (P-04,
  P-07, P-12). Another Doctor's prescription is denied with 403.
- Unauthenticated: denied.

Enforced on the backend — frontend hiding alone is insufficient.
Object-level checks run in has_object_permission; list scoping runs
in the viewset's get_queryset (list action only, so a detail request
for another Doctor's prescription is a 403, not a 404).
"""

from rest_framework.permissions import BasePermission

from accounts.models import Role
from accounts.permissions import user_has_role


class PrescriptionAccess(BasePermission):
    """Role gate for /api/prescriptions/. Deny by default."""

    def has_permission(self, request, view):
        user = request.user
        if not user or not user.is_authenticated:
            return False
        return user_has_role(user, Role.DOCTOR)

    def has_object_permission(self, request, view, obj):
        user = request.user
        if not user_has_role(user, Role.DOCTOR):
            return False
        # Own prescriptions only — reads and every mutation (P-12).
        return obj.prescriber_id == user.pk
