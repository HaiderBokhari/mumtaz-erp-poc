from django.urls import path

from .views import CompanyVsActualView, DashboardView, OwnerTabView, DRPayoutView, MadamRegisterView, PtcDashboardView, RTMView, ScorecardView, SD20View

urlpatterns = [
    path('dashboard/', DashboardView.as_view(), name='dashboard'),
    path('owner/<str:tab>/', OwnerTabView.as_view(), name='owner-tab'),
    path('ptc-dashboard/', PtcDashboardView.as_view(), name='ptc-dashboard'),
    path('company-vs-actual/', CompanyVsActualView.as_view(), name='company-vs-actual'),
    path('dr-payout/', DRPayoutView.as_view(), name='dr-payout'),
    path('madam-register/', MadamRegisterView.as_view(), name='madam-register'),
    path('sd20/', SD20View.as_view(), name='sd20'),
    path('rtm/', RTMView.as_view(), name='rtm'),
    path('scorecard/', ScorecardView.as_view(), name='scorecard'),
]
