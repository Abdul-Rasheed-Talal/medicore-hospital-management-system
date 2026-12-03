"""Permissions for encounters (Spec 005 permissions table, E-12).

- Start / edit / finalise / correct: the authoring Doctor only.
  Doctors see only their own encounters in v1.
- Read (list/detail): Doctor (own only); Receptionist (schedule
  context only — the limited serializer, no clinical content).
- Admin has NO encounter access in v1 — no list, no detail, no
  create, even for administration (Master Plan §5: no automatic
  entitlement to clinical content).
- Nurse / Lab Technician / Pharmacist / Billing have no encounter
  access in this spec; their specs grant access when their workflows
  are specified.
- Unauthenticated: denied.

Enforced on the backend — frontend hiding alone is insufficient.
Object-level checks run in has_object_permission; list scoping runs
in the viewset's get_queryset (list action only, so a detail request
for another Doctor's encounter is a 403, not a 404).
"""

from rest_framework.permissions import SAFE_METHODS, BasePermission

from accounts.models import Role
from accounts.permissions import user_has_role


class EncounterAccess(BasePermission):
    """Role gate for /api/encounters/. Deny by default."""

    def has_permission(self, request, view):
        user = request.user
        if not user or not user.is_authenticated:
            return False
        if user_has_role(user, Role.DOCTOR):
            return True
        if user_has_role(user, Role.RECEPTIONIST):
            # Schedule context is read-only; the front desk never
            # starts, edits, finalises, or corrects an encounter.
            return request.method in SAFE_METHODS
        return False

    def has_object_permission(self, request, view, obj):
        user = request.user
        if user_has_role(user, Role.RECEPTIONIST):
            return request.method in SAFE_METHODS
        if user_has_role(user, Role.DOCTOR):
            # Own encounters only — for reads and for every mutation.
            return obj.clinician_id == user.pk
        return False
