"""Permissions for laboratory requests and results (Spec 007
permissions table, L-03/L-06).

- Create request: the requesting Doctor only.
- Change processing status / enter result: Lab Technician only.
- Approve result: nobody in v1 (L-10 — no approve endpoint exists).
- Cancel request: the requesting Doctor (own requests) or Lab
  Technician, before completion only.
- View request / result: Lab Technician (the queue, minimum
  identifiers MRN + name only) and the requesting Doctor (own
  requests only).
- Admin has NO lab access in v1 — no list, no detail, no create,
  even for administration (Master Plan §5: no automatic entitlement
  to clinical content).
- Nurse / Receptionist / Pharmacist / Billing have no lab access in
  this spec.
- Unauthenticated: denied.

Enforced on the backend — frontend hiding alone is insufficient.
Object-level checks run in has_object_permission; list scoping runs
in the viewset's get_queryset (list action only, so a detail request
for another Doctor's request is a 403, not a 404).
"""

from rest_framework.permissions import SAFE_METHODS, BasePermission

from accounts.models import Role
from accounts.permissions import user_has_role


class LabRequestAccess(BasePermission):
    """Role gate for /api/lab-requests/. Deny by default."""

    def has_permission(self, request, view):
        user = request.user
        if not user or not user.is_authenticated:
            return False
        if view.action == "create":
            # Only a Doctor creates a request (L-03).
            return user_has_role(user, Role.DOCTOR)
        if user_has_role(user, Role.LAB_TECHNICIAN):
            return True
        if user_has_role(user, Role.DOCTOR):
            return True
        return False

    def has_object_permission(self, request, view, obj):
        user = request.user
        if user_has_role(user, Role.LAB_TECHNICIAN):
            return True
        if user_has_role(user, Role.DOCTOR):
            # Own requests only — for reads and for cancel.
            if obj.requester_id != user.pk:
                return False
            # Processing status and result entry are Lab staff work
            # (US2-7, L-03).
            if view.action in ("advance", "results"):
                return False
            return True
        return False


class LabResultAccess(BasePermission):
    """Role gate for /api/lab-results/. Deny by default."""

    def has_permission(self, request, view):
        user = request.user
        if not user or not user.is_authenticated:
            return False
        if user_has_role(user, Role.LAB_TECHNICIAN):
            return True
        if user_has_role(user, Role.DOCTOR):
            return True
        return False

    def has_object_permission(self, request, view, obj):
        user = request.user
        if user_has_role(user, Role.LAB_TECHNICIAN):
            return True
        if user_has_role(user, Role.DOCTOR):
            # Reads only, and only the requesting Doctor's own results.
            return (
                request.method in SAFE_METHODS
                and obj.request.requester_id == user.pk
            )
        return False
