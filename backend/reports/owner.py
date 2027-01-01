"""
Owner dashboard tabs (Mueed, 29 Dec 2026): Sales, DRs, Outlets, Money and Stock beside the overview.

Every tab takes the same period as the dashboard: ?month=YYYY-MM, or ?date=YYYY-MM-DD for one day. Each
compares with a like period: a month (to its latest day with sales) with the same days of the month before;
a day with the same weekday a week earlier, since DRs work weekly beats. Figures are in M first.

Two books, as everywhere: BIZOM invoices (company book) carry the outlet, channel and filer status, so
channel / filer / outlet figures come from them; the Sale File (actual book) gives what was physically sold.
Where a book has gaps in the period, the tab says so in `notes` rather than hiding the figure.
"""
import datetime
from collections import defaultdict
from decimal import Decimal

from django.contrib.auth.models import User
from django.db.models import DecimalField, F, Max, Min, Sum, Value
from django.db.models.functions import Coalesce

from accounting.models import ChartOfAccount, JournalLine
from catalog.models import SKU
from distribution.models import ActualSale, DRSettlement, SalesOrder, SalesOrderLine, SalesTarget, Shop
from purchasing.models import PurchaseOrder
from warehouses.models import StockLedgerEntry, StockLevel, Warehouse

D0 = Decimal('0')
CHANNELS = [
    ('DD', 'DD (urban retail)'), ('VDD', 'VDD (rural retail)'), ('WS', 'UWS (urban wholesale)'),
    ('VWS', 'RWS (rural wholesale)'), ('MANDI', 'Mandi'),
]
HQ_CODE, ADJ_CODE = 'SGD-HQ', 'SGD-ADJ'


def _sum(expr):
    return Coalesce(Sum(expr, output_field=DecimalField(max_digits=20, decimal_places=4)), Value(D0),
                    output_field=DecimalField(max_digits=20, decimal_places=4))


def _f(v, places=3):
    return round(float(v or 0), places)


def _month_bounds(day):
    start = day.replace(day=1)
    end = (start + datetime.timedelta(days=32)).replace(day=1) - datetime.timedelta(days=1)
    return start, end


def period(start, end, is_day):
    """The comparison period: a week earlier for a day; the same days of last month for a month."""
    if is_day:
        prev = start - datetime.timedelta(days=7)
        return prev, prev, f'same day last week ({prev:%-d %b})'
    last = ActualSale.objects.filter(date__range=(start, end)).aggregate(x=Max('date'))['x'] or end
    prev_start = (start - datetime.timedelta(days=1)).replace(day=1)
    _, prev_month_end = _month_bounds(prev_start)
    prev_end = min(prev_month_end, prev_start + datetime.timedelta(days=last.day - 1))
    return prev_start, prev_end, f'1–{prev_end.day} {prev_start:%b}'


def _company(start, end):
    return SalesOrderLine.objects.filter(
        sales_order__order_date__range=(start, end), sales_order__status=SalesOrder.STATUS_CONFIRMED)


def _actual(start, end):
    return ActualSale.objects.filter(date__range=(start, end))


def coverage_notes(start, end):
    """Days with a Sale File but no BIZOM invoices (and the other way round), said plainly."""
    actual_days = set(ActualSale.objects.filter(date__range=(start, end)).values_list('date', flat=True).distinct())
    company_days = set(SalesOrder.objects.filter(
        order_date__range=(start, end), status=SalesOrder.STATUS_CONFIRMED,
        source=SalesOrder.SOURCE_BIZOM_UPLOAD).values_list('order_date', flat=True).distinct())
    notes = []
    missing = sorted(actual_days - company_days)
    if missing:
        notes.append(f'BIZOM invoices not uploaded for {len(missing)} day(s) with sales: {_days(missing)}. '
                     'Channel, filer and outlet figures leave those days out.')
    no_file = sorted(company_days - actual_days)
    if no_file:
        notes.append(f'No Sale File for {len(no_file)} day(s) that have BIZOM invoices: {_days(no_file)}.')
    if not actual_days and not company_days:
        notes.append('No sales in this period.')
    return notes


def _days(days):
    """Compact list of dates: runs of consecutive days as '1–22 Oct'."""
    runs, run = [], [days[0]]
    for d in days[1:]:
        if (d - run[-1]).days == 1:
            run.append(d)
        else:
            runs.append(run)
            run = [d]
    runs.append(run)
    out = []
    for r in runs:
        out.append(f'{r[0]:%-d %b}' if len(r) == 1 else f'{r[0]:%-d %b}–{r[-1]:%-d %b}')
    return ', '.join(out)


