"""Patient registration API routes (Spec 001, M3; api-contract §7)."""

from rest_framework.routers import DefaultRouter

from .views import PatientViewSet

router = DefaultRouter()
router.register(r"patients", PatientViewSet, basename="patient")

urlpatterns = router.urls
