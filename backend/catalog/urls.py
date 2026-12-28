from django.urls import path
from rest_framework.routers import DefaultRouter

from .views import BrandViewSet, ChannelPriceViewSet, ChannelViewSet, ProductSetupView, SKUViewSet

router = DefaultRouter()
router.register('brands', BrandViewSet, basename='brand')
router.register('skus', SKUViewSet, basename='sku')
router.register('channels', ChannelViewSet, basename='channel')
router.register('channel-prices', ChannelPriceViewSet, basename='channel-price')

urlpatterns = [path('product-setup/', ProductSetupView.as_view(), name='product-setup')] + router.urls
