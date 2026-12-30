import csv

from django.db.models import Case, DecimalField, F, Sum, When
from django.http import HttpResponse
from django.utils import timezone
from django.db import transaction
from rest_framework import viewsets
from rest_framework.decorators import action
from django.contrib.auth.models import User
from rest_framework.exceptions import PermissionDenied
from rest_framework.parsers import JSONParser, MultiPartParser
from rest_framework.views import APIView
from rest_framework.response import Response

from accounts.permissions import RolePermission
from warehouses.models import StockLedgerEntry

from .bizom_upload import import_bizom_file
from .imports import TEMPLATE_COLUMNS, import_ptc_sales_file
from .actual_entry import adjustment_values, day_grid, save_adjustments, save_dashboard, save_entry
from .models import ActualSale, DRSettlement, PaymentReceipt, SalesOrder, SalesReturn, SalesTarget, Shop
from .serializers import (
    DRSettlementSerializer, PaymentReceiptSerializer, SalesOrderSerializer, SalesReturnSerializer,
    SalesTargetSerializer, ShopSerializer,
)


def _next_so_number():
    year = timezone.localdate().year
    seq = SalesOrder.objects.filter(so_number__startswith=f'SO-{year}-').count() + 1
    candidate = f'SO-{year}-{seq:05d}'
    while SalesOrder.objects.filter(so_number=candidate).exists():
        seq += 1
        candidate = f'SO-{year}-{seq:05d}'
    return candidate


class ShopViewSet(viewsets.ModelViewSet):
    """Shop lifecycle management (requirement doc, Distribution #2)."""
    queryset = Shop.objects.select_related('channel', 'dr', 'party').all()
    serializer_class = ShopSerializer
    permission_classes = [RolePermission]
    filterset_fields = ['channel', 'status', 'dr', 'channel__channel_type', 'area_type']
    search_fields = ['name', 'locality', 'contact_phone', 'address', 'bizom_outlet_id', 'beat']


class ActualSaleViewSet(viewsets.ReadOnlyModelViewSet):
    """
    The actual book (US-19). ``day/`` is the daily sales entry: GET the
    sheet for ?date=, POST {date, values} to save it — same layout as the
    distributor's ACTUAL SALE sheet — or POST {date, issuance} to save their
    ISSUANCE / RETURN rows instead (see distribution.actual_entry).
    """
    queryset = ActualSale.objects.select_related('dr', 'sku').all()
    permission_classes = [RolePermission]
    filterset_fields = ['date', 'dr', 'sku', 'bucket', 'source']

    def get_serializer_class(self):
        from rest_framework import serializers

        class _Serializer(serializers.ModelSerializer):
            class Meta:
                model = ActualSale
                fields = '__all__'
        return _Serializer

    @action(detail=False, methods=['get', 'post'])
    def day(self, request):
        import datetime

        raw = request.data.get('date') if request.method == 'POST' else request.query_params.get('date')
        try:
            day = datetime.date.fromisoformat(raw or timezone.localdate().isoformat())
        except ValueError:
            return Response({'detail': 'date must be YYYY-MM-DD'}, status=400)
        if request.method == 'POST':
            try:
                summary = {'rows_changed': 0, 'drs_updated': 0}
                with transaction.atomic():
                    if 'dashboard' in request.data:
                        save_dashboard(day, request.data.get('dashboard') or {}, request.user)
                    if 'adjustments' in request.data:
                        save_adjustments(day, request.data.get('adjustments') or {}, request.user)
                    if 'issuance' in request.data or 'values' in request.data:
                        summary = save_entry(day, request.user, issuance=request.data.get('issuance'),
                                             values=request.data.get('values'))
            except (KeyError, ValueError, ArithmeticError) as exc:
                return Response({'detail': f'Could not save: {exc}'}, status=400)
            return Response({**day_grid(day), 'saved': summary})
        return Response(day_grid(day))


    @action(detail=False, methods=['get', 'post'])
    def wholesale(self, request):
        """Mandi wholesale sheet: GET ?date= (daily entry) or ?month= (totals); POST {date, rows}."""
        import datetime

        from .wholesale import day_sheet, month_sheet, save_day as save_wholesale

        if request.method == 'GET' and request.query_params.get('month'):
            month = request.query_params['month']
            try:
                datetime.date.fromisoformat(f'{month}-01')
            except ValueError:
                return Response({'detail': 'month must be YYYY-MM'}, status=400)
            return Response(month_sheet(month))
        raw = request.data.get('date') if request.method == 'POST' else request.query_params.get('date')
        try:
            day = datetime.date.fromisoformat(raw or timezone.localdate().isoformat())
        except ValueError:
            return Response({'detail': 'date must be YYYY-MM-DD'}, status=400)
        if request.method == 'POST':
            try:
                summary = save_wholesale(day, request.data.get('rows') or {}, request.user)
            except (KeyError, ValueError, ArithmeticError, Shop.DoesNotExist) as exc:
                return Response({'detail': f'Could not save: {exc}'}, status=400)
            return Response({**day_sheet(day), 'saved': summary})
        return Response(day_sheet(day))

