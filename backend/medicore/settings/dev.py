"""Development settings. Never use these in a hosted/demo environment."""

from .base import *  # noqa: F401,F403

DEBUG = True
SESSION_COOKIE_SECURE = False
CSRF_COOKIE_SECURE = False

# Dev settings (and therefore tests, which run under dev settings) may
# use the dev-only fallback CNIC keys when no env keys are configured
# (Spec 001 D-07/D-12; see patients/crypto.py). Production must not.
NATIONAL_ID_ALLOW_DEV_KEYS = True
