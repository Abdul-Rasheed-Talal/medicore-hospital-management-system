"""Permissions for online payments (Spec 010 matrix).

Billing/Admin initiate/view/simulate (sandbox); Admin refund
(enforced in service); every other role generic 403 no-leak;
unauthenticated 401 (M8 pattern). The webhook is the only public
endpoint and is HMAC-verified instead of session-authenticated.
"""

from billing.permissions import BillingAccess, BillingSessionAuthentication


class OnlinePaymentAccess(BillingAccess):
    """Role gate for /api/online-payments/ staff endpoints."""


__all__ = ["OnlinePaymentAccess", "BillingSessionAuthentication"]
