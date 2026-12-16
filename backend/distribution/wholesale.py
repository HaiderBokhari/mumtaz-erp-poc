"""
Mandi wholesale sheet (Awais, 16 Dec 2026): "only the MANDI wholesale shops
... add 4 more rows so that if in future any other wholesaler purchases
stock, we can add him ... make this format at wholesale rate, from which
wholesale amount will show SKU-wise and total, and ... one row in which we
will enter the rate at which we gave stock to these wholesalers, so we will
get the cut amount. FMC and Velo ... we will type actual sale daily, we need
both daily and monthly."

Per wholesale outlet and sheet column:
  BIZOM sale     - invoiced quantity from the BIZOM upload (company book)
  Actual sale    - typed daily (WholesaleSale.quantity_m)
  Rate given     - typed, Rs per M the outlet was charged (WholesaleSale.given_rate)
  Wholesale amt  - actual x BIZOM wholesale (MANDI, non-filer) price list rate
  Cut            - wholesale amount - actual x rate given

A record only: it moves no stock and posts nothing. The mandi device's
sale in the daily sales entry (what stock and revenue follow) is shown next
to the sheet's total with the difference, until the client confirms whether
this sheet should replace that entry.
"""
import datetime
from collections import defaultdict
from decimal import Decimal

from django.conf import settings
from django.contrib.auth.models import User
from django.db import transaction

from catalog.models import Channel

from .actual_entry import _price_lists, column_for_sku, entry_columns, q2, q3
from .models import ActualSale, SalesOrder, SalesOrderLine, Shop, WholesaleSale

D0 = Decimal('0')
SPARE_ROWS = 4
RATE_LOOKBACK_DAYS = 60


def _month_range(month):
    start = datetime.date.fromisoformat(f'{month}-01')
    end = (start.replace(day=28) + datetime.timedelta(days=4)).replace(day=1)
    return start, end


def _mandi_dr():
    return (User.objects.filter(groups__name=settings.ROLE_DR, is_active=True, profile__sales_channel='MANDI')
            .select_related('profile').order_by('profile__dr_code').first())


def _outlets(start, end):
    """The MANDI wholesale outlets, plus any outlet with an entry in the period."""
    ids = set(Shop.objects.filter(channel__channel_type=Channel.TYPE_MANDI).exclude(status='CLOSED')
              .values_list('id', flat=True))
    ids |= set(WholesaleSale.objects.filter(date__gte=start, date__lt=end).values_list('shop_id', flat=True))
    return list(Shop.objects.filter(id__in=ids).order_by('name'))


def _bizom(start, end, shop_ids, columns):
    """{shop_id: {column: M}} invoiced in BIZOM in [start, end)."""
    out = defaultdict(lambda: defaultdict(lambda: D0))
    lines = (SalesOrderLine.objects
             .filter(sales_order__order_date__gte=start, sales_order__order_date__lt=end,
                     sales_order__status=SalesOrder.STATUS_CONFIRMED,
                     sales_order__source=SalesOrder.SOURCE_BIZOM_UPLOAD, sales_order__shop_id__in=shop_ids)
             .select_related('sku', 'sales_order'))
    for line in lines:
        key = column_for_sku(line.sku, columns)
        if key:
            out[line.sales_order.shop_id][key] += line.quantity
    return out


def _sale_file(start, end, columns):
    """{column: M} the mandi device sold in the daily sales entry in [start, end)."""
    out = defaultdict(lambda: D0)
    for sale in (ActualSale.objects.filter(date__gte=start, date__lt=end, channel_type=Channel.TYPE_MANDI)
                 .select_related('sku')):
        key = column_for_sku(sale.sku, columns)
        if key:
            out[key] += sale.quantity_m
    return {k: str(v) for k, v in out.items() if v}


def _shop_row(shop):
    return {'id': shop.id, 'name': shop.name, 'bizom_id': shop.bizom_outlet_id,
            'mandi': bool(shop.channel_id and shop.channel.channel_type == Channel.TYPE_MANDI)}


def day_sheet(day):
    columns = entry_columns()
    outlets = _outlets(day, day + datetime.timedelta(days=1))
    shop_ids = [s.id for s in outlets]
    bizom = _bizom(day, day + datetime.timedelta(days=1), shop_ids, columns)
    entries = {(e.shop_id, e.column): e for e in WholesaleSale.objects.filter(date=day)}
    # Last rate given before this day, shown as a hint (rates change daily).
    last_rate = {}
    for e in (WholesaleSale.objects
              .filter(date__lt=day, date__gte=day - datetime.timedelta(days=RATE_LOOKBACK_DAYS), given_rate__isnull=False)
              .order_by('date')):
        last_rate[(e.shop_id, e.column)] = e.given_rate
    rows = []
    for shop in outlets:
        cells = {}
        for c in columns:
            k = c['key']
            e = entries.get((shop.id, k))
            cell = {}
            if bizom[shop.id][k]:
                cell['bizom'] = str(bizom[shop.id][k])
            if e:
                cell['actual'] = str(e.quantity_m)
                if e.given_rate is not None:
                    cell['rate'] = str(e.given_rate)
            if (shop.id, k) in last_rate:
                cell['last_rate'] = str(last_rate[(shop.id, k)])
            if cell:
                cells[k] = cell
        rows.append({**_shop_row(shop), 'cells': cells})
    mandi_dr = _mandi_dr()
    return {
        'date': day.isoformat(),
        'columns': [{k: c[k] for k in ('key', 'label', 'section', 'group')} for c in columns],
        'wholesale_rates': _price_lists(day, columns).get(Channel.TYPE_MANDI, {}),
        'outlets': rows,
        'spare_rows': SPARE_ROWS,
        'sale_file': _sale_file(day, day + datetime.timedelta(days=1), columns),
        'mandi_dr': mandi_dr and {'id': mandi_dr.id, 'name': mandi_dr.first_name, 'code': mandi_dr.profile.dr_code},
    }