def _dr_names():
    return {u.id: {'name': u.first_name or u.username, 'code': getattr(getattr(u, 'profile', None), 'dr_code', '') or u.username}
            for u in User.objects.select_related('profile')}


# --------------------------------------------------------------------------------------------- Sales

def sales_tab(start, end, prev_start, prev_end):
    skus = {s.id: s for s in SKU.objects.select_related('brand')}
    rows = defaultdict(lambda: {
        'channels': {k: {'non_filer': 0.0, 'filer': 0.0} for k, _ in CHANNELS},
        'company_m': 0.0, 'company_value': 0.0, 'actual_m': 0.0, 'actual_retail_m': 0.0,
        'actual_scattered_m': 0.0, 'actual_value': 0.0, 'prev_actual_m': 0.0, 'prev_company_m': 0.0,
    })
    filer = {k: {'non_filer_m': 0.0, 'filer_m': 0.0, 'non_filer_value': 0.0, 'filer_value': 0.0} for k, _ in CHANNELS}
    for r in _company(start, end).values(
            'sku_id', ch=F('sales_order__channel__channel_type'), fs=F('sales_order__channel__filer_status')).annotate(
            m=_sum('quantity'), value=_sum(F('quantity') * F('unit_price'))):
        side = 'filer' if r['fs'] == 'FILER' else 'non_filer'
        row = rows[r['sku_id']]
        if r['ch'] in row['channels']:
            row['channels'][r['ch']][side] += _f(r['m'])
            filer[r['ch']][f'{side}_m'] += _f(r['m'])
            filer[r['ch']][f'{side}_value'] += _f(r['value'], 2)
        row['company_m'] += _f(r['m'])
        row['company_value'] += _f(r['value'], 2)
    for r in _actual(start, end).values('sku_id', 'bucket').annotate(
            m=_sum('quantity_m'), value=_sum(F('quantity_m') * F('unit_price'))):
        row = rows[r['sku_id']]
        row['actual_m'] += _f(r['m'])
        row['actual_value'] += _f(r['value'], 2)
        row['actual_scattered_m' if r['bucket'] == ActualSale.BUCKET_SCATTERED else 'actual_retail_m'] += _f(r['m'])
    for r in _actual(prev_start, prev_end).values('sku_id').annotate(m=_sum('quantity_m')):
        rows[r['sku_id']]['prev_actual_m'] = _f(r['m'])
    for r in _company(prev_start, prev_end).values('sku_id').annotate(m=_sum('quantity')):
        rows[r['sku_id']]['prev_company_m'] = _f(r['m'])

    sku_rows = []
    for sku_id, vals in rows.items():
        sku = skus.get(sku_id)
        if sku is None or not any([vals['company_m'], vals['actual_m'], vals['prev_actual_m'], vals['prev_company_m']]):
            continue
        sku_rows.append({'id': sku_id, 'name': sku.name, 'brand': sku.brand.name, 'category': sku.category, **vals})
    sku_rows.sort(key=lambda r: (r['category'] != SKU.CATEGORY_FMC, -r['actual_m'], -r['company_m']))

    brands = defaultdict(lambda: {'actual_m': 0.0, 'prev_actual_m': 0.0, 'company_m': 0.0, 'prev_company_m': 0.0})
    for r in sku_rows:
        b = brands[(r['category'], r['brand'])]
        for k in b:
            b[k] += r[k]
    total_actual = sum(r['actual_m'] for r in sku_rows) or 1
    brand_rows = [{'brand': b, 'category': c, 'share_pct': round(v['actual_m'] / total_actual * 100, 1), **v}
                  for (c, b), v in brands.items()]
    brand_rows.sort(key=lambda r: -r['actual_m'])
    return {
        'channels': [{'key': k, 'label': lbl} for k, lbl in CHANNELS],
        'skus': sku_rows,
        'filer': [{'key': k, 'label': lbl, **filer[k]} for k, lbl in CHANNELS],
        'brands': brand_rows,
    }


# ----------------------------------------------------------------------------------------------- DRs

def _working_days(after, until):
    """Working days (Monday–Saturday; Sunday off) after `after`, up to and including `until`."""
    n, d = 0, after + datetime.timedelta(days=1)
    while d <= until:
        if d.weekday() != 6:
            n += 1
        d += datetime.timedelta(days=1)
    return n


