import datetime
from collections import defaultdict
from decimal import Decimal

from django.db.models import Case, CharField, Count, DecimalField, F, Max, Sum, Value, When
from django.db.models.functions import Coalesce
from django.utils import timezone
from rest_framework.permissions import IsAuthenticated
from rest_framework.response import Response
from rest_framework.views import APIView

from accounting.models import ChartOfAccount, Party, PartyBalance
from distribution.models import ActualSale, DRSettlement, SalesOrder, SalesOrderLine
from purchasing.models import PurchaseOrder
from catalog.models import SKU
from warehouses.models import StockLevel, Warehouse

from accounts.ptc_view import is_ptc_view

from .payout import dr_payout_rows

MONEY_FIELD = DecimalField(max_digits=16, decimal_places=2)
D0 = Decimal('0')


def _money_sum(expr):
    return Coalesce(Sum(expr, output_field=MONEY_FIELD), Value(0, output_field=MONEY_FIELD))


def available_months():
    """Months that have any sales in either book, newest first, as 'YYYY-MM'."""
    months = set()
    for d in ActualSale.objects.dates('date', 'month'):
        months.add(d.strftime('%Y-%m'))
    for d in SalesOrder.objects.dates('order_date', 'month'):
        months.add(d.strftime('%Y-%m'))
    return sorted(months, reverse=True)


def month_range(request):
    """
    The reporting month from ?month=YYYY-MM, defaulting to the latest month
    that has data (so a demo on loaded September data opens on September,
    not on an empty current month).
    """
    months = available_months()
    label = request.query_params.get('month') or (months[0] if months else timezone.localdate().strftime('%Y-%m'))
    year, month = map(int, label.split('-'))
    start = datetime.date(year, month, 1)
    end = (start + datetime.timedelta(days=32)).replace(day=1) - datetime.timedelta(days=1)
    return start, end, label, months


def _company_lines(start, end):
    return SalesOrderLine.objects.filter(
        sales_order__order_date__gte=start, sales_order__order_date__lte=end,
        sales_order__status=SalesOrder.STATUS_CONFIRMED,
    )


def _actual_rows(start, end):
    return ActualSale.objects.filter(date__gte=start, date__lte=end)


def _f(value):
    return float(value or 0)


