"""Gateway adapter interface + fake sandbox adapter (OP-10).

v1 default is the fake adapter: it generates a clearly-sandbox
reference/link and signs/verifies canonical callbacks with
HMAC-SHA256. Real Easypaisa/JazzCash/Stripe adapters implement the
same interface only when a hospital supplies merchant credentials
via environment. No card data ever passes through MediCore.
"""

import hashlib
import hmac
import json
import uuid

from django.conf import settings


class GatewayError(Exception):
    """Adapter could not initiate; no OnlinePayment is created."""


def gateway_mode():
    return getattr(settings, "MEDICORE_PAYMENTS_GATEWAY_MODE", "fake")


def is_fake_mode():
    return gateway_mode() == "fake"


def _secret():
    return getattr(
        settings, "MEDICORE_PAYMENTS_WEBHOOK_SECRET",
        "sandbox-only-not-a-real-secret",
    ).encode()


def canonical_body(payload):
    return json.dumps(payload, sort_keys=True, separators=(",", ":")).encode()


def sign_body(raw_body):
    return hmac.new(_secret(), raw_body, hashlib.sha256).hexdigest()


def verify_signature(raw_body, signature):
    if not signature:
        return False
    return hmac.compare_digest(sign_body(raw_body), signature.strip())


class FakeGatewayAdapter:
    """Sandbox adapter: no real money moves (OP-10)."""

    def initiate(self, *, amount, gateway):
        reference = f"OP-SANDBOX-{uuid.uuid4().hex[:16].upper()}"
        link = f"https://sandbox.medicore.local/pay/{reference}"
        return reference, link


def get_adapter():
    if is_fake_mode():
        return FakeGatewayAdapter()
    # No real adapter exists in v1; initiation fails cleanly and
    # creates no record rather than pretending a gateway exists.
    raise GatewayError(
        "No live payment gateway is configured; online payments run "
        "in sandbox mode in this version."
    )