def drs_tab(start, end, prev_start, prev_end):
    names = _dr_names()
    rows = defaultdict(lambda: defaultdict(float))
    for r in _actual(start, end).values('dr_id').annotate(m=_sum('quantity_m'), value=_sum(F('quantity_m') * F('unit_price'))):
        rows[r['dr_id']]['actual_m'] = _f(r['m'])
        rows[r['dr_id']]['actual_value'] = _f(r['value'], 2)
    for r in _actual(prev_start, prev_end).values('dr_id').annotate(m=_sum('quantity_m')):
        rows[r['dr_id']]['prev_actual_m'] = _f(r['m'])
    for r in _company(start, end).values(dr_id=F('sales_order__dr_id')).annotate(m=_sum('quantity')):
        if r['dr_id']:
            rows[r['dr_id']]['company_m'] = _f(r['m'])

    # Targets are monthly (DR × channel) and PTC measures them on BIZOM: month to date up to the period's end.
    m_start, m_end = _month_bounds(start)
    targets = defaultdict(float)
    target_rows = SalesTarget.objects.filter(year=m_start.year, month=m_start.month)
    for t in target_rows.values('dr_id').annotate(m=_sum('target_volume_m')):
        targets[t['dr_id']] = _f(t['m'])
    mtd_company = {r['dr_id']: _f(r['m']) for r in _company(m_start, end).values(
        dr_id=F('sales_order__dr_id')).annotate(m=_sum('quantity'))}
    mtd_actual = {r['dr_id']: _f(r['m']) for r in _actual(m_start, end).values('dr_id').annotate(m=_sum('quantity_m'))}
    # In month view the period runs to the month end; count the days left from the latest day with a Sale File.
    as_of = ActualSale.objects.filter(date__range=(m_start, end)).aggregate(x=Max('date'))['x'] or end
    days_left = _working_days(min(as_of, end), m_end)

    for s in DRSettlement.objects.filter(date__range=(start, end)):
        row = rows[s.dr_id]
        row['slips'] += 1
        row['market_credit'] += _f(s.market_credit, 2)
        row['banam'] += _f(s.total_banam, 2)
        row['wasooli'] += _f(s.madam_wasooli, 2)
        if s.difference > 0:
            row['short'] += _f(s.difference, 2)
        else:
            row['excess'] += _f(-s.difference, 2)

    for dr_id in targets:
        rows[dr_id]  # a DR with a target but no sale still shows
    out = []
    for dr_id, vals in rows.items():
        target = targets.get(dr_id, 0.0)
        achieved = mtd_company.get(dr_id, 0.0)
        out.append({
            'dr_id': dr_id, **names.get(dr_id, {'name': f'#{dr_id}', 'code': ''}),
            **{k: vals.get(k, 0.0) for k in ('actual_m', 'actual_value', 'prev_actual_m', 'company_m', 'slips',
                                              'market_credit', 'banam', 'wasooli', 'short', 'excess')},
            'gap_m': round(vals.get('company_m', 0.0) - vals.get('actual_m', 0.0), 3),
            'target_m': target,
            'mtd_company_m': achieved,
            'mtd_actual_m': mtd_actual.get(dr_id, 0.0),
            'achieved_pct': round(achieved / target * 100, 1) if target else None,
            'needed_per_day': round(max(target - achieved, 0) / days_left, 3) if target and days_left else None,
        })
    out.sort(key=lambda r: -r['actual_m'])
    notes = []
    if not target_rows.exists():
        notes.append(f'No targets entered for {m_start:%B %Y}.')
    return {'drs': out, 'target_month': m_start.strftime('%Y-%m'), 'working_days_left': days_left, 'notes': notes}


# ------------------------------------------------------------------------------------------- Outlets