class DashboardView(APIView):
    """
    Owner-facing dashboard (questionnaire #2: "Yes owner facing dashboard is
    mandatory"), now built around the two books: actual sales (what DRs
    physically sold) beside the company/BIZOM version (US-19), plus the
    Madam adjustment gap between them.
    """
    permission_classes = [IsAuthenticated]

    def get(self, request):
        start, end, label, months = month_range(request)
        # Mueed (29 Dec 2026): a daily view as well as the month. ?date=YYYY-MM-DD shows that one day.
        day = request.query_params.get('date')
        if day:
            try:
                start = end = datetime.date.fromisoformat(day)
            except ValueError:
                return Response({'detail': 'date must be YYYY-MM-DD'}, status=400)
            label = start.strftime('%Y-%m')
        company = _company_lines(start, end)
        actual = _actual_rows(start, end)

        company_tot = company.aggregate(m=_money_sum('quantity'), value=_money_sum(F('quantity') * F('unit_price')))
        actual_tot = actual.aggregate(
            m=_money_sum('quantity_m'), value=_money_sum(F('quantity_m') * F('unit_price')),
            cost=_money_sum(F('quantity_m') * F('sku__current_cost_price')),
        )

        settlements = DRSettlement.objects.filter(date__gte=start, date__lte=end)
        settle = defaultdict(lambda: D0)
        for s in settlements:
            settle['cash'] += s.total_cash
            settle['bank'] += s.total_bank
            settle['market_credit'] += s.market_credit
            settle['fbr'] += s.fbr
            settle['banam'] += s.total_banam
            settle['wasooli'] += s.madam_wasooli
            if s.difference > 0:
                settle['short'] += s.difference
            settle['count'] += 1

        by_warehouse = (
            StockLevel.objects.values('warehouse__name', 'warehouse__code')
            .annotate(m=_money_sum('quantity'), value=_money_sum(F('quantity') * F('sku__current_cost_price')))
            .order_by('warehouse__name')
        )
        stock_value = sum((row['value'] for row in by_warehouse), D0)
        adjusted_value = sum((row['value'] for row in by_warehouse if row['warehouse__code'] == 'SGD-ADJ'), D0)

        daily = defaultdict(lambda: {'actual_value': 0.0, 'company_value': 0.0, 'actual_m': 0.0, 'company_m': 0.0})
        for row in company.values(day=F('sales_order__order_date')).annotate(
                m=_money_sum('quantity'), value=_money_sum(F('quantity') * F('unit_price'))):
            daily[row['day']]['company_value'] = _f(row['value'])
            daily[row['day']]['company_m'] = _f(row['m'])
        for row in actual.values(day=F('date')).annotate(
                m=_money_sum('quantity_m'), value=_money_sum(F('quantity_m') * F('unit_price'))):
            daily[row['day']]['actual_value'] = _f(row['value'])
            daily[row['day']]['actual_m'] = _f(row['m'])

        brands = defaultdict(lambda: {'actual_m': 0.0, 'company_m': 0.0, 'actual_value': 0.0, 'company_value': 0.0})
        for row in company.values(brand=F('sku__brand__name')).annotate(
                m=_money_sum('quantity'), value=_money_sum(F('quantity') * F('unit_price'))):
            brands[row['brand']]['company_m'] = _f(row['m'])
            brands[row['brand']]['company_value'] = _f(row['value'])
        for row in actual.values(brand=F('sku__brand__name')).annotate(
                m=_money_sum('quantity_m'), value=_money_sum(F('quantity_m') * F('unit_price'))):
            brands[row['brand']]['actual_m'] = _f(row['m'])
            brands[row['brand']]['actual_value'] = _f(row['value'])

        channels = (
            company.values(channel=F('sales_order__channel__channel_type'))
            .annotate(m=_money_sum('quantity'), value=_money_sum(F('quantity') * F('unit_price')))
            .order_by('-m')
        )
        # Mueed (29 Dec 2026): quantity (M) first. Cigarettes (FMC) and Velo (NC) are kept apart, as the
        # Sale File does, since a Velo M is not a cigarette M.
        split = {}
        for book, qs, qty in (('actual', actual, 'quantity_m'), ('company', company, 'quantity')):
            for row in qs.values(cat=F('sku__category')).annotate(m=_money_sum(qty)):
                split[f"{book}_{(row['cat'] or 'FMC').lower()}_m"] = row['m']
        stock_split = {
            f"stock_{(r['sku__category'] or 'FMC').lower()}_m": r['m']
            for r in StockLevel.objects.exclude(warehouse__code='SGD-ADJ').values('sku__category')
            .annotate(m=_money_sum('quantity'))
        }

        receivable_parties = Party.objects.exclude(party_type=Party.SUPPLIER).values_list('id', flat=True)
        outstanding = PartyBalance.objects.filter(party_id__in=receivable_parties).aggregate(
            total=_money_sum('balance'))['total']

        # Mueed (29 Dec 2026): the low stock card opens a list of which products are low.
        # Low = under STOCK_DAYS (5) days of the average day's sale at Sargodha HQ (owner, 1 Jan 2027).
        from .owner import STOCK_DAYS, average_day
        avg, _days = average_day(timezone.localdate())
        low_stock = []
        hq = Warehouse.objects.filter(is_head_office=True).first()
        levels = dict(StockLevel.objects.filter(warehouse=hq).values_list('sku_id', 'quantity')) if hq else {}
        for sku in SKU.objects.filter(id__in=[k for k, v in avg.items() if v > 0]):
            per_day = Decimal(str(avg[sku.id]))
            minimum = (per_day * STOCK_DAYS).quantize(Decimal('0.001'))
            on_hand = levels.get(sku.id, D0)
            if on_hand < minimum:
                low_stock.append({
                    'sku': sku.name, 'code': sku.code, 'category': sku.category,
                    'warehouse': hq.name, 'on_hand': on_hand, 'minimum': minimum,
                    'short': minimum - on_hand,
                    'days_left': round(_f(max(on_hand, D0) / per_day), 1),
                })
        low_stock.sort(key=lambda r: (r['days_left'] is None, r['days_left'] or 0))
        low_stock_count = len(low_stock)

        revenue = actual_tot['value']
        return Response({
            'month': label,
            'months': months,
            'date': start.isoformat() if day else '',
            'latest_day': max(daily).isoformat() if daily else '',
            **{k: split.get(k, D0) for k in ('actual_fmc_m', 'actual_nc_m', 'company_fmc_m', 'company_nc_m')},
            **{k: stock_split.get(k, D0) for k in ('stock_fmc_m', 'stock_nc_m')},
            'actual_sales_value': revenue,
            'actual_sales_m': actual_tot['m'],
            'company_sales_value': company_tot['value'],
            'company_sales_m': company_tot['m'],
            'gap_value': company_tot['value'] - revenue,
            'gap_m': company_tot['m'] - actual_tot['m'],
            'gross_profit': revenue - actual_tot['cost'],
            'gross_margin_pct': round(_f(revenue - actual_tot['cost']) / _f(revenue) * 100, 2) if revenue else 0,
            'net_profit': _net_profit(start, end),
            'stock_value': stock_value,
            'adjusted_stock_value': adjusted_value,
            'stock_by_warehouse': [
                {'warehouse': r['warehouse__name'], 'code': r['warehouse__code'], 'm': r['m'], 'value': r['value']}
                for r in by_warehouse
            ],
            'settlements': {k: v for k, v in settle.items()},
            'outstanding_receivables': outstanding,
            'open_purchase_orders': PurchaseOrder.objects.exclude(
                status__in=[PurchaseOrder.STATUS_RECEIVED, PurchaseOrder.STATUS_CANCELLED]).count(),
            'low_stock_alerts': low_stock_count,
            'low_stock': low_stock,
            'daily': [{'day': day.isoformat(), **vals} for day, vals in sorted(daily.items())],
            'brands': sorted(
                [{'brand': b, **vals} for b, vals in brands.items()], key=lambda r: -r['company_value'],
            ),
            'channels': [{'channel': r['channel'], 'm': r['m'], 'value': r['value']} for r in channels],
        })


