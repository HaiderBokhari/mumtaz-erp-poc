from rest_framework.permissions import SAFE_METHODS, BasePermission
from rest_framework.views import APIView
from django.utils import timezone
from rest_framework import viewsets
from rest_framework.decorators import action
from rest_framework.response import Response

from accounts.permissions import RolePermission

from .models import (
    SafetyStockLevel, StockAdjustment, StockLedgerEntry, StockLevel,
    StockTransfer, Warehouse,
)
from .serializers import (
    SafetyStockLevelSerializer, StockAdjustmentSerializer, StockLedgerEntrySerializer,
    StockLevelSerializer, StockTransferSerializer, WarehouseSerializer,
)


class WarehouseViewSet(viewsets.ModelViewSet):
    queryset = Warehouse.objects.all()
    serializer_class = WarehouseSerializer
    permission_classes = [RolePermission]
    filterset_fields = ['is_active']
    search_fields = ['name', 'code']

    def get_queryset(self):
        from accounts.ptc_view import is_ptc_view
        qs = super().get_queryset()
        return qs.exclude(code='SGD-ADJ') if is_ptc_view(self.request.user) else qs


class StockLevelViewSet(viewsets.ReadOnlyModelViewSet):
    """
    View and print stock-at-hand report, filterable by SKU, warehouse, brand
    (requirement doc, Inventory #12).
    """
    queryset = StockLevel.objects.select_related('warehouse', 'sku', 'sku__brand').all()
    serializer_class = StockLevelSerializer
    permission_classes = [RolePermission]
    filterset_fields = ['warehouse', 'sku', 'sku__brand']
    search_fields = ['sku__code', 'sku__name']
    ordering_fields = ['quantity']


class StockLedgerEntryViewSet(viewsets.ReadOnlyModelViewSet):
    """Full movement history behind the stock-on-hand numbers (audit trail)."""
    queryset = StockLedgerEntry.objects.select_related('warehouse', 'sku', 'created_by').all()
    serializer_class = StockLedgerEntrySerializer
    permission_classes = [RolePermission]
    filterset_fields = ['warehouse', 'sku', 'entry_type']
    ordering_fields = ['created_at']


class StockTransferViewSet(viewsets.ModelViewSet):
    """Facilitation & settlement of inventory movement between warehouses (requirement doc, Inventory #5)."""
    queryset = StockTransfer.objects.select_related('from_warehouse', 'to_warehouse').prefetch_related('lines')
    serializer_class = StockTransferSerializer
    permission_classes = [RolePermission]
    filterset_fields = ['status', 'from_warehouse', 'to_warehouse']

    def perform_create(self, serializer):
        serializer.save(created_by=self.request.user)

    @action(detail=True, methods=['post'])
    def dispatch(self, request, pk=None):
        transfer = self.get_object()
        try:
            transfer.dispatch(user=request.user)
        except ValueError as exc:
            return Response({'detail': str(exc)}, status=400)
        return Response(StockTransferSerializer(transfer).data)

    @action(detail=True, methods=['post'])
    def receive(self, request, pk=None):
        transfer = self.get_object()
        try:
            transfer.receive(user=request.user)
        except ValueError as exc:
            return Response({'detail': str(exc)}, status=400)
        return Response(StockTransferSerializer(transfer).data)


class SafetyStockLevelViewSet(viewsets.ModelViewSet):
    """Minimum safety stock config + a `below_minimum` alert list."""
    queryset = SafetyStockLevel.objects.select_related('warehouse', 'sku')
    serializer_class = SafetyStockLevelSerializer
    permission_classes = [RolePermission]
    filterset_fields = ['warehouse', 'sku']

    @action(detail=False, methods=['get'])
    def below_minimum(self, request):
        rows = [
            SafetyStockLevelSerializer(level).data
            for level in self.filter_queryset(self.get_queryset())
            if level.is_below_minimum
        ]
        return Response(rows)


class StockAdjustmentViewSet(viewsets.ModelViewSet):
    """Damaged / lost / stolen stock and physical-count corrections (requirement doc, Inventory #7)."""
    queryset = StockAdjustment.objects.select_related('warehouse', 'sku')
    serializer_class = StockAdjustmentSerializer
    permission_classes = [RolePermission]
    filterset_fields = ['warehouse', 'sku', 'reason']

    def perform_create(self, serializer):
        adjustment = serializer.save(created_by=self.request.user)
        adjustment.apply(user=self.request.user)


class GodownSheetPermission(BasePermission):
    """Anyone who can see stock may read the sheet; saving needs the stock-adjustment right."""

    def has_permission(self, request, view):
        user = request.user
        if not user or not user.is_authenticated:
            return False
        if user.is_superuser:
            return True
        if request.method in SAFE_METHODS:
            return user.has_perm('warehouses.view_godownmovement')
        return user.has_perm('warehouses.add_godownmovement')


