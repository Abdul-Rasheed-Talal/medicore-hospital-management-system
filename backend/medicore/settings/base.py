"""Base Django settings for MediCore.

Environment-driven: secrets and deployment values come from the
environment (see .env.example at the repository root). Never hard-code
a real SECRET_KEY or database password here.

Settings are split: base.py (shared) + dev.py / prod.py (per
environment). Select with DJANGO_SETTINGS_MODULE, e.g.
``medicore.settings.dev`` (the default in manage.py).
"""

import os
from pathlib import Path

import dj_database_url

BASE_DIR = Path(__file__).resolve().parent.parent.parent


def _env_list(name, default=""):
    value = os.environ.get(name, default)
    return [item.strip() for item in value.split(",") if item.strip()]


# --- Core -----------------------------------------------------------------

SECRET_KEY = os.environ.get(
    "SECRET_KEY", "django-insecure-dev-only-change-me-in-production"
)
DEBUG = os.environ.get("DEBUG", "False").lower() in ("1", "true", "yes")
ALLOWED_HOSTS = _env_list("ALLOWED_HOSTS", "localhost,127.0.0.1")

# Hospital display timezone (ADR-001 decided): Asia/Karachi.
# Timestamps are stored in UTC and displayed in this timezone.
TIME_ZONE = os.environ.get("TIME_ZONE", "Asia/Karachi")
USE_TZ = True
LANGUAGE_CODE = "en-us"
USE_I18N = True

# --- Applications ----------------------------------------------------------

INSTALLED_APPS = [
    "django.contrib.admin",
    "django.contrib.auth",
    "django.contrib.contenttypes",
    "django.contrib.sessions",
    "django.contrib.messages",
    "django.contrib.staticfiles",
    "rest_framework",
    "medicore",
    "accounts",
    "organization",
    "patients",
    "appointments",
    "encounters",
    "laboratory",
    "prescriptions",
    "billing",
    "payments",
    "audit",
    "reporting",
]

MIDDLEWARE = [
    "django.middleware.security.SecurityMiddleware",
    # WhiteNoise serves collected static (Django admin) in the
    # serverless deployment (M11-T07); harmless in local dev.
    "whitenoise.middleware.WhiteNoiseMiddleware",
    "django.contrib.sessions.middleware.SessionMiddleware",
    "django.middleware.common.CommonMiddleware",
    "django.middleware.csrf.CsrfViewMiddleware",
    "django.contrib.auth.middleware.AuthenticationMiddleware",
    "accounts.middleware.IdleTimeoutMiddleware",
    "accounts.middleware.ForcePasswordChangeMiddleware",
    "django.contrib.messages.middleware.MessageMiddleware",
    "django.middleware.clickjacking.XFrameOptionsMiddleware",
]

ROOT_URLCONF = "medicore.urls"

TEMPLATES = [
    {
        "BACKEND": "django.template.backends.django.DjangoTemplates",
        "DIRS": [],
        "APP_DIRS": True,
        "OPTIONS": {
            "context_processors": [
                "django.template.context_processors.debug",
                "django.template.context_processors.request",
                "django.contrib.auth.context_processors.auth",
                "django.contrib.messages.context_processors.messages",
            ],
        },
    },
]

WSGI_APPLICATION = "medicore.wsgi.application"
ASGI_APPLICATION = "medicore.asgi.application"

# --- Database --------------------------------------------------------------
# PostgreSQL via DATABASE_URL (Constitution Principle IV requires
# PostgreSQL as the primary database). SQLite is the local-dev fallback
# only, so the scaffold runs without a Postgres server.
DATABASES = {
    "default": dj_database_url.config(
        default=f"sqlite:///{BASE_DIR / 'db.sqlite3'}",
        # Serverless + Neon pooler want 0 (set CONN_MAX_AGE=0 in
        # Vercel); local/long-lived servers keep the 600s default.
        conn_max_age=int(os.environ.get("CONN_MAX_AGE", "600")),
    )
}

# --- Auth ------------------------------------------------------------------
# Custom user with a role field. Roles are realised as Django groups
# (see accounts app / `seed_roles` command); permission checks use
# Django permissions and group membership, never hard-coded role checks
# in views. See accounts/permissions.py.
AUTH_USER_MODEL = "accounts.User"

