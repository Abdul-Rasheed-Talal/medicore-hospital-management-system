"""Prescription API routes (Spec 006, M7; api-contract §10)."""

from rest_framework.routers import DefaultRouter

from .views import PrescriptionViewSet

router = DefaultRouter()
router.register(r"prescriptions", PrescriptionViewSet, basename="prescription")

urlpatterns = router.urls
