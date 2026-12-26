"""MediCore URL configuration."""

from django.contrib import admin
from django.urls import include, path

from .views import health_check

urlpatterns = [
    path("admin/", admin.site.urls),
    path("api/health/", health_check, name="health-check"),
    path("api/auth/", include("accounts.urls")),
    path("api/users/", include("accounts.user_admin_urls")),
    path("api/audit/", include("audit.urls")),
    path("api/", include("organization.urls")),
    path("api/", include("patients.urls")),
    path("api/", include("appointments.urls")),
    path("api/", include("encounters.urls")),
    path("api/", include("laboratory.urls")),
    path("api/", include("prescriptions.urls")),
    path("api/", include("billing.urls")),
    path("api/", include("payments.urls")),
    path("api/", include("reporting.urls")),
]
