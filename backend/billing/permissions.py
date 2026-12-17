"""Permissions for billing (Spec 008 permissions table, FR-011).

- Every billing endpoint: Billing and Admin only. Doctor,
  Receptionist, Nurse, Lab Technician, and Pharmacist have NO
  billing access — no list, no detail, no lookup, no create/pay/
  void (FR-011/FR-012, SC-005).
- Refund: Admin only (B-07), enforced in the refund action.
- Unauthenticated: denied (401 via DRF session authentication).

Enforced on the backend — frontend hiding alone is insufficient.
Denials use DRF's generic permission error, which reveals nothing
about the record (403 no-leak).
"""

from rest_framework.authentication import SessionAuthentication
from rest_framework.permissions import BasePermission

from accounts.models import Role
from accounts.permissions import user_has_role


class BillingAccess(BasePermission):
    """Role gate for /api/invoices/ and /api/payments/. Deny by
    default."""

    def has_permission(self, request, view):
        return user_has_role(request.user, Role.BILLING, Role.ADMIN)

    def has_object_permission(self, request, view, obj):
        return user_has_role(request.user, Role.BILLING, Role.ADMIN)


def is_admin(user):
    return user_has_role(user, Role.ADMIN)


class BillingSessionAuthentication(SessionAuthentication):
    """Session auth that answers 401 (not 403) when unauthenticated,
    per Spec 008 FR-015 / api-contract §12: DRF only returns 401
    when the authenticator supplies a WWW-Authenticate header."""

    def authenticate_header(self, request):
        return "Session"