def _net_profit(start, end):
    """Income less expenses from the general ledger for the month (actual book)."""
    from accounting.models import JournalLine

    lines = JournalLine.objects.filter(entry__date__gte=start, entry__date__lte=end)
    income = lines.filter(account__account_type=ChartOfAccount.TYPE_INCOME).aggregate(
        c=_money_sum('credit'), d=_money_sum('debit'))
    expense = lines.filter(account__account_type=ChartOfAccount.TYPE_EXPENSE).aggregate(
        c=_money_sum('credit'), d=_money_sum('debit'))
    return (income['c'] - income['d']) - (expense['d'] - expense['c'])


class CompanyVsActualView(APIView):
    """
    US-19: actual sales beside the company (BIZOM) version, grouped by DR,
    brand, SKU or day. The gap is the Madam adjustment: positive = invoiced
    in BIZOM but not physically sold (Banam).
    """
    permission_classes = [IsAuthenticated]

    GROUPS = {
        'dr': ('sales_order__dr__profile__dr_code', 'dr__profile__dr_code'),
        'brand': ('sku__brand__name', 'sku__brand__name'),
        'sku': ('sku__name', 'sku__name'),
        'day': ('sales_order__order_date', 'date'),
        # Shop-sale and mandi devices count as their own channel on both books.
        'channel': (
            Case(When(sales_order__dr__profile__sales_channel__in=['SHOP', 'MANDI'],
                      then=F('sales_order__dr__profile__sales_channel')),
                 default=F('sales_order__channel__channel_type'), output_field=CharField()),
            'channel_type',
        ),
        'fso': ('sales_order__dr__profile__supervisor__dr_code', 'dr__profile__supervisor__dr_code'),
    }

    def get(self, request):
        start, end, label, months = month_range(request)
        group = request.query_params.get('group', 'dr')
        if group not in self.GROUPS:
            group = 'dr'
        company_key, actual_key = self.GROUPS[group]
        company_lines = _company_lines(start, end).annotate(channel_key=self.GROUPS['channel'][0])
        actual = _actual_rows(start, end)
        # Optional filters so a channel can be matched with BIZOM brand-wise / DR-wise, for a month or one day.
        day = request.query_params.get('date')
        if day:
            company_lines = company_lines.filter(sales_order__order_date=day)
            actual = actual.filter(date=day)
        channel = request.query_params.get('channel')
        if channel:
            company_lines = company_lines.filter(channel_key=channel)
            actual = actual.filter(channel_type=channel)
        rows = defaultdict(lambda: {'company_m': D0, 'company_value': D0, 'actual_m': D0, 'actual_value': D0,
                                    'assumed': False})
        company_expr = F(company_key) if isinstance(company_key, str) else company_key
        for r in company_lines.values(key=company_expr).annotate(
                m=_money_sum('quantity'), value=_money_sum(F('quantity') * F('unit_price'))):
            rows[r['key']]['company_m'] = r['m']
            rows[r['key']]['company_value'] = r['value']
        if actual_key:
            for r in actual.values(key=F(actual_key)).annotate(
                    m=_money_sum('quantity_m'), value=_money_sum(F('quantity_m') * F('unit_price'))):
                rows[r['key']]['actual_m'] = r['m']
                rows[r['key']]['actual_value'] = r['value']
            if group == 'dr':
                for key in actual.filter(source=ActualSale.SOURCE_BIZOM_ASSUMED).values_list(
                        actual_key, flat=True).distinct():
                    rows[key]['assumed'] = True

        labels = {}
        if group == 'dr':
            from django.contrib.auth.models import User
            for code, first in User.objects.filter(profile__dr_code__in=list(rows)).values_list(
                    'profile__dr_code', 'first_name'):
                labels[code] = first

        if group == 'channel':
            from distribution.channels import LABELS
            for key in rows:
                labels[key] = LABELS.get(key, key or 'Not tagged')

        if group == 'fso':
            from accounts.models import UserProfile
            for code, first in UserProfile.objects.filter(dr_code__in=[k for k in rows if k]).values_list(
                    'dr_code', 'user__first_name'):
                labels[code] = first
            for key in rows:
                if not key:  # no supervisor, or the generic demo FSO with no code
                    labels[key] = 'No FSO assigned yet'

        out = []
        totals = defaultdict(lambda: D0)
        for key, vals in rows.items():
            gap_m = vals['company_m'] - vals['actual_m']
            gap_value = vals['company_value'] - vals['actual_value']
            out.append({
                'key': str(key), 'label': labels.get(key, str(key)), **vals,
                'gap_m': gap_m, 'gap_value': gap_value,
                'gap_pct': round(_f(gap_value) / _f(vals['company_value']) * 100, 1) if vals['company_value'] else None,
            })
            for field in ('company_m', 'company_value', 'actual_m', 'actual_value'):
                totals[field] += vals[field]
        totals['gap_m'] = totals['company_m'] - totals['actual_m']
        totals['gap_value'] = totals['company_value'] - totals['actual_value']
        sort_key = (lambda r: r['key']) if group in ('day', 'dr', 'fso') else (lambda r: -r['company_value'])
        if group == 'channel':
            from distribution.channels import ORDER
            sort_key = lambda r: ORDER.index(r['key']) if r['key'] in ORDER else len(ORDER)  # noqa: E731
        return Response({
            'month': label, 'months': months, 'group': group, 'date': day or '', 'channel': channel or '',
            'rows': sorted(out, key=sort_key), 'totals': totals,
        })