def outlets_tab(start, end, prev_start, prev_end):
    names = _dr_names()
    orders = SalesOrder.objects.filter(status=SalesOrder.STATUS_CONFIRMED)
    now = orders.filter(order_date__range=(start, end))
    before = orders.filter(order_date__range=(prev_start, prev_end))
    active = set(now.values_list('shop_id', flat=True).distinct())
    prev_active = set(before.values_list('shop_id', flat=True).distinct())

    shops = Shop.objects.exclude(status='CLOSED').select_related('channel')
    by_dr = defaultdict(lambda: {'total': 0, 'active': 0, 'prev_active': 0, 'lost': 0, 'new': 0})
    by_channel = defaultdict(lambda: {'total': 0, 'active': 0, 'prev_active': 0, 'lost': 0, 'new': 0})
    first_order = dict(orders.filter(shop_id__in=active).values('shop_id').annotate(first=Min('order_date'))
                       .values_list('shop_id', 'first'))
    new = {sid for sid, first in first_order.items() if first >= start}

    # The DR who billed the outlet in the period (or before), else the outlet's own DR.
    billed_by = dict(now.values_list('shop_id', 'dr_id'))
    billed_before = dict(before.values_list('shop_id', 'dr_id'))
    prev_m = {r['sales_order__shop_id']: _f(r['m']) for r in _company(prev_start, prev_end).values(
        'sales_order__shop_id').annotate(m=_sum('quantity'))}

    lost_rows = []
    for shop in shops:
        dr_id = billed_by.get(shop.id) or billed_before.get(shop.id) or shop.dr_id
        ch = shop.channel.channel_type
        for bucket in (by_dr[dr_id], by_channel[ch]):
            bucket['total'] += 1
            bucket['active'] += shop.id in active
            bucket['prev_active'] += shop.id in prev_active
            bucket['lost'] += shop.id in prev_active and shop.id not in active
            bucket['new'] += shop.id in new
        if shop.id in prev_active and shop.id not in active:
            lost_rows.append({'shop': shop.name, 'channel': ch, 'filer': shop.channel.filer_status == 'FILER',
                              'dr': names.get(dr_id, {}).get('name', ''), 'prev_m': prev_m.get(shop.id, 0.0),
                              'locality': shop.locality or shop.beat})
    lost_rows.sort(key=lambda r: -r['prev_m'])
    new_rows = [{'shop': s.name, 'channel': s.channel.channel_type,
                 'dr': names.get(billed_by.get(s.id) or s.dr_id, {}).get('name', ''), 'first': first_order[s.id].isoformat()}
                for s in shops if s.id in new]
    dr_rows = [{'dr_id': k, **names.get(k, {'name': 'No DR', 'code': ''}), **v} for k, v in by_dr.items() if v['active'] or v['prev_active']]
    dr_rows.sort(key=lambda r: -r['active'])
    label = dict(CHANNELS)
    ch_rows = [{'key': k, 'label': label.get(k, k), **v} for k, v in by_channel.items()]
    ch_rows.sort(key=lambda r: list(label).index(r['key']) if r['key'] in label else 99)
    notes = []
    history_from = orders.aggregate(x=Min('order_date'))['x']
    new_known = bool(history_from and history_from < start)
    lost_known = bool(prev_active)
    if not new_known:
        notes.append('No BIZOM invoices before this period, so new outlets cannot be told apart yet.')
        new_rows = []
        for v in dr_rows + ch_rows:
            v['new'] = None
    if not lost_known:
        notes.append(f'No BIZOM invoices for {prev_start:%-d %b}–{prev_end:%-d %b}, so lost outlets cannot be worked out.')
        for v in dr_rows + ch_rows:
            v['lost'] = None
    return {
        'total': sum(v['total'] for v in by_channel.values()), 'active': len(active), 'prev_active': len(prev_active),
        'lost': len(lost_rows) if lost_known else None, 'new': len(new_rows) if new_known else None,
        'by_dr': dr_rows, 'by_channel': ch_rows, 'lost_shops': lost_rows[:500], 'new_shops': new_rows[:500],
        'notes': ['Outlets come from BIZOM invoices: an outlet is active if it was billed in the period.'] + notes + (
            ['Over 500 lost outlets; the biggest 500 are listed.'] if len(lost_rows) > 500 else []),
    }


# --------------------------------------------------------------------------------------------- Money