def month_sheet(month):
    """Month totals per outlet and column; amounts at each day's wholesale rate."""
    start, end = _month_range(month)
    columns = entry_columns()
    outlets = _outlets(start, end)
    bizom = _bizom(start, end, [s.id for s in outlets], columns)
    prices = {}
    totals = defaultdict(lambda: defaultdict(lambda: defaultdict(lambda: D0)))
    days = set()
    for e in WholesaleSale.objects.filter(date__gte=start, date__lt=end):
        if e.date not in prices:
            prices[e.date] = {k: Decimal(v) for k, v in _price_lists(e.date, columns).get(Channel.TYPE_MANDI, {}).items()}
        t = totals[e.shop_id][e.column]
        rate = prices[e.date].get(e.column, D0)
        t['actual'] += e.quantity_m
        t['wholesale_amount'] += e.quantity_m * rate
        if e.given_rate is not None and e.quantity_m:
            t['priced_m'] += e.quantity_m
            t['given_amount'] += e.quantity_m * e.given_rate
            t['cut'] += e.quantity_m * (rate - e.given_rate)
        if e.quantity_m:
            days.add(e.date)
    rows = []
    for shop in outlets:
        cells = {}
        for c in columns:
            k = c['key']
            t = totals[shop.id][k]
            cell = {}
            if bizom[shop.id][k]:
                cell['bizom'] = str(bizom[shop.id][k])
            for f in ('actual', 'wholesale_amount', 'given_amount', 'cut', 'priced_m'):
                if t[f]:
                    cell[f] = str(q2(t[f]) if f != 'actual' and f != 'priced_m' else q3(t[f]))
            if cell:
                cells[k] = cell
        rows.append({**_shop_row(shop), 'cells': cells})
    months = sorted({d.strftime('%Y-%m') for d in WholesaleSale.objects.dates('date', 'month')}
                    | {d.strftime('%Y-%m') for d in SalesOrder.objects.filter(
                        source=SalesOrder.SOURCE_BIZOM_UPLOAD).dates('order_date', 'month')}
                    | {month})
    return {
        'month': month,
        'months': months,
        'days_entered': len(days),
        'columns': [{k: c[k] for k in ('key', 'label', 'section', 'group')} for c in columns],
        'wholesale_rates': _price_lists(end - datetime.timedelta(days=1), columns).get(Channel.TYPE_MANDI, {}),
        'outlets': rows,
        'sale_file': _sale_file(start, end, columns),
    }


def _new_shop(name, mandi_dr):
    channel = (Channel.objects.filter(channel_type=Channel.TYPE_MANDI, filer_status=Channel.NON_FILER).first()
               or Channel.objects.filter(channel_type=Channel.TYPE_MANDI).first())
    if channel is None:
        raise ValueError('No MANDI channel set up.')
    existing = Shop.objects.filter(name__iexact=name, channel=channel).first()
    if existing:
        return existing
    return Shop.objects.create(name=name[:150], channel=channel, area_type='MANDI', locality='Mandi',
                               dr=mandi_dr)


@transaction.atomic
def save_day(day, rows, user):
    """
    ``rows`` is {shop_id | "new:<name>": {column: {"actual": M, "rate": Rs per M}}};
    either field may be left out to keep what was saved, and an empty value clears it.
    """
    known = {c['key'] for c in entry_columns()}
    mandi_dr = _mandi_dr()
    touched = set()
    shops_added = 0
    for ref, cols in rows.items():
        ref = str(ref)
        if ref.startswith('new:'):
            name = ref[4:].strip()
            if not name:
                continue
            shop = _new_shop(name, mandi_dr)
            shops_added += 1
        else:
            shop = Shop.objects.get(pk=int(ref))
        for key, fields in cols.items():
            if key not in known:
                continue
            e = WholesaleSale.objects.filter(date=day, shop=shop, column=key).first() or \
                WholesaleSale(date=day, shop=shop, column=key)
            if 'actual' in fields:
                raw = fields['actual']
                e.quantity_m = q3(raw) if raw not in (None, '') else D0
                if e.quantity_m < 0:
                    raise ValueError(f'{shop.name}: actual sale cannot be negative.')
            if 'rate' in fields:
                raw = fields['rate']
                e.given_rate = q2(raw) if raw not in (None, '') else None
            if not e.quantity_m and e.given_rate is None:
                if e.pk:
                    e.delete()
            else:
                e.updated_by = user
                e.save()
            touched.add(key)

    return {'columns': len(touched), 'shops_added': shops_added}