class DRPayoutView(APIView):
    """DR monthly salary + commission (distributor's revised salary structure and commission sheet)."""
    permission_classes = [IsAuthenticated]

    def get(self, request):
        start, _end, label, months = month_range(request)
        rows = dr_payout_rows(start.year, start.month)
        totals = defaultdict(lambda: D0)
        for row in rows:
            for field in ('actual_m', 'salary_total', 'commission', 'total_payable'):
                totals[field] += row[field]
        return Response({'month': label, 'months': months, 'rows': rows, 'totals': totals})


class MadamRegisterView(APIView):
    """
    Day-by-day Madam adjustments from DR settlements (Banam: invoiced, not
    sold; Wasooli: sold, not invoiced) with the running balance, and the
    stock currently held in the adjusted-stock godown.
    """
    permission_classes = [IsAuthenticated]

    def get(self, request):
        start, end, label, months = month_range(request)
        days = (
            DRSettlement.objects.filter(date__gte=start, date__lte=end)
            .values('date')
            .annotate(
                banam_fmc=_money_sum('madam_banam_fmc'), banam_nc=_money_sum('madam_banam_nc'),
                wasooli=_money_sum('madam_wasooli'), total_sale=_money_sum('total_sale'),
            )
            .order_by('date')
        )
        running = D0
        out = []
        for d in days:
            net = d['banam_fmc'] + d['banam_nc'] - d['wasooli']
            running += net
            out.append({**d, 'net': net, 'running': running})
        held = (
            StockLevel.objects.filter(warehouse__code='SGD-ADJ', quantity__gt=0)
            .values(sku_name=F('sku__name'), brand=F('sku__brand__name'))
            .annotate(m=_money_sum('quantity'), value=_money_sum(F('quantity') * F('sku__current_cost_price')))
            .order_by('-value')
        )
        return Response({'month': label, 'months': months, 'days': out, 'adjusted_stock': list(held)})


# SD-20 columns, in the order of PTC's Daily Sales Register (distributor's
# "S-D 20" / "TOTAL BRAND SUMMARY" sheets), mapped to our sale channels.
SD20_SALE_COLUMNS = [
    ('dsd', 'DSD Main Town', 'DD'),
    ('vdsd', 'VDSD Main Town', 'VDD'),
    ('scattered', 'Scattered W/S Main Town', 'WS'),
    ('mandi', 'W/S Mandi', 'MANDI'),
    ('village', 'W/S Village', 'VWS'),
    ('army', 'Army / Outstation', None),   # distributor: stays empty (2 Dec 2026)
    ('shop', 'Shop Sales', 'SHOP'),
]