def money_tab(start, end, prev_start, prev_end):
    names = _dr_names()
    skus = {s.id: s for s in SKU.objects.select_related('brand')}
    by_sku, by_channel = [], defaultdict(lambda: {'m': 0.0, 'revenue': 0.0, 'cost': 0.0})
    for r in _actual(start, end).values('sku_id', 'channel_type').annotate(
            m=_sum('quantity_m'), revenue=_sum(F('quantity_m') * F('unit_price')),
            cost=_sum(F('quantity_m') * F('sku__current_cost_price'))):
        ch = by_channel[r['channel_type'] or 'DD']
        ch['m'] += _f(r['m'])
        ch['revenue'] += _f(r['revenue'], 2)
        ch['cost'] += _f(r['cost'], 2)
    sku_tot = defaultdict(lambda: {'m': 0.0, 'revenue': 0.0, 'cost': 0.0})
    for r in _actual(start, end).values('sku_id').annotate(
            m=_sum('quantity_m'), revenue=_sum(F('quantity_m') * F('unit_price')),
            cost=_sum(F('quantity_m') * F('sku__current_cost_price'))):
        sku_tot[r['sku_id']] = {'m': _f(r['m']), 'revenue': _f(r['revenue'], 2), 'cost': _f(r['cost'], 2)}
    for sku_id, v in sku_tot.items():
        sku = skus.get(sku_id)
        profit = v['revenue'] - v['cost']
        by_sku.append({'name': sku.name if sku else sku_id, 'category': sku.category if sku else '', **v,
                       'profit': round(profit, 2), 'per_m': round(profit / v['m'], 2) if v['m'] else 0,
                       'margin_pct': round(profit / v['revenue'] * 100, 2) if v['revenue'] else 0})
    by_sku.sort(key=lambda r: -r['profit'])
    label = dict(CHANNELS + [('SHOP', 'Shop / counter')])
    ch_rows = []
    for k, v in by_channel.items():
        profit = v['revenue'] - v['cost']
        ch_rows.append({'key': k, 'label': label.get(k, k), **v, 'profit': round(profit, 2),
                        'per_m': round(profit / v['m'], 2) if v['m'] else 0})
    ch_rows.sort(key=lambda r: -r['m'])

    # Profit and loss from the ledger. Stock cut-overs (RESET-) sit in equity, not here.
    lines = JournalLine.objects.filter(entry__date__range=(start, end))
    pl = {'revenue': 0.0, 'cogs': 0.0, 'stock_adjustments': 0.0, 'expenses': 0.0}
    heads = defaultdict(float)
    for r in lines.filter(account__account_type__in=[ChartOfAccount.TYPE_INCOME, ChartOfAccount.TYPE_EXPENSE]).values(
            'account__code', 'account__name', 'account__account_type', 'entry__reference').annotate(
            d=_sum('debit'), c=_sum('credit')):
        code, debit, credit = r['account__code'], _f(r['d'], 2), _f(r['c'], 2)
        if r['account__account_type'] == ChartOfAccount.TYPE_INCOME:
            pl['revenue'] += credit - debit
        elif code == ChartOfAccount.COST_OF_GOODS_SOLD:
            pl['cogs'] += debit - credit
        elif code == ChartOfAccount.INVENTORY_ADJUSTMENTS:
            pl['stock_adjustments'] += debit - credit
        else:
            pl['expenses'] += debit - credit
            heads[r['account__name']] += debit - credit
    pl = {k: round(v, 2) for k, v in pl.items()}
    pl['gross_profit'] = round(pl['revenue'] - pl['cogs'], 2)
    pl['net_profit'] = round(pl['gross_profit'] - pl['expenses'] - pl['stock_adjustments'], 2)
    expense_rows = sorted(({'head': k, 'amount': round(v, 2)} for k, v in heads.items() if v), key=lambda r: -r['amount'])

    cash = defaultdict(lambda: defaultdict(float))
    for s in DRSettlement.objects.filter(date__range=(start, end)):
        c = cash[s.dr_id]
        c['sale'] += _f(s.total_sale, 2)
        c['cash'] += _f(s.total_cash, 2)
        c['bank'] += _f(s.total_bank, 2)
        c['market_credit'] += _f(s.market_credit, 2)
        c['difference'] += _f(s.difference, 2)
    cash_rows = [{'dr_id': k, **names.get(k, {'name': f'#{k}', 'code': ''}), **{x: round(y, 2) for x, y in v.items()}}
                 for k, v in cash.items()]
    cash_rows.sort(key=lambda r: -r['difference'])

    notes = ['Cost is at the current PTC invoice rate.']
    if not pl['revenue']:
        notes.append('No Sale File for this period, so there are no sales or cost of goods: profit shows expenses only.')
    if not expense_rows:
        notes.append('No expenses entered for this period, so net profit is higher than the real figure.')
    notes.append('Market credit is what DRs gave on credit in the period (from the cash slips); the outstanding '
                 'list by shop is awaited.')
    return {'pl': pl, 'expenses': expense_rows, 'by_sku': by_sku, 'by_channel': ch_rows, 'dr_cash': cash_rows,
            'notes': notes}


# --------------------------------------------------------------------------------------------- Stock

# Days of stock to keep (owner, 1 Jan 2027: 5 days for now, change if Mueed asks). Low stock = on hand below
# this many days of the average day's sale (last 30 days of Sale File), on the dashboard and the Stock tab.
STOCK_DAYS = 5


