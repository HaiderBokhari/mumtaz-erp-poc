from django.db.models import Sum
from django.utils import timezone
from rest_framework import viewsets
from rest_framework.decorators import action
from rest_framework.permissions import IsAuthenticated
from rest_framework.views import APIView
from rest_framework.response import Response

from accounting.models import Party
from accounts.permissions import RolePermission

from .models import PurchaseOrder, PurchaseReturn
from .serializers import PurchaseOrderSerializer, PurchaseReturnSerializer


def _next_po_number():
    year = timezone.localdate().year
    seq = PurchaseOrder.objects.filter(po_number__startswith=f'PO-{year}-').count() + 1
    candidate = f'PO-{year}-{seq:05d}'
    while PurchaseOrder.objects.filter(po_number=candidate).exists():
        seq += 1
        candidate = f'PO-{year}-{seq:05d}'
    return candidate


def _default_supplier():
    party, _ = Party.objects.get_or_create(
        name='Pakistan Tobacco Company (PTC)', defaults={'party_type': Party.SUPPLIER}
    )
    return party


class PurchaseOrderViewSet(viewsets.ModelViewSet):
    """
    Create/view/print purchase orders (requirement doc, Purchase #1, #4).
    Lookup works by either the internal PO number or the PTC SAP reference
    number via the `search` query param (e.g. ?search=PO-2026-00004).
    """
    queryset = PurchaseOrder.objects.select_related('warehouse', 'supplier').prefetch_related('lines__sku')
    serializer_class = PurchaseOrderSerializer
    permission_classes = [RolePermission]
    filterset_fields = ['warehouse', 'supplier', 'status']
    search_fields = ['po_number', 'ptc_reference_number']
    ordering_fields = ['order_date', 'created_at']

    def perform_create(self, serializer):
        extra = {'created_by': self.request.user}
        if not serializer.validated_data.get('po_number'):
            extra['po_number'] = _next_po_number()
        if not serializer.validated_data.get('supplier'):
            extra['supplier'] = _default_supplier()
        serializer.save(**extra)

    @action(detail=True, methods=['post'])
    def submit(self, request, pk=None):
        po = self.get_object()
        try:
            po.submit()
        except ValueError as exc:
            return Response({'detail': str(exc)}, status=400)
        return Response(PurchaseOrderSerializer(po).data)

    @action(detail=True, methods=['post'])
    def approve(self, request, pk=None):
        po = self.get_object()
        try:
            po.approve(request.user)
        except ValueError as exc:
            return Response({'detail': str(exc)}, status=400)
        return Response(PurchaseOrderSerializer(po).data)

    @action(detail=True, methods=['post'])
    def receive(self, request, pk=None):
        po = self.get_object()
        try:
            po.receive(request.user)
        except ValueError as exc:
            return Response({'detail': str(exc)}, status=400)
        return Response(PurchaseOrderSerializer(po).data)

    @action(detail=False, methods=['get'])
    def history_by_sku(self, request):
        """Purchase order history grouped by SKU/brand (requirement doc, Purchase #5)."""
        rows = (
            self.filter_queryset(self.get_queryset())
            .values('lines__sku__code', 'lines__sku__name', 'lines__sku__brand__name')
            .annotate(total_quantity=Sum('lines__quantity'), total_value=Sum('lines__unit_cost'))
            .order_by('lines__sku__brand__name', 'lines__sku__code')
        )
        return Response(list(rows))


class PurchaseReturnViewSet(viewsets.ModelViewSet):
    """Purchase return claims aligned with PTC workflow (requirement doc, Purchase #2)."""
    queryset = PurchaseReturn.objects.select_related('warehouse', 'sku', 'purchase_order')
    serializer_class = PurchaseReturnSerializer
    permission_classes = [RolePermission]
    filterset_fields = ['warehouse', 'sku', 'status']

    def perform_create(self, serializer):
        serializer.save(created_by=self.request.user)

    @action(detail=True, methods=['post'])
    def submit(self, request, pk=None):
        ret = self.get_object()
        try:
            ret.submit(request.user)
        except ValueError as exc:
            return Response({'detail': str(exc)}, status=400)
        return Response(PurchaseReturnSerializer(ret).data)


class SapBalanceView(APIView):
    """SAP balance with PTC, month by month (Kamran, 12 Dec 2026). See purchasing/sap.py."""

    def get_permissions(self):
        return [IsAuthenticated()]

    def _allowed(self, request, action):
        return request.user.is_superuser or request.user.has_perm(f'purchasing.{action}_purchaseorder')

    def get(self, request):
        from .sap import month_sheet
        if not self._allowed(request, 'view'):
            return Response({'detail': 'Not allowed.'}, status=403)
        label = request.query_params.get('month') or timezone.localdate().strftime('%Y-%m')
        year, month = map(int, label.split('-'))
        return Response(month_sheet(year, month))

    def post(self, request):
        """{action: add_payment | delete_payment | set_opening, ...}; returns the month sheet."""
        from .sap import add_discount, add_payment, delete_discount, delete_payment, month_sheet, set_opening
        if not self._allowed(request, 'add'):
            return Response({'detail': 'Only the owner or distribution manager can enter SAP payments.'}, status=403)
        act = request.data.get('action')
        try:
            if act == 'add_payment':
                add_payment(request.data, request.user)
            elif act == 'delete_payment':
                delete_payment(request.data.get('id'), request.user)
            elif act == 'add_discount':
                add_discount(request.data, request.user)
            elif act == 'delete_discount':
                delete_discount(request.data.get('id'), request.user)
            elif act == 'set_opening':
                set_opening(request.data, request.user)
            else:
                return Response({'detail': 'Unknown action.'}, status=400)
            result = {'action': act}
        except (ValueError, ArithmeticError) as exc:
            return Response({'detail': str(exc)}, status=400)
        label = request.data.get('month') or timezone.localdate().strftime('%Y-%m')
        year, month = map(int, label.split('-'))
        return Response({**month_sheet(year, month), 'saved': result})