class SD20View(APIView):
    """
    SD-20, PTC's Daily Sales Register (team request 30 Nov 2026), day by day
    for one SKU or all: Balance, Received, Transfers, sales by channel (DSD /
    VDSD / scattered / mandi / village / army / shop), total and to-date sales,
    free/scheme stock, adjustments and closing balance, in M.

    book=actual (default) is built from the sale file (actual book) and the
    physical stock ledger of the Sargodha godown (incl. the Madam godown,
    which is in the same building). book=company uses BIZOM sales instead,
    the version PTC sees, so it can be matched with their company DSR.
    """
    permission_classes = [IsAuthenticated]

    def get(self, request):
        from catalog.models import SKU
        from warehouses.models import StockLedgerEntry, Warehouse

        start, end, label, months = month_range(request)
        ptc = is_ptc_view(request.user)
        book = 'company' if ptc or request.query_params.get('book') == 'company' else 'actual'
        sku_param = request.query_params.get('sku', 'all')
        skus = SKU.objects.all()
        if sku_param in ('fmc', 'nc'):
            skus = skus.filter(category=sku_param.upper())
        elif sku_param != 'all':
            skus = skus.filter(pk=sku_param)
        sku_ids = list(skus.values_list('id', flat=True))
        warehouses = list(Warehouse.objects.filter(code__in=['SGD-HQ', 'SGD-ADJ']).values_list('id', flat=True))

        ledger = StockLedgerEntry.objects.filter(warehouse_id__in=warehouses, sku_id__in=sku_ids)
        opening = ledger.filter(created_at__date__lt=start).aggregate(q=Sum('quantity_change'))['q'] or D0
        opening += ledger.filter(created_at__date=start, entry_type=StockLedgerEntry.OPENING_BALANCE).aggregate(
            q=Sum('quantity_change'))['q'] or D0
        moves = defaultdict(lambda: defaultdict(lambda: D0))   # day -> kind -> M
        for row in (ledger.filter(created_at__date__gte=start, created_at__date__lte=end)
                    .exclude(entry_type=StockLedgerEntry.OPENING_BALANCE)
                    .annotate(day=F('created_at__date')).values('day', 'entry_type')
                    .annotate(q=Sum('quantity_change'))):
            kind = {
                StockLedgerEntry.PURCHASE_IN: 'received', StockLedgerEntry.PURCHASE_RETURN_OUT: 'received',
                StockLedgerEntry.TRANSFER_IN: 'transfers', StockLedgerEntry.TRANSFER_OUT: 'transfers',
                StockLedgerEntry.SALE_OUT: 'sales_ledger', StockLedgerEntry.SALE_RETURN_IN: 'sales_ledger',
            }.get(row['entry_type'], 'adjustments')
            moves[row['day']][kind] += row['q']

        # Free / scheme stock from PTC, entered on the godown sheet: its own column, not an adjustment.
        from warehouses.models import GodownMovement
        for row in (GodownMovement.objects.filter(date__gte=start, date__lte=end, sku_id__in=sku_ids,
                                                  kind=GodownMovement.KIND_FREE)
                    .values('date').annotate(q=Sum('quantity'))):
            moves[row['date']]['free_stock'] += row['q']
            moves[row['date']]['adjustments'] -= row['q']

        sales = defaultdict(lambda: defaultdict(lambda: D0))   # day -> channel -> M
        if book == 'actual':
            for row in (ActualSale.objects.filter(date__gte=start, date__lte=end, sku_id__in=sku_ids)
                        .values('date', 'channel_type').annotate(q=Sum('quantity_m'))):
                sales[row['date']][row['channel_type']] += row['q']
        else:
            channel = CompanyVsActualView.GROUPS['channel'][0]
            for row in (_company_lines(start, end).filter(sku_id__in=sku_ids).annotate(ch=channel)
                        .values('sales_order__order_date', 'ch').annotate(q=Sum('quantity'))):
                sales[row['sales_order__order_date']][row['ch']] += row['q']

        rows, balance, todate = [], opening, D0
        totals = defaultdict(lambda: D0)
        day = start
        while day <= end:
            m, s = moves[day], sales[day]
            row = {'date': day.isoformat(), 'weekday': day.strftime('%A'), 'balance': balance,
                   'received': m['received'], 'transfers': m['transfers']}
            total = D0
            for key, _label, ch in SD20_SALE_COLUMNS:
                row[key] = s[ch] if ch else D0
                total += row[key]
            todate += total
            row.update({'total_sales': total, 'todate_sales': todate, 'free_stock': m['free_stock'],
                        'adjustments': m['adjustments']})
            if book == 'actual':
                # Closing straight from the ledger, so it always equals the next day's balance.
                closing = (balance + m['received'] + m['transfers'] + m['sales_ledger'] + m['adjustments']
                           + m['free_stock'])
                row['unposted_sales'] = total + m['sales_ledger']   # sale-file rows with no stock movement
            else:
                closing = balance + m['received'] + m['transfers'] - total + m['adjustments'] + m['free_stock']
            row['closing'] = closing
            for key in ('received', 'transfers', 'total_sales', 'free_stock', 'adjustments',
                        *[c[0] for c in SD20_SALE_COLUMNS]):
                totals[key] += row[key]
            rows.append(row)
            balance = closing
            day += datetime.timedelta(days=1)
        totals.update({'balance': opening, 'closing': balance, 'todate_sales': todate})

        sku_options = [{'id': s.id, 'name': s.name, 'brand': s.brand.name}
                       for s in SKU.objects.select_related('brand').order_by('category', 'brand__name', 'name')]
        if ptc:
            # PTC view: BIZOM sales and PTC receipts only, no stock balance (the system's opening
            # is the physical godown, not the company book).
            hidden = ('balance', 'closing', 'adjustments', 'unposted_sales')
            rows = [{k: v for k, v in r.items() if k not in hidden} for r in rows]
            totals = {k: v for k, v in totals.items() if k not in hidden}
        return Response({
            'month': label, 'months': months, 'book': book, 'sku': sku_param, 'skus': sku_options,
            'sale_columns': [{'key': k, 'label': lbl} for k, lbl, _ch in SD20_SALE_COLUMNS],
            'rows': rows, 'totals': totals,
        })


class RTMView(APIView):
    """
    RTM (Route to Market) compliance, DR-wise and SKU-wise (team request
    11 Dec 2026; How_PTC_Distributor_Works.docx): an outlet that buys a SKU
    from a DR once in the period is a Unique Handler of that SKU; one that
    buys it on four or more separate days is an Active Handler.

    Built from BIZOM invoices (company book), which carry the outlet; a
    "purchase" is a day with invoices for that outlet, DR and SKU (several
    invoices on one day count once, Awais 11 Dec 2026). Month to date:
    ?month=YYYY-MM, optionally ?date= to stop at that day. ?scope=day shows
    only outlets billed on that day (their active status still MTD), since
    the team tracks RTM daily and reads it as MTD.
    """
    permission_classes = [IsAuthenticated]
    ACTIVE_MIN = 4

    def get(self, request):
        from django.contrib.auth.models import User

        from catalog.models import SKU
        from distribution.actual_entry import column_for_sku, entry_columns

        start, end, label, months = month_range(request)
        day = request.query_params.get('date')
        if day:
            end = min(end, datetime.date.fromisoformat(day))
        scope = 'day' if request.query_params.get('scope') == 'day' and day else 'mtd'
        columns = entry_columns()
        sku_col = {s.id: column_for_sku(s, columns) for s in SKU.objects.all()}

        visits = defaultdict(set)   # (dr, shop, column) -> purchase days
        for r in (_company_lines(start, end)
                  .values_list('sales_order__dr_id', 'sales_order__shop_id', 'sku_id', 'sales_order__order_date')
                  .distinct()):
            dr_id, shop_id, sku_id, d = r
            col = sku_col.get(sku_id)
            if col and shop_id:
                visits[(dr_id, shop_id, col)].add(d)

        cells = defaultdict(lambda: defaultdict(lambda: {'unique': 0, 'active': 0}))
        dr_outlets = defaultdict(set)
        dr_active_outlets = defaultdict(set)
        col_tot = defaultdict(lambda: {'unique': 0, 'active': 0})
        for (dr_id, shop_id, col), days in visits.items():
            if scope == 'day' and end not in days:
                continue
            active = len(days) >= self.ACTIVE_MIN
            cells[dr_id][col]['unique'] += 1
            col_tot[col]['unique'] += 1
            dr_outlets[dr_id].add(shop_id)
            if active:
                cells[dr_id][col]['active'] += 1
                col_tot[col]['active'] += 1
                dr_active_outlets[dr_id].add(shop_id)

        drs = (User.objects.filter(id__in=list(cells)).select_related('profile')
               .order_by('profile__dr_code'))
        rows = [{
            'dr_id': u.id, 'code': u.profile.dr_code, 'name': u.first_name or u.username,
            'cells': cells[u.id], 'outlets': len(dr_outlets[u.id]), 'active_outlets': len(dr_active_outlets[u.id]),
        } for u in drs]
        return Response({
            'month': label, 'months': months, 'through': end.isoformat(), 'active_min': self.ACTIVE_MIN,
            'scope': scope,
            'columns': [{k: c[k] for k in ('key', 'label', 'section', 'group')} for c in columns],
            'rows': rows, 'column_totals': col_tot,
            'outlets': len(set().union(*dr_outlets.values())) if dr_outlets else 0,
        })