def average_day(to):
    """({sku_id: M per day}, days with sales) over the 30 days to `to`, per day that had a Sale File."""
    since = to - datetime.timedelta(days=29)
    days_with_sales = ActualSale.objects.filter(date__range=(since, to)).values('date').distinct().count() or 1
    sold30 = {r['sku_id']: _f(r['m']) for r in _actual(since, to).values('sku_id').annotate(m=_sum('quantity_m'))}
    return {k: v / days_with_sales for k, v in sold30.items()}, days_with_sales


def stock_tab(start, end, prev_start, prev_end):
    skus = {s.id: s for s in SKU.objects.select_related('brand')}
    hq = Warehouse.objects.filter(code=HQ_CODE).first()
    adj = Warehouse.objects.filter(code=ADJ_CODE).first()
    on_hand = defaultdict(float)
    adjusted = defaultdict(float)
    for lvl in StockLevel.objects.filter(warehouse__in=[w for w in (hq, adj) if w]).values('warehouse_id', 'sku_id', 'quantity'):
        target = on_hand if hq and lvl['warehouse_id'] == hq.id else adjusted
        target[lvl['sku_id']] += _f(lvl['quantity'])

    # Average day = sale over the last 30 days of Sale File, per day that had sales.
    avg, days_with_sales = average_day(end)
    minimum = {sku_id: per_day * STOCK_DAYS for sku_id, per_day in avg.items() if per_day > 0}

    received = {r['sku_id']: _f(r['m']) for r in StockLedgerEntry.objects.filter(
        entry_type=StockLedgerEntry.PURCHASE_IN, created_at__date__range=(start, end)).values('sku_id').annotate(m=_sum('quantity_change'))}
    sold = {r['sku_id']: _f(r['m']) for r in _actual(start, end).values('sku_id').annotate(m=_sum('quantity_m'))}

    rows = []
    for sku_id in set(on_hand) | set(avg) | set(received) | set(sold) | set(adjusted):
        sku = skus.get(sku_id)
        if sku is None:
            continue
        per_day = avg.get(sku_id, 0.0)
        qty = on_hand.get(sku_id, 0.0)
        if not any([qty, per_day, received.get(sku_id), sold.get(sku_id), adjusted.get(sku_id)]):
            continue
        rows.append({
            'name': sku.name, 'category': sku.category, 'on_hand': round(qty, 3), 'adjusted': round(adjusted.get(sku_id, 0.0), 3),
            'per_day': round(per_day, 3), 'days': (round(qty / per_day, 1) if qty > 0 else 0) if per_day > 0 else None,  # out of (or below) stock = 0 days
            'minimum': round(minimum[sku_id], 3) if sku_id in minimum else None, 'low': sku_id in minimum and qty < minimum[sku_id],
            'received': round(received.get(sku_id, 0.0), 3), 'sold': round(sold.get(sku_id, 0.0), 3),
            'value': round(qty * float(sku.current_cost_price or 0), 2),
        })
    rows.sort(key=lambda r: (r['category'] != SKU.CATEGORY_FMC, r['days'] if r['days'] is not None else 9999))

    expiry = []
    for r in StockLedgerEntry.objects.exclude(expiry_date=None).values(
            'sku__name', 'batch_number', 'expiry_date', 'warehouse__name').annotate(m=_sum('quantity_change')):
        if r['m'] > 0:
            expiry.append({'sku': r['sku__name'], 'batch': r['batch_number'], 'expiry': r['expiry_date'].isoformat(),
                           'warehouse': r['warehouse__name'], 'm': _f(r['m']),
                           'days_to_expiry': (r['expiry_date'] - datetime.date.today()).days})
    expiry.sort(key=lambda r: r['expiry'])

    seeded = PurchaseOrder.objects.filter(order_date__range=(start, end), notes__icontains='seeded').count()
    notes = [f'Days of stock = Sargodha HQ on hand ÷ average day over the last 30 days of Sale File ({days_with_sales} days with sales). '
             f'Low = under {STOCK_DAYS} days of stock.',
             'On hand is as of now, whatever the period.']
    if seeded:
        notes.append(f'{seeded} PTC order(s) in this period are seeded (weekly estimates), not real SAP invoices.')
    if not expiry:
        notes.append('No Velo batches with expiry dates entered yet.')
    return {'skus': rows, 'expiry': expiry, 'notes': notes}


TABS = {'sales': sales_tab, 'drs': drs_tab, 'outlets': outlets_tab, 'money': money_tab, 'stock': stock_tab}