class DRSettlementViewSet(viewsets.ModelViewSet):
    """
    DR end-of-day cash settlement, laid out like the distributor's paper
    slip (KPO portion + DR portion, difference = short/excess).
    """
    queryset = DRSettlement.objects.select_related('dr__profile', 'warehouse').all()
    serializer_class = DRSettlementSerializer
    permission_classes = [RolePermission]
    filterset_fields = ['date', 'dr', 'warehouse']
    search_fields = ['dr__first_name', 'dr__profile__dr_code', 'remarks']
    ordering_fields = ['date', 'total_sale']

    def perform_create(self, serializer):
        serializer.save(created_by=self.request.user)

    @action(detail=False, methods=['get'])
    def adjustment(self, request):
        """?dr=&date=: the DR's Banam FMC / NC Rs from the Sale File's Adjustments tab, to fill the slip."""
        import datetime

        try:
            day = datetime.date.fromisoformat(request.query_params.get('date', ''))
            dr_id = int(request.query_params.get('dr', ''))
        except ValueError:
            return Response({'detail': 'dr and date (YYYY-MM-DD) are required'}, status=400)
        v = adjustment_values(day, dr_id).get(dr_id, {})
        return Response({'fmc': str(v.get('fmc', 0)), 'nc': str(v.get('nc', 0)), 'wasooli': str(v.get('wasooli', 0)),
                         'm': str(v.get('m', 0))})

    @action(detail=True, methods=['post'])
    def post_to_ledger(self, request, pk=None):
        settlement = self.get_object()
        if settlement.posted_entry_id:
            return Response({'detail': 'Already posted.'}, status=400)
        settlement.post_to_ledger(user=request.user)
        return Response(DRSettlementSerializer(settlement).data)