def _shift_month(d, months):
    """First day of the month `months` away from d's month."""
    idx = d.year * 12 + d.month - 1 + months
    return datetime.date(idx // 12, idx % 12 + 1, 1)


def _same_days(month_start, n_days):
    """Days 1..n of the month starting month_start, clipped to that month's length."""
    last = (_shift_month(month_start, 1) - datetime.timedelta(days=1)).day
    return month_start, month_start.replace(day=min(n_days, last))


class ScorecardView(APIView):
    """
    Sales scorecard (Awais, 11 Dec 2026): this month to date SKU-wise or
    channel-wise beside the same days of last month, of the last quarter
    (average of the previous calendar quarter's three months; Hamza, 22 Dec 2026:
    "now it's Q4, so last quarter means Q3, i.e. July, Aug and Sep") and of the
    same month last year,
    so the month's gaps can be filled in time. The DR targets are one total
    per DR (their target sheet), so they are compared once, with the sales of
    the DRs that have a target: achievement, gap and M needed per day left.

    ?month=YYYY-MM, ?date= (through; default the last day with sales),
    ?by=sku|channel, ?book=company (BIZOM, default) | actual. Volume in M.
    """
    permission_classes = [IsAuthenticated]

    def _volumes(self, book, by, start, end, sku_col):
        out = defaultdict(lambda: D0)
        if book == 'actual':
            qs = _actual_rows(start, end)
            if by == 'channel':
                for r in qs.values('channel_type').annotate(q=Sum('quantity_m')):
                    out[r['channel_type'] or 'DD'] += r['q']
            else:
                for r in qs.values('sku_id').annotate(q=Sum('quantity_m')):
                    col = sku_col.get(r['sku_id'])
                    if col:
                        out[col] += r['q']
        else:
            qs = _company_lines(start, end)
            if by == 'channel':
                qs = qs.annotate(ch=CompanyVsActualView.GROUPS['channel'][0])
                for r in qs.values('ch').annotate(q=Sum('quantity')):
                    out[r['ch'] or 'DD'] += r['q']
            else:
                for r in qs.values('sku_id').annotate(q=Sum('quantity')):
                    col = sku_col.get(r['sku_id'])
                    if col:
                        out[col] += r['q']
        return out

    def get(self, request):
        from catalog.models import SKU
        from distribution.actual_entry import column_for_sku, entry_columns
        from distribution.channels import LABELS, ORDER
        from distribution.models import SalesTarget

        start, month_end, label, months = month_range(request)
        by = 'channel' if request.query_params.get('by') == 'channel' else 'sku'
        book = 'actual' if request.query_params.get('book') == 'actual' and not is_ptc_view(request.user) else 'company'
        day = request.query_params.get('date')
        if day:
            through = min(month_end, datetime.date.fromisoformat(day))
        else:
            if book == 'actual':
                last = _actual_rows(start, month_end).aggregate(d=Max('date'))['d']
            else:
                last = _company_lines(start, month_end).aggregate(d=Max('sales_order__order_date'))['d']
            through = last or min(month_end, timezone.localdate())
        n = through.day

        columns = entry_columns()
        sku_col = {s.id: column_for_sku(s, columns) for s in SKU.objects.all()}
        vol = lambda a, b: self._volumes(book, by, a, b, sku_col)  # noqa: E731

        current = vol(start, through)
        lm_start = _shift_month(start, -1)
        last_month = vol(*_same_days(lm_start, n))
        last_month_full = vol(lm_start, start - datetime.timedelta(days=1))
        # Last quarter: the previous calendar quarter (Q1 Jan-Mar ... Q4 Oct-Dec), averaged
        # over its months that have sales.
        quarter_sum = defaultdict(lambda: D0)
        quarter_months, quarter_used = [], 0
        prev_quarter = _shift_month(start.replace(month=3 * ((start.month - 1) // 3) + 1), -3)
        for offset in (0, 1, 2):
            ms = _shift_month(prev_quarter, offset)
            quarter_months.append(ms.strftime('%Y-%m'))
            v = vol(*_same_days(ms, n))
            if v:
                quarter_used += 1
                for k, q in v.items():
                    quarter_sum[k] += q
        quarter = defaultdict(lambda: D0, {k: q / quarter_used for k, q in quarter_sum.items()} if quarter_used else {})
        ly_start = _shift_month(start, -12)
        last_year = vol(*_same_days(ly_start, n))

        days_left = (month_end - through).days
        dr_targets = dict(SalesTarget.objects.filter(year=start.year, month=start.month)
                          .values('dr_id').annotate(q=Sum('target_volume_m')).values_list('dr_id', 'q'))
        target_total = sum(dr_targets.values(), D0)
        if book == 'actual':
            target_sales = _actual_rows(start, through).filter(dr_id__in=list(dr_targets)).aggregate(q=Sum('quantity_m'))['q']
        else:
            target_sales = _company_lines(start, through).filter(
                sales_order__dr_id__in=list(dr_targets)).aggregate(q=Sum('quantity'))['q']
        target_sales = target_sales or D0
        gap = max(target_total - target_sales, D0)
        target = {
            'drs': len(dr_targets), 'target': target_total, 'sales': target_sales,
            'achievement_pct': round(_f(target_sales) / _f(target_total) * 100, 1) if target_total else None,
            'gap': gap, 'per_day_needed': round(_f(gap) / days_left, 3) if days_left else None,
            # pace: where the month ends if the rest of it goes like the days so far
            'projected': round(_f(target_sales) / n * (month_end.day), 3) if n else None,
        } if dr_targets else None

        def pct(cur, base):
            return round(_f(cur - base) / _f(base) * 100, 1) if base else None

        if by == 'channel':
            keys = [k for k in ORDER if any(k in d for d in (current, last_month, quarter, last_year))]
            keys += [k for k in set(current) | set(last_month) | set(quarter) | set(last_year) if k not in keys]
            meta = {k: {'label': LABELS.get(k, k), 'section': '', 'group': ''} for k in keys}
        else:
            keys = [c['key'] for c in columns]
            meta = {c['key']: {'label': c['label'], 'section': c['section'], 'group': c['group']} for c in columns}

        def row(key, cur, lm, q, ly, lmf):
            r = {'key': key, **meta.get(key, {'label': key, 'section': '', 'group': ''}),
                 'current': cur, 'last_month': lm, 'last_month_pct': pct(cur, lm),
                 'last_quarter': round(q, 3), 'last_quarter_pct': pct(cur, q),
                 'last_year': ly, 'last_year_pct': pct(cur, ly), 'last_month_full': lmf,
                 # what is still needed to finish level with last month's full total
                 'to_match_last_month': max(lmf - cur, D0)}
            return r

        rows = [row(k, current[k], last_month[k], quarter[k], last_year[k], last_month_full[k]) for k in keys]
        rows = [r for r in rows if any(_f(r[f]) for f in ('current', 'last_month', 'last_quarter', 'last_year'))]
        tot = lambda d: sum(d.values(), D0)  # noqa: E731
        sections = {}
        if by == 'sku':
            for sec in ('FMC', 'NC'):
                ks = [c['key'] for c in columns if c['section'] == sec]
                pick = lambda d: sum((d[k] for k in ks), D0)  # noqa: E731
                sections[sec] = row(sec, pick(current), pick(last_month), pick(quarter), pick(last_year),
                                    pick(last_month_full))
        total = row('total', tot(current), tot(last_month), tot(quarter), tot(last_year), tot(last_month_full))

        def has(ms, me):
            return (_actual_rows(ms, me).exists() if book == 'actual' else _company_lines(ms, me).exists())

        return Response({
            'month': label, 'months': months, 'by': by, 'book': book,
            'through': through.isoformat(), 'days': n, 'days_left': days_left,
            'periods': {
                'last_month': {'label': lm_start.strftime('%b %Y'), 'has_data': has(*_same_days(lm_start, n))},
                'last_quarter': {'label': f"Q{(prev_quarter.month - 1) // 3 + 1} {prev_quarter.year} "
                                          f"({prev_quarter:%b}–{_shift_month(prev_quarter, 2):%b})",
                                 'has_data': quarter_used > 0, 'months_with_data': quarter_used},
                'last_year': {'label': ly_start.strftime('%b %Y'), 'has_data': has(*_same_days(ly_start, n))},
            },
            'rows': rows, 'sections': sections, 'total': total, 'target': target,
        })


class PtcDashboardView(APIView):
    """
    Dashboard of the "PTC View" login (owner, 21 Dec 2026): the month exactly as
    BIZOM has it, from the BIZOM invoices only (company book), beside PTC's own
    deliveries. Volume by day, brand, channel and DR (with FSO and target), outlets
    billed and top outlets. Nothing from the actual book or the Madam adjustment.
    """
    permission_classes = [IsAuthenticated]

    def get(self, request):
        from distribution.models import SalesTarget
        from purchasing.models import PurchaseOrderLine

        months = sorted({d.strftime('%Y-%m') for d in SalesOrder.objects.filter(
            source=SalesOrder.SOURCE_BIZOM_UPLOAD, status=SalesOrder.STATUS_CONFIRMED).dates('order_date', 'month')},
            reverse=True)
        label = request.query_params.get('month') or (months[0] if months else timezone.localdate().strftime('%Y-%m'))
        year, month = map(int, label.split('-'))
        start = datetime.date(year, month, 1)
        end = (start + datetime.timedelta(days=32)).replace(day=1) - datetime.timedelta(days=1)

        lines = (_company_lines(start, end).filter(sales_order__source=SalesOrder.SOURCE_BIZOM_UPLOAD)
                 .annotate(ch=CompanyVsActualView.GROUPS['channel'][0]))
        value = F('quantity') * F('unit_price')
        tot = lines.aggregate(m=_money_sum('quantity'), value=_money_sum(value))
        orders = SalesOrder.objects.filter(order_date__gte=start, order_date__lte=end,
                                           source=SalesOrder.SOURCE_BIZOM_UPLOAD, status=SalesOrder.STATUS_CONFIRMED)

        def grouped(key, order='-m'):
            return [{'key': r['k'], 'm': r['m'], 'value': r['value']} for r in
                    lines.values(k=F(key) if isinstance(key, str) else key).annotate(m=_money_sum('quantity'), value=_money_sum(value)).order_by(order)]

        targets = defaultdict(lambda: D0)
        for t in SalesTarget.objects.filter(year=year, month=month).values('dr_id').annotate(q=Sum('target_volume_m')):
            targets[t['dr_id']] = t['q']
        drs = []
        for r in (lines.values('sales_order__dr_id', 'sales_order__dr__first_name', 'sales_order__dr__last_name',
                               'sales_order__dr__profile__dr_code', 'sales_order__dr__profile__supervisor__user__first_name')
                  .annotate(m=_money_sum('quantity'), value=_money_sum(value),
                            outlets=Count('sales_order__shop', distinct=True))
                  .order_by('sales_order__dr__profile__dr_code')):
            target = targets.get(r['sales_order__dr_id'], D0)
            drs.append({
                'code': r['sales_order__dr__profile__dr_code'] or '',
                'name': f"{r['sales_order__dr__first_name'] or ''} {r['sales_order__dr__last_name'] or ''}".strip(),
                'fso': r['sales_order__dr__profile__supervisor__user__first_name'] or '',
                'm': r['m'], 'value': r['value'], 'outlets': r['outlets'], 'target': target,
                'achievement_pct': round(_f(r['m']) / _f(target) * 100, 1) if target else None,
            })

        top_outlets = [{'name': r['sales_order__shop__name'], 'channel': r['ch'], 'm': r['m'], 'value': r['value']}
                       for r in lines.values('sales_order__shop__name', 'ch')
                       .annotate(m=_money_sum('quantity'), value=_money_sum(value)).order_by('-value')[:10]]

        received = (PurchaseOrderLine.objects
                    .filter(purchase_order__status=PurchaseOrder.STATUS_RECEIVED,
                            purchase_order__order_date__gte=start, purchase_order__order_date__lte=end)
                    .aggregate(m=_money_sum('quantity'), value=_money_sum(F('quantity') * F('unit_cost'))))

        return Response({
            'month': label, 'months': months,
            'bizom_m': tot['m'], 'bizom_value': tot['value'],
            'invoices': orders.count(), 'outlets_billed': orders.values('shop').distinct().count(),
            'drs_selling': orders.values('dr').distinct().count(),
            'ptc_received_m': received['m'], 'ptc_received_value': received['value'],
            'daily': [{'day': r['key'].isoformat(), 'm': r['m'], 'value': r['value']}
                      for r in grouped('sales_order__order_date', 'k')],
            'brands': grouped('sku__brand__name'),
            'channels': grouped('ch'),
            'drs': drs,
            'top_outlets': top_outlets,
        })


class OwnerTabView(APIView):
    """
    Owner dashboard tabs (Mueed, 29 Dec 2026): sales / drs / outlets / money / stock, see reports/owner.py.
    Same period as the dashboard (?month= or ?date=). Owner only.
    """
    permission_classes = [IsAuthenticated]

    def get(self, request, tab):
        from rest_framework.exceptions import NotFound, PermissionDenied

        from . import owner

        if not request.user.is_superuser:
            raise PermissionDenied()
        if tab not in owner.TABS:
            raise NotFound()
        start, end, label, months = month_range(request)
        day = request.query_params.get('date')
        if day:
            try:
                start = end = datetime.date.fromisoformat(day)
            except ValueError:
                return Response({'detail': 'date must be YYYY-MM-DD'}, status=400)
            label = start.strftime('%Y-%m')
        prev_start, prev_end, prev_label = owner.period(start, end, bool(day))
        data = owner.TABS[tab](start, end, prev_start, prev_end)
        notes = owner.coverage_notes(start, end) if tab in ('sales', 'drs', 'outlets') else []
        data['notes'] = notes + data.get('notes', [])
        return Response({'tab': tab, 'month': label, 'months': months, 'date': start.isoformat() if day else '',
                         'start': start.isoformat(), 'end': end.isoformat(), 'compare_label': prev_label,
                         'compare_start': prev_start.isoformat(), 'compare_end': prev_end.isoformat(), **data})
