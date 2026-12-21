"""
"PTC View" login (owner, 21 Dec 2026): a read-only account to show PTC
representatives the system. It sees the company book only, exactly as BIZOM:
BIZOM invoices, outlets, RTM, scorecard, SD-20 sales, PTC purchases and the SAP
account. The actual book (sale file, settlements, Madam adjustment, physical
godown, accounts, HR, users) is not reachable: anything not listed here is
refused by the server, not just hidden in the menu.
"""
import re

from django.conf import settings

# (methods, path regex) a PTC View user may call.
_READ = {'GET', 'HEAD', 'OPTIONS'}
ALLOWED = [
    (_READ, r'^/api/me/$'),
    ({'POST'}, r'^/api/me/(change-password|sign-out-everywhere)/$'),
    (_READ, r'^/api/reports/(ptc-dashboard|rtm|scorecard|sd20)/$'),
    (_READ, r'^/api/sales-orders/(\d+/)?$'),
    (_READ, r'^/api/(shops|brands|skus|channels|channel-prices|warehouses|roles)/(\d+/)?$'),
    (_READ, r'^/api/purchase-orders/((\d+/)|history_by_sku/)?$'),
    (_READ, r'^/api/sap-balance/$'),
]
_COMPILED = [(methods, re.compile(rx)) for methods, rx in ALLOWED]


def is_ptc_view(user):
    if not user or not user.is_authenticated or user.is_superuser:
        return False
    cached = getattr(user, '_is_ptc_view', None)
    if cached is None:
        cached = user.groups.filter(name=settings.ROLE_PTC_VIEW).exists()
        user._is_ptc_view = cached
    return cached


def allowed(request):
    return any(request.method in methods and rx.match(request.path) for methods, rx in _COMPILED)