class SalesOrderViewSet(viewsets.ModelViewSet):
    """
    Sales orders (requirement doc, Distribution #3, #7, #8, #11). Lookup by
    shop/retailer/wholesale, channel, salesperson, warehouse for the
    various summary/history views is done via filterset_fields + `search`.
    """
    queryset = SalesOrder.objects.select_related('shop', 'channel', 'warehouse', 'dr').prefetch_related('lines__sku')
    serializer_class = SalesOrderSerializer
    permission_classes = [RolePermission]
    filterset_fields = ['shop', 'channel', 'warehouse', 'dr', 'status', 'source']
    search_fields = ['so_number', 'ptc_reference_number']
    ordering_fields = ['order_date', 'timestamp']

    def get_queryset(self):
        from accounts.ptc_view import is_ptc_view
        qs = super().get_queryset()
        if is_ptc_view(self.request.user):
            qs = qs.filter(source=SalesOrder.SOURCE_BIZOM_UPLOAD)   # PTC view: BIZOM invoices only
        return qs

    def perform_create(self, serializer):
        extra = {'created_by': self.request.user}
        if not serializer.validated_data.get('so_number'):
            extra['so_number'] = _next_so_number()
        if not serializer.validated_data.get('dr'):
            extra['dr'] = self.request.user
        serializer.save(**extra)

    @action(detail=True, methods=['post'])
    def confirm(self, request, pk=None):
        so = self.get_object()
        try:
            so.confirm(user=request.user)
        except ValueError as exc:
            return Response({'detail': str(exc)}, status=400)
        return Response(SalesOrderSerializer(so).data)

    @action(detail=False, methods=['post'], parser_classes=[MultiPartParser])
    def upload_ptc_sales(self, request):
        """Upload PTC/BIZOM sales data as .csv or .xlsx (requirement doc, Distribution #4)."""
        upload = request.FILES.get('file')
        if not upload:
            return Response({'detail': 'No file provided (expected multipart field "file").'}, status=400)
        try:
            result = import_ptc_sales_file(upload.file, upload.name, request.user)
        except ValueError as exc:
            return Response({'detail': str(exc)}, status=400)
        return Response(result)

    @action(detail=False, methods=['post'], parser_classes=[MultiPartParser])
    def upload_bizom(self, request):
        """
        Upload a BIZOM report exactly as downloaded: Outlet Order By SKU Report (.csv / .zip,
        invoices) or Customer List Report (.csv, outlets). See distribution/bizom_upload.py.
        """
        upload = request.FILES.get('file')
        if not upload:
            return Response({'detail': 'No file provided (expected multipart field "file").'}, status=400)
        try:
            result = import_bizom_file(upload.file, upload.name, request.user)
        except (ValueError, UnicodeDecodeError) as exc:
            return Response({'detail': str(exc)}, status=400)
        except Exception as exc:  # noqa: BLE001 - zip/csv errors from a wrong file
            if exc.__class__.__name__ in ('BadZipFile', 'Error'):
                return Response({'detail': f'Could not read the file: {exc}'}, status=400)
            raise
        result['file'] = upload.name
        return Response(result)

    @action(detail=False, methods=['post'])
    def map_bizom_sku(self, request):
        """Count a BIZOM SKU name the upload did not know under an existing SKU (kept as an alias)."""
        from catalog.models import SKU
        from .bizom_upload import _norm
        name = (request.data.get('name') or '').strip()
        sku = SKU.objects.filter(id=request.data.get('sku')).first()
        if not name or sku is None:
            return Response({'detail': 'Give the BIZOM name and the SKU to count it under.'}, status=400)
        names = [n for n in (sku.bizom_aliases or '').splitlines() if n.strip()]
        if _norm(name) not in {_norm(n) for n in names}:
            sku.bizom_aliases = '\n'.join(names + [name])
            sku.save(update_fields=['bizom_aliases'])
        return Response({'name': name, 'sku': sku.id, 'sku_name': sku.name})

    @action(detail=False, methods=['get'])
    def upload_template(self, request):
        """Download the fixed-column CSV template for the PTC sales upload."""
        response = HttpResponse(content_type='text/csv')
        response['Content-Disposition'] = 'attachment; filename="ptc_sales_upload_template.csv"'
        writer = csv.writer(response)
        writer.writerow(TEMPLATE_COLUMNS)
        writer.writerow([
            timezone.localdate().isoformat(), 'PTC-REF-0001', 'SGD_SGD_DR01', 'DD', 'NON_FILER',
            'SGD-HQ', 'Sample Retail Shop', 'DNH-20HL', '5', '1250.00',
        ])
        return response

    @action(detail=False, methods=['get'])
    def closing_summary(self, request):
        """Today's sales closing summary (requirement doc, Distribution #7)."""
        from django.db.models import F

        today = timezone.localdate()
        qs = self.filter_queryset(self.get_queryset()).filter(
            order_date=today, status=SalesOrder.STATUS_CONFIRMED
        )
        totals = qs.aggregate(
            total_quantity=Sum('lines__quantity'),
            total_value=Sum(F('lines__quantity') * F('lines__unit_price')),
        )
        return Response({
            'date': today,
            'order_count': qs.count(),
            'total_quantity': totals['total_quantity'] or 0,
            'total_value': totals['total_value'] or 0,
        })

    @action(detail=False, methods=['get'])
    def stock_movement_summary(self, request):
        """
        Daily distribution out/in stock summary (requirement doc,
        Distribution #9): sales dispatched out vs. sales returns received
        in, grouped by day and warehouse. ?date_from=&date_to=&warehouse=
        """
        qs = StockLedgerEntry.objects.filter(
            entry_type__in=[StockLedgerEntry.SALE_OUT, StockLedgerEntry.SALE_RETURN_IN]
        )
        date_from = request.query_params.get('date_from')
        date_to = request.query_params.get('date_to')
        warehouse = request.query_params.get('warehouse')
        if date_from:
            qs = qs.filter(created_at__date__gte=date_from)
        if date_to:
            qs = qs.filter(created_at__date__lte=date_to)
        if warehouse:
            qs = qs.filter(warehouse_id=warehouse)

        qty_field = DecimalField(max_digits=14, decimal_places=3)
        rows = (
            qs.values(date=F('created_at__date'), warehouse_name=F('warehouse__name'))
            .annotate(
                out_quantity=Sum(
                    Case(When(entry_type=StockLedgerEntry.SALE_OUT, then=-F('quantity_change')), default=0, output_field=qty_field)
                ),
                in_quantity=Sum(
                    Case(When(entry_type=StockLedgerEntry.SALE_RETURN_IN, then=F('quantity_change')), default=0, output_field=qty_field)
                ),
            )
            .order_by('-date', 'warehouse_name')
        )
        return Response(list(rows))

    @action(detail=False, methods=['get'])
    def stock_movement_history(self, request):
        """
        Daily distribution out/in stock history report (requirement doc,
        Distribution #10): the underlying line-item detail behind the
        summary above. ?date_from=&date_to=&warehouse=
        """
        qs = StockLedgerEntry.objects.filter(
            entry_type__in=[StockLedgerEntry.SALE_OUT, StockLedgerEntry.SALE_RETURN_IN]
        ).select_related('warehouse', 'sku')
        date_from = request.query_params.get('date_from')
        date_to = request.query_params.get('date_to')
        warehouse = request.query_params.get('warehouse')
        if date_from:
            qs = qs.filter(created_at__date__gte=date_from)
        if date_to:
            qs = qs.filter(created_at__date__lte=date_to)
        if warehouse:
            qs = qs.filter(warehouse_id=warehouse)

        rows = [
            {
                'date': entry.created_at.date(), 'warehouse_name': entry.warehouse.name,
                'sku_code': entry.sku.code, 'sku_name': entry.sku.name,
                'entry_type': entry.entry_type, 'quantity_change': entry.quantity_change,
                'reference': entry.reference,
            }
            for entry in qs.order_by('-created_at')[:500]
        ]
        return Response(rows)

    @action(detail=False, methods=['get'])
    def summary_by(self, request):
        """
        Sales summary grouped by salesperson, channel, brand/SKU or warehouse
        (requirement doc, Distribution #8). ?group_by=dr|channel|sku|brand|warehouse
        """
        group_map = {
            'dr': ('dr__id', 'dr__first_name', 'dr__last_name'),
            'channel': ('channel__id', 'channel__name'),
            'sku': ('lines__sku__id', 'lines__sku__code', 'lines__sku__name'),
            'brand': ('lines__sku__brand__id', 'lines__sku__brand__name'),
            'warehouse': ('warehouse__id', 'warehouse__name'),
        }
        group_by = request.query_params.get('group_by', 'channel')
        fields = group_map.get(group_by, group_map['channel'])

        from django.db.models import F

        qs = self.filter_queryset(self.get_queryset()).filter(status=SalesOrder.STATUS_CONFIRMED)
        rows = (
            qs.values(*fields)
            .annotate(
                total_quantity=Sum('lines__quantity'),
                total_value=Sum(F('lines__quantity') * F('lines__unit_price')),
            )
            .order_by('-total_value')
        )
        return Response(list(rows))