class GodownSheetView(APIView):
    """Daily godown sheet (see warehouses.godown). GET ?date=; POST {date, values, counts, notes}."""
    permission_classes = [GodownSheetPermission]

    def _day(self, raw):
        import datetime
        return datetime.date.fromisoformat(raw or timezone.localdate().isoformat())

    def get(self, request):
        from .godown import day_sheet
        try:
            day = self._day(request.query_params.get('date'))
        except ValueError:
            return Response({'detail': 'date must be YYYY-MM-DD'}, status=400)
        return Response(day_sheet(day))

    def post(self, request):
        from .godown import day_sheet, save_day
        try:
            day = self._day(request.data.get('date'))
            summary = save_day(day, request.data.get('values'), request.data.get('counts'), request.user,
                               request.data.get('notes'), request.data.get('line_names'))
        except (ValueError, ArithmeticError) as exc:
            return Response({'detail': f'Could not save: {exc}'}, status=400)
        return Response({**day_sheet(day), 'saved': summary})


class DSRCorrectionPermission(BasePermission):
    """Correcting the Closing DSR needs the right to change sales entries (Hamza / KPO)."""

    def has_permission(self, request, view):
        user = request.user
        return bool(user and user.is_authenticated and (user.is_superuser or user.has_perm('distribution.change_actualsale')))


class DSRCorrectionView(APIView):
    """POST {date, values: {column: {row: change}}} -> the day sheet. See godown.save_dsr_corrections."""
    permission_classes = [DSRCorrectionPermission]

    def post(self, request):
        import datetime
        from .godown import day_sheet, save_dsr_corrections
        try:
            day = datetime.date.fromisoformat(request.data.get('date') or '')
            summary = save_dsr_corrections(day, request.data.get('values'), request.user)
        except (ValueError, ArithmeticError) as exc:
            return Response({'detail': f'Could not save: {exc}'}, status=400)
        return Response({**day_sheet(day), 'saved': summary})


class DSROnHandView(APIView):
    """POST {date, values: {column: M}} -> the day sheet. Hamza's closing on hand (godown.save_dsr_on_hand)."""
    permission_classes = [DSRCorrectionPermission]

    def post(self, request):
        import datetime
        from .godown import day_sheet, save_dsr_on_hand
        try:
            day = datetime.date.fromisoformat(request.data.get('date') or '')
            summary = save_dsr_on_hand(day, request.data.get('values'), request.user)
        except (ValueError, ArithmeticError) as exc:
            return Response({'detail': f'Could not save: {exc}'}, status=400)
        return Response({**day_sheet(day), 'saved': summary})


class GodownIssueView(APIView):
    """Kamran's DR-wise issuance / return (see godown.issue_sheet). GET ?date=; POST {date, values}."""
    permission_classes = [GodownSheetPermission]

    def get(self, request):
        import datetime
        from .godown import issue_sheet
        try:
            day = datetime.date.fromisoformat(request.query_params.get('date') or timezone.localdate().isoformat())
        except ValueError:
            return Response({'detail': 'date must be YYYY-MM-DD'}, status=400)
        return Response(issue_sheet(day))

    def post(self, request):
        import datetime
        from .godown import issue_sheet, save_issues
        try:
            day = datetime.date.fromisoformat(request.data.get('date') or '')
            summary = save_issues(day, request.data.get('values'), request.user)
        except (ValueError, ArithmeticError) as exc:
            return Response({'detail': f'Could not save: {exc}'}, status=400)
        return Response({**issue_sheet(day), 'saved': summary})


class DailyReviewPermission(BasePermission):
    """Read with the Closing DSR (godown viewers or sales-entry staff); setting targets needs the DSR right."""

    def has_permission(self, request, view):
        user = request.user
        if not user or not user.is_authenticated:
            return False
        if user.is_superuser or user.has_perm('distribution.change_actualsale'):
            return True
        return request.method in SAFE_METHODS and user.has_perm('warehouses.view_godownmovement')


class DailyReviewView(APIView):
    """Hamza's Daily Sales Review (see godown.daily_review). GET ?date=; POST {date, values} sets targets / ECD."""
    permission_classes = [DailyReviewPermission]

    def get(self, request):
        import datetime
        from .godown import daily_review
        try:
            day = datetime.date.fromisoformat(request.query_params.get('date') or timezone.localdate().isoformat())
        except ValueError:
            return Response({'detail': 'date must be YYYY-MM-DD'}, status=400)
        return Response(daily_review(day))

    def post(self, request):
        import datetime
        from .godown import daily_review, save_review_targets
        try:
            day = datetime.date.fromisoformat(request.data.get('date') or '')
            save_review_targets(day, request.data.get('values'), request.user)
        except (ValueError, ArithmeticError) as exc:
            return Response({'detail': f'Could not save: {exc}'}, status=400)
        return Response(daily_review(day))
