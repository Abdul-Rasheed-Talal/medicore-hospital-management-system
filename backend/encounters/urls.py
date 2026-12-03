"""Encounter API routes (Spec 005, M5; api-contract §9)."""

from rest_framework.routers import DefaultRouter

from .views import EncounterViewSet

router = DefaultRouter()
router.register(r"encounters", EncounterViewSet, basename="encounter")

urlpatterns = router.urls