# Django session auth (spec D-09 / ADR-001): secure HttpOnly cookie,
# CSRF protection, server-side revocation. No JWT in v1.
SESSION_COOKIE_HTTPONLY = True
SESSION_COOKIE_SAMESITE = "Lax"
SESSION_COOKIE_SECURE = False  # overridden to True in prod.py
# D-10: 12-hour session (one long shift) + 30-minute idle timeout
# (SESSION_IDLE_TIMEOUT_SECONDS, enforced by IdleTimeoutMiddleware).
SESSION_COOKIE_AGE = 12 * 60 * 60
SESSION_IDLE_TIMEOUT_SECONDS = 30 * 60
CSRF_COOKIE_HTTPONLY = False  # the JS client must read it to send X-CSRFToken
CSRF_COOKIE_SAMESITE = "Lax"
CSRF_COOKIE_SECURE = False  # overridden to True in prod.py
CSRF_TRUSTED_ORIGINS = _env_list(
    "CSRF_TRUSTED_ORIGINS", os.environ.get("FRONTEND_ORIGIN", "http://localhost:5173")
)

# D-09: sign-in accepts a username OR an email address.
AUTHENTICATION_BACKENDS = [
    "accounts.backends.EmailOrUsernameBackend",
    "django.contrib.auth.backends.ModelBackend",
]

# --- Password validation ----------------------------------------------------
# D-12: Django defaults + minimum length 10; no expiry, no history in v1.
AUTH_PASSWORD_VALIDATORS = [
    {
        "NAME": "django.contrib.auth.password_validation.UserAttributeSimilarityValidator",
    },
    {
        "NAME": "django.contrib.auth.password_validation.MinimumLengthValidator",
        "OPTIONS": {"min_length": 10},
    },
    {
        "NAME": "django.contrib.auth.password_validation.CommonPasswordValidator",
    },
    {
        "NAME": "django.contrib.auth.password_validation.NumericPasswordValidator",
    },
]

# --- Static files ------------------------------------------------------------
STATIC_URL = "static/"
STATIC_ROOT = BASE_DIR / "staticfiles"
STORAGES = {
    "default": {"BACKEND": "django.core.files.storage.FileSystemStorage"},
    "staticfiles": {
        "BACKEND": "whitenoise.storage.CompressedStaticFilesStorage"
    },
}

DEFAULT_AUTO_FIELD = "django.db.models.BigAutoField"

# --- Patient CNIC / B-Form protection (Spec 001 D-07/D-12) -----------------
# Fernet key for encrypting national_id at rest, and the server-side
# secret for its deterministic HMAC-SHA256 hash (uniqueness check).
# Both come from the environment; local dev/tests use dev-only fallbacks
# when unset (see patients/crypto.py). Production refuses to start
# without real values (see medicore/settings/prod.py).
NATIONAL_ID_ENCRYPTION_KEY = os.environ.get("NATIONAL_ID_ENCRYPTION_KEY", "")
NATIONAL_ID_HASH_SECRET = os.environ.get("NATIONAL_ID_HASH_SECRET", "")
# Whether the dev-only fallback keys may be used when the env keys are
# unset. True only in dev settings (and therefore in tests, which run
# under dev settings); False in base/prod. Deliberately NOT tied to
# DEBUG — Django's test runner forces DEBUG=False during tests.
NATIONAL_ID_ALLOW_DEV_KEYS = False

# --- Django REST Framework ---------------------------------------------------
# Deny by default: every API endpoint requires an authenticated session
# unless its view explicitly overrides the permission class.
REST_FRAMEWORK = {
    "DEFAULT_AUTHENTICATION_CLASSES": [
        "rest_framework.authentication.SessionAuthentication",
    ],
    "DEFAULT_PERMISSION_CLASSES": [
        "rest_framework.permissions.IsAuthenticated",
    ],
    "DEFAULT_PAGINATION_CLASS": "medicore.pagination.MediCorePagination",
    # Api-contract §1.3: page_size default 20, max 100.
    "PAGE_SIZE": 20,
}

# Online payments (Spec 010, OP-10): sandbox/fake gateway by default;
# real merchant credentials come from the environment only.
MEDICORE_PAYMENTS_GATEWAY_MODE = os.environ.get(
    "MEDICORE_PAYMENTS_GATEWAY_MODE", "fake")
MEDICORE_PAYMENTS_WEBHOOK_SECRET = os.environ.get(
    "MEDICORE_PAYMENTS_WEBHOOK_SECRET", "sandbox-only-not-a-real-secret")
