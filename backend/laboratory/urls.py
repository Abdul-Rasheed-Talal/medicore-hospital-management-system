"""Laboratory API routes (Spec 007, M6; api-contract §11)."""

from rest_framework.routers import DefaultRouter

from .views import LabRequestViewSet, LabResultViewSet

router = DefaultRouter()
router.register(r"lab-requests", LabRequestViewSet, basename="lab-request")
router.register(r"lab-results", LabResultViewSet, basename="lab-result")

urlpatterns = router.urls
