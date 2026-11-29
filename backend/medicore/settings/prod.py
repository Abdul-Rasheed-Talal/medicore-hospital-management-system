"""Production settings. Requires real env values (see .env.example)."""

from .base import *  # noqa: F401,F403

DEBUG = False
# SECRET_KEY must come from the environment in production; the base
# default is a dev-only placeholder and must never be used here.
if SECRET_KEY.startswith("django-insecure-"):  # noqa: F405
    raise RuntimeError(
        "SECRET_KEY must be set to a real random value in production."
    )

# Patient CNIC / B-Form keys (Spec 001 D-07/D-12) must come from the
# environment in production; the dev-only fallbacks must never be used
# with real patient data.
if not NATIONAL_ID_ENCRYPTION_KEY or not NATIONAL_ID_HASH_SECRET:  # noqa: F405
    raise RuntimeError(
        "NATIONAL_ID_ENCRYPTION_KEY and NATIONAL_ID_HASH_SECRET must be "
        "set to real values in production."
    )

SESSION_COOKIE_SECURE = True
CSRF_COOKIE_SECURE = True
SECURE_HSTS_SECONDS = 31536000
SECURE_HSTS_INCLUDE_SUBDOMAINS = True
SECURE_HSTS_PRELOAD = True
SECURE_SSL_REDIRECT = True
SECURE_PROXY_SSL_HEADER = ("HTTP_X_FORWARDED_PROTO", "https")
X_FRAME_OPTIONS = "DENY"
