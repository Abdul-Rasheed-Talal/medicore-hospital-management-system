"""Online payments routes (Spec 010; api-contract §12a)."""

from rest_framework.routers import DefaultRouter

from .views import OnlinePaymentViewSet

router = DefaultRouter()
router.register(r"online-payments", OnlinePaymentViewSet, basename="online-payment")

urlpatterns = router.urls
