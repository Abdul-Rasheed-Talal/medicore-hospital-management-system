"""Development settings. Never use these in a hosted/demo environment."""

from .base import *  # noqa: F401,F403

DEBUG = True
SESSION_COOKIE_SECURE = False
CSRF_COOKIE_SECURE = False

# Dev settings (and therefore tests, which run under dev settings) may
# use the dev-only fallback CNIC keys when no env keys are configured
# (Spec 001 D-07/D-12; see patients/crypto.py). Production must not.
NATIONAL_ID_ALLOW_DEV_KEYS = True

# M5-T06: the dev/E2E SQLite database waits 30s for a write lock
# instead of the 5s Python default. On 2026-12-05 the main CI run
# failed on a one-off "database is locked" 500 during the encounters
# E2E setup; the same write succeeded seconds before and after. A
# transient lock — the threaded dev server serving overlapping
# requests against single-writer SQLite — should wait, not 500.
# SQLite only: production is Postgres and never sees this setting.
if DATABASES["default"]["ENGINE"] == "django.db.backends.sqlite3":
    DATABASES["default"].setdefault("OPTIONS", {})["timeout"] = 30
