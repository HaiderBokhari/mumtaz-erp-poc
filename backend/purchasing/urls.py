from rest_framework.routers import DefaultRouter

from django.urls import path

from .views import PurchaseOrderViewSet, PurchaseReturnViewSet, SapBalanceView

router = DefaultRouter()
router.register('purchase-orders', PurchaseOrderViewSet, basename='purchase-order')
router.register('purchase-returns', PurchaseReturnViewSet, basename='purchase-return')

urlpatterns = [path('sap-balance/', SapBalanceView.as_view(), name='sap-balance')] + router.urls