class SalesReturnViewSet(viewsets.ModelViewSet):
    """Add/change/view/delete sales returns (requirement doc, Distribution #5)."""
    queryset = SalesReturn.objects.select_related('shop', 'warehouse', 'sku', 'sales_order')
    serializer_class = SalesReturnSerializer
    permission_classes = [RolePermission]
    filterset_fields = ['shop', 'warehouse', 'sku']

    def perform_create(self, serializer):
        sales_return = serializer.save(created_by=self.request.user)
        sales_return.apply(user=self.request.user)


class PaymentReceiptViewSet(viewsets.ModelViewSet):
    """Payment receipts / collections (requirement doc, Distribution #6)."""
    queryset = PaymentReceipt.objects.select_related('shop', 'sales_order')
    serializer_class = PaymentReceiptSerializer
    permission_classes = [RolePermission]
    filterset_fields = ['shop', 'method']

    def perform_create(self, serializer):
        receipt = serializer.save(created_by=self.request.user)
        receipt.post_to_ledger(user=self.request.user)


class SalesTargetViewSet(viewsets.ModelViewSet):
    """DR-wise, channel-wise monthly targets (requirement doc + questionnaire #24)."""
    queryset = SalesTarget.objects.select_related('dr', 'channel')
    serializer_class = SalesTargetSerializer
    permission_classes = [RolePermission]
    filterset_fields = ['dr', 'channel', 'year', 'month']

    @action(detail=False, methods=['get'])
    def achievement(self, request):
        """Target vs. actual, per DR, for a given year/month."""
        from django.db.models import F

        year = request.query_params.get('year', timezone.localdate().year)
        month = request.query_params.get('month', timezone.localdate().month)

        targets = SalesTarget.objects.filter(year=year, month=month).select_related('dr', 'channel')
        rows = []
        for t in targets:
            actual = (
                SalesOrder.objects.filter(
                    dr=t.dr, channel=t.channel, status=SalesOrder.STATUS_CONFIRMED,
                    order_date__year=year, order_date__month=month,
                )
                .aggregate(total=Sum(F('lines__quantity')))['total']
                or 0
            )
            rows.append({
                'dr_id': t.dr_id,
                'dr_name': t.dr.get_full_name() or t.dr.username,
                'channel': t.channel.name,
                'target_volume_m': t.target_volume_m,
                'actual_volume': actual,
            })
        return Response(rows)


