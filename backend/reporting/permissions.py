"""Registry-driven deny-by-default permission checks (FR-008).

Role checks always go through ``accounts.permissions.user_has_role``
(group membership), never ``user.role == ...``.
"""

from rest_framework.authentication import SessionAuthentication

from accounts.models import Role
from accounts.permissions import user_has_role

from .registry import REPORTS

# One role per user in v1 (Spec 002); this order only decides which
# role name the dashboard echoes if groups ever overlap.
_ROLE_ORDER = (
    Role.ADMIN, Role.DOCTOR, Role.NURSE, Role.RECEPTIONIST,
    Role.LAB_TECHNICIAN, Role.PHARMACIST, Role.BILLING,
)


def can_run(user, definition):
    return user_has_role(user, *definition.roles)


def visible_reports(user):
    return [d for d in REPORTS.values() if can_run(user, d)]


def primary_role(user):
    for role in _ROLE_ORDER:
        if user_has_role(user, role):
            return role
    return None


def is_aggregate_only(user, definition):
    return bool(definition.aggregate_only_roles) and user_has_role(
        user, *definition.aggregate_only_roles
    )


class ReportingSessionAuthentication(SessionAuthentication):
    """Session auth answering 401 (not 403) when unauthenticated —
    DRF only returns 401 with a WWW-Authenticate header (M8 pattern)."""

    def authenticate_header(self, request):
        return "Session"
