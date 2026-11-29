"""CNIC / B-Form protection (Spec 001 D-07 / D-12).

- ``national_id`` is encrypted at rest with Fernet; the key comes from
  the ``NATIONAL_ID_ENCRYPTION_KEY`` environment variable.
- Uniqueness and duplicate checks use a deterministic HMAC-SHA256 hash
  of the 13 digits with ``NATIONAL_ID_HASH_SECRET`` (never a per-record
  salt — the same digits must always hash the same way, or the
  uniqueness check cannot work).
- In dev settings (and therefore in tests, which run under dev
  settings) with no keys configured, fixed dev-only keys are used so
  the app and tests run without secrets. Production refuses to start
  without real keys (see ``medicore/settings/prod.py`` and the
  ``ImproperlyConfigured`` guards below) — the dev keys must never be
  used with real patient data. The switch is the explicit
  ``NATIONAL_ID_ALLOW_DEV_KEYS`` setting, not DEBUG: Django's test
  runner forces DEBUG=False during tests.
"""

import hashlib
import hmac
import re

from cryptography.fernet import Fernet, InvalidToken
from django.conf import settings
from django.core.exceptions import ImproperlyConfigured, ValidationError

NATIONAL_ID_RE = re.compile(r"^[0-9]{13}$")

# Dev-only fallback keys. NOT secrets: used only when DEBUG is on and no
# environment keys are configured (local dev / tests). Production refuses
# to start without real keys.
_DEV_ENCRYPTION_KEY = "9O6LSZez6A2k28L5Ujp_zqaHZ7qXlbNEUIoTSSf3cDY="
_DEV_HASH_SECRET = "dev-only-national-id-hash-secret"


def normalize_national_id(value):
    """Strip dashes/spaces from a CNIC / B-Form number; return 13 digits.

    Raises ValidationError unless the result is exactly 13 digits
    (Spec 001 D-12: ``xxxxx-xxxxxxx-x``, dashes optional on input,
    digits only stored).
    """
    digits = re.sub(r"[\s-]", "", str(value or ""))
    if not NATIONAL_ID_RE.fullmatch(digits):
        raise ValidationError(
            "National ID must be exactly 13 digits (xxxxx-xxxxxxx-x)."
        )
    return digits


def _encryption_key():
    key = getattr(settings, "NATIONAL_ID_ENCRYPTION_KEY", "")
    if key:
        return key.encode()
    if not getattr(settings, "NATIONAL_ID_ALLOW_DEV_KEYS", False):
        raise ImproperlyConfigured(
            "NATIONAL_ID_ENCRYPTION_KEY must be set in production."
        )
    return _DEV_ENCRYPTION_KEY.encode()


def _fernet():
    return Fernet(_encryption_key())


def encrypt_national_id(digits):
    """Encrypt 13 digits for storage. The ciphertext is randomised
    (Fernet uses a fresh IV), so it can never be queried or compared."""
    return _fernet().encrypt(digits.encode()).decode()


def decrypt_national_id(token):
    """Decrypt a stored national_id token back to 13 digits."""
    try:
        return _fernet().decrypt(token.encode()).decode()
    except (InvalidToken, AttributeError, ValueError) as exc:
        raise ValueError("Could not decrypt the stored national ID.") from exc


def hash_national_id(digits):
    """Deterministic HMAC-SHA256 hex of the 13 digits.

    This is what enforces CNIC / B-Form uniqueness (the encrypted value
    cannot be queried). The hash is never exposed via the API.
    """
    secret = getattr(settings, "NATIONAL_ID_HASH_SECRET", "")
    if not secret:
        if not getattr(settings, "NATIONAL_ID_ALLOW_DEV_KEYS", False):
            raise ImproperlyConfigured(
                "NATIONAL_ID_HASH_SECRET must be set in production."
            )
        secret = _DEV_HASH_SECRET
    return hmac.new(secret.encode(), digits.encode(), hashlib.sha256).hexdigest()


def mask_national_id(digits):
    """Masked form for every role except Receptionist/Admin: only the
    last 4 digits are visible (Spec 001 D-07)."""
    return "*" * 9 + digits[-4:]


def format_national_id(digits):
    """Display form of 13 stored digits: ``xxxxx-xxxxxxx-x`` (the
    standard CNIC / B-Form pattern, as in api-contract §7.4). Storage
    stays digits-only (D-12); only the display is dashed."""
    return f"{digits[:5]}-{digits[5:12]}-{digits[12]}"