class TargetsView(APIView):
    """
    Targets screen (Haider / Mueed, 30 Dec 2026): see and type each DR's monthly target, or upload the team's
    own target sheet for the months chosen (distribution/targets.py). GET ?month=YYYY-MM lists one month;
    POST (multipart: file, months "2026-10,2026-11", picks JSON {row: dr id}, confirm 0/1) checks the sheet and,
    with confirm=1, saves it; PUT {dr, month, target_m} sets one DR's month.
    """
    parser_classes = [MultiPartParser, JSONParser]

    def _check(self, request, write):
        perm = 'distribution.add_salestarget' if write else 'distribution.view_salestarget'
        if not (request.user.is_superuser or request.user.has_perm(perm)):
            raise PermissionDenied()

    @staticmethod
    def _month(value):
        year, month = map(int, str(value).split('-'))
        if not 1 <= month <= 12:
            raise ValueError
        return year, month

    def get(self, request):
        from . import targets
        self._check(request, False)
        try:
            year, month = self._month(request.query_params.get('month') or timezone.localdate().strftime('%Y-%m'))
        except ValueError:
            return Response({'detail': 'month must be YYYY-MM'}, status=400)
        set_for = targets.month_targets(year, month)
        drs = [{**d, 'target_m': set_for.get(d['id'])} for d in targets.dr_list()]
        months = sorted({f'{y}-{m:02d}' for y, m in SalesTarget.objects.values_list('year', 'month').distinct()}, reverse=True)
        return Response({'month': f'{year}-{month:02d}', 'drs': drs, 'total': sum(v for v in set_for.values()),
                         'months_with_targets': months,
                         'can_edit': request.user.is_superuser or request.user.has_perm('distribution.add_salestarget')})

    def put(self, request):
        from . import targets
        self._check(request, True)
        try:
            year, month = self._month(request.data.get('month'))
            target = request.data.get('target_m')
            target = float(target) if target not in (None, '') else 0
            if target < 0:
                raise ValueError
        except (TypeError, ValueError):
            return Response({'detail': 'Give the month (YYYY-MM) and a target of 0 or more.'}, status=400)
        if not User.objects.filter(id=request.data.get('dr'), groups__name=targets.DR_GROUP).exists():
            return Response({'detail': 'Pick a DR.'}, status=400)
        targets.set_one(int(request.data['dr']), year, month, target, request.user)
        return Response({'ok': True})

    def post(self, request):
        import json

        from . import targets
        self._check(request, True)
        upload = request.FILES.get('file')
        if upload is None:
            return Response({'detail': 'Choose the target sheet (.xlsx).'}, status=400)
        try:
            months = [self._month(m) for m in str(request.data.get('months') or '').split(',') if m.strip()]
        except ValueError:
            return Response({'detail': 'Months must be YYYY-MM.'}, status=400)
        if not months:
            return Response({'detail': 'Pick the month(s) this sheet is for.'}, status=400)
        try:
            picks = json.loads(request.data.get('picks') or '{}')
            rows = targets.read_sheet(upload)
        except ValueError as exc:
            return Response({'detail': str(exc)}, status=400)
        except Exception:  # noqa: BLE001 - not an Excel file
            return Response({'detail': 'Could not read the file. Upload the target sheet as .xlsx.'}, status=400)
        matched, drs = targets.match_rows(rows, picks)
        open_rows = [r for r in matched if r['how'] in ('choose', 'not found', 'twice')]
        existing = {f'{y}-{m:02d}': SalesTarget.objects.filter(year=y, month=m).exists() for y, m in months}
        result = {'rows': matched, 'drs': drs, 'months': [f'{y}-{m:02d}' for y, m in months],
                  'replaces': [k for k, v in existing.items() if v], 'open': len(open_rows),
                  'total_m': sum(r['target_m'] or 0 for r in matched if r['dr'] and r['how'] != 'zero')}
        if str(request.data.get('confirm')) == '1':
            result['saved'] = targets.save_targets(matched, months, request.user)
        return Response(result)
