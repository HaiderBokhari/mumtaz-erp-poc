"""
Upload BIZOM's own reports as they are downloaded (team request 12 Dec 2026;
requirement doc, Distribution #4; questionnaire #23 "Daily PTC sales files
data is uploaded"). Two reports are recognised from their header row:

- Outlet Order By SKU Report (.csv or the .zip BIZOM gives): the invoices,
  i.e. the company book. Orders with status CL become confirmed SalesOrders
  (source BIZOM_UPLOAD: no stock movement, no revenue posting). An order
  already in the system is skipped, so the same file can be uploaded twice
  or a month file after the daily ones. An order BIZOM now shows as
  Canceled is cancelled here too.
- Customer List Report (.csv): the outlets. New outlets are added and
  existing ones updated (name, DR, beat, channel, address, location).

Nothing is guessed: a SKU or DR the system does not know is left out and
listed in the result, so it can be mapped (SKU.bizom_aliases) and the file
uploaded again. An invoice with an unknown SKU is held back whole, so the
re-upload adds it complete rather than finding it "already in" with lines missing.
"""
import csv
import datetime
import io
import re
import zipfile
from collections import defaultdict
from decimal import Decimal

from django.contrib.auth.models import User
from django.db import transaction
from django.utils import timezone

from catalog.models import SKU, Channel
from warehouses.models import Warehouse

from .models import SalesOrder, SalesOrderLine, Shop

ORDER_COLUMNS = {'Order_ID', 'Invoice_Number', 'Outlet_ID', 'DSR_ID', 'Date_Of_Visit', 'Order_Status', 'Sku',
                 'SKU_qty_in_sticks', 'Sku_Order_Value'}
OUTLET_COLUMNS = {'Outlet_Id', 'Outlet_Name', 'DSR_Code', 'Pricelist_Name'}
Q3, Q2, Q7 = Decimal('0.001'), Decimal('0.01'), Decimal('0.0000001')


def _chunks(items, size=500):
    items = list(items)
    for i in range(0, len(items), size):
        yield items[i:i + size]


def _so_ids(numbers):
    """so_number -> id, in chunks (SQLite limits the variables in one query)."""
    out = {}
    for part in _chunks(numbers):
        out.update(SalesOrder.objects.filter(so_number__in=part).values_list('so_number', 'id'))
    return out


def _norm(name):
    # BIZOM writes some names with a long dash ("VELO Berry Frost 4mg \u2013 Nano \u2013 15s", Awais 28 Dec):
    # every kind of dash counts as "-", so they match the SKU name.
    name = re.sub(r'[\u2010-\u2015\u2212]', '-', name or '')
    return re.sub(r'\s+', ' ', name.strip()).lower()


def _open_csv(file_obj, filename):
    """A text reader over the CSV, or over the first CSV inside a BIZOM .zip."""
    data = file_obj.read()
    if filename.lower().endswith('.zip') or data[:2] == b'PK':
        zf = zipfile.ZipFile(io.BytesIO(data))
        names = [n for n in zf.namelist() if n.lower().endswith('.csv')]
        if not names:
            raise ValueError('The .zip has no .csv file inside.')
        data = zf.read(names[0])
    elif not filename.lower().endswith('.csv'):
        raise ValueError('Upload the BIZOM report as .csv, or the .zip BIZOM gives.')
    text = data.decode('utf-8-sig', errors='replace').replace('\r\n', '\n')
    return csv.DictReader(io.StringIO(text))


def _date(raw):
    raw = (raw or '').strip()[:10]
    for fmt in ('%Y-%m-%d', '%d-%m-%Y', '%d/%m/%Y', '%m/%d/%Y'):
        try:
            return datetime.datetime.strptime(raw, fmt).date()
        except ValueError:
            continue
    return None


def _dec(raw):
    try:
        return Decimal(str(raw or '0').replace(',', '').strip() or '0')
    except Exception:  # noqa: BLE001 - a bad number counts as zero, reported via skipped lines
        return Decimal('0')


def sku_lookup():
    """BIZOM name (and aliases, e.g. Music Edition packs) -> SKU."""
    out = {}
    for sku in SKU.objects.all():
        for name in [sku.bizom_name, sku.name, *(sku.bizom_aliases or '').splitlines()]:
            if name and name.strip():
                out.setdefault(_norm(name), sku)
    return out


class _Channels:
    """Channel for an outlet, the same rules the September load used."""

    def __init__(self):
        self.by_key = {}
        for ch in Channel.objects.order_by('id'):
            self.by_key.setdefault((ch.channel_type, ch.filer_status), ch)

    def get(self, channel_type, filer):
        status = Channel.FILER if filer else Channel.NON_FILER
        return (self.by_key.get((channel_type, status)) or self.by_key.get((channel_type, Channel.NON_FILER))
                or self.by_key.get((Channel.TYPE_DD, Channel.NON_FILER)))


def import_bizom_file(file_obj, filename, user):
    reader = _open_csv(file_obj, filename)
    header = set(reader.fieldnames or [])
    if ORDER_COLUMNS <= header:
        return import_orders(reader, user)
    if OUTLET_COLUMNS <= header:
        return import_outlets(reader)
    raise ValueError('Not a BIZOM report this upload knows. Use the "Outlet Order By SKU Report" (invoices) '
                     'or the "Customer List Report" (outlets), as downloaded from BIZOM.')


def _drs():
    return {u.profile.dr_code: u for u in User.objects.select_related('profile').exclude(profile__dr_code='')
            if getattr(u, 'profile', None) and u.profile.dr_code}


@transaction.atomic
def import_outlets(reader):
    channels = _Channels()
    drs = _drs()
    existing = {s.bizom_outlet_id: s for s in Shop.objects.exclude(bizom_outlet_id='')}
    seen, created, updated, unknown_drs = set(), 0, 0, set()
    new_rows, changed = [], []
    for row in reader:
        oid = (row.get('Outlet_Id') or '').strip()
        if not oid or oid in seen:
            continue
        seen.add(oid)
        area = (row.get('Free_Field_2') or '').strip().upper()
        kind = (row.get('Free_Field_1') or '').strip().upper()
        if area == 'MANDI':
            ctype = Channel.TYPE_MANDI
        elif kind == 'WHOLESALE':
            ctype = Channel.TYPE_VWS if area == 'RURAL' else Channel.TYPE_WS
        else:
            ctype = Channel.TYPE_VDD if area == 'RURAL' else Channel.TYPE_DD
        filer = 'NON' not in (row.get('Pricelist_Name') or '').upper()
        dr_code = (row.get('DSR_Code') or '').strip()
        dr = drs.get(dr_code)
        if dr_code and dr is None:
            unknown_drs.add(dr_code)
        lat, lng = row.get('Outlet_Latitude'), row.get('Outlet_Longitude')
        values = {
            'name': (row.get('Outlet_Name') or '').strip()[:150] or f'Outlet {oid}',
            'channel': channels.get(ctype, filer),
            'address': (row.get('Outlet_Address') or '').strip()[:255],
            'locality': area.title(), 'area_type': area[:10], 'dr': dr,
            'beat': (row.get('Beat_Name') or '')[:255], 'visit_days': (row.get('Visit_Day') or '')[:100],
            'latitude': _dec(lat).quantize(Q7) if lat else None,
            'longitude': _dec(lng).quantize(Q7) if lng else None,
        }
        shop = existing.get(oid)
        if shop is None:
            new_rows.append(Shop(bizom_outlet_id=oid, **values))
            created += 1
            continue
        if any(getattr(shop, k if k not in ('channel', 'dr') else f'{k}_id') != (v.id if hasattr(v, 'id') else v)
               for k, v in values.items()):
            for k, v in values.items():
                setattr(shop, k, v)
            changed.append(shop)
            updated += 1
    Shop.objects.bulk_create(new_rows, batch_size=1000)
    Shop.objects.bulk_update(changed, ['name', 'channel', 'address', 'locality', 'area_type', 'dr', 'beat',
                                       'visit_days', 'latitude', 'longitude'], batch_size=1000)
    return {
        'kind': 'outlets', 'outlets_in_file': len(seen), 'outlets_added': created, 'outlets_updated': updated,
        'unknown_drs': sorted(unknown_drs),
    }


@transaction.atomic
def import_orders(reader, user):
    skus = sku_lookup()
    drs = _drs()
    channels = _Channels()
    hq = Warehouse.objects.filter(is_head_office=True).first()

    orders = {}
    cancelled_ids = set()
    unknown_skus = defaultdict(lambda: Decimal('0'))
    rows = 0
    for row in reader:
        rows += 1
        oid = (row.get('Order_ID') or '').strip()
        if not oid:
            continue
        status = (row.get('Order_Status') or '').strip().upper()
        if status.startswith('CANCEL'):
            cancelled_ids.add(oid)
            continue
        if status != 'CL':
            continue
        order = orders.get(oid)
        if order is None:
            order = orders[oid] = {
                'invoice': (row.get('Invoice_Number') or '').lstrip("'").strip(),
                'outlet': (row.get('Outlet_ID') or '').strip(),
                'outlet_name': (row.get('Outlet_Name') or '').strip(),
                'dr': (row.get('DSR_ID') or '').strip(),
                'date': _date(row.get('Date_Of_Visit')),
                'pricelist': (row.get('Price_list') or '').upper(),
                'lines': defaultdict(lambda: [Decimal('0'), Decimal('0')]), 'unknown_sku': False,
            }
        m = _dec(row.get('SKU_qty_in_sticks')) / 1000
        sku = skus.get(_norm(row.get('Sku')))
        if sku is None:
            unknown_skus[(row.get('Sku') or '').strip()] += m
            order['unknown_sku'] = True
            continue
        line = order['lines'][sku.id]
        line[0] += m
        line[1] += _dec(row.get('Sku_Order_Value'))

    existing = set(_so_ids([f'BZ-{k}' for k in orders]))
    shops = dict(Shop.objects.exclude(bizom_outlet_id='').values_list('bizom_outlet_id', 'id'))
    shop_channel = dict(Shop.objects.values_list('id', 'channel_id'))

    skipped_existing, unknown_drs, bad_dates, new_outlets, held = 0, defaultdict(int), 0, 0, 0
    new_shops = []
    to_add = []
    for oid, o in orders.items():
        if f'BZ-{oid}' in existing:
            skipped_existing += 1
            continue
        if o['unknown_sku']:
            # Held whole until every SKU on it is known, so a re-upload after mapping adds it complete.
            held += 1
            continue
        dr = drs.get(o['dr'])
        if dr is None:
            unknown_drs[o['dr'] or '(blank)'] += 1
            continue
        if o['date'] is None:
            bad_dates += 1
            continue
        if not any(q > 0 for q, _ in o['lines'].values()):
            continue
        if o['outlet'] not in shops and o['outlet'] not in {s.bizom_outlet_id for s in new_shops}:
            # Outlet not in the system yet: added from the invoice; the Customer List Report fills in the rest.
            profile_ch = getattr(dr.profile, 'sales_channel', '') or Channel.TYPE_DD
            rural = profile_ch == Channel.TYPE_VDD
            ctype = (Channel.TYPE_MANDI if profile_ch == Channel.TYPE_MANDI
                     else (Channel.TYPE_VWS if rural else Channel.TYPE_WS) if 'WHOLESALE' in o['pricelist']
                     else Channel.TYPE_VDD if rural else Channel.TYPE_DD)
            new_shops.append(Shop(
                bizom_outlet_id=o['outlet'], name=o['outlet_name'][:150] or f"Outlet {o['outlet']}",
                channel=channels.get(ctype, 'NON' not in o['pricelist']), dr=dr,
            ))
        to_add.append((oid, o, dr))
    if new_shops:
        Shop.objects.bulk_create(new_shops, batch_size=1000)
        new_outlets = len(new_shops)
        shops = dict(Shop.objects.exclude(bizom_outlet_id='').values_list('bizom_outlet_id', 'id'))
        shop_channel = dict(Shop.objects.values_list('id', 'channel_id'))

    so_rows = []
    for oid, o, dr in to_add:
        shop_id = shops[o['outlet']]
        so_rows.append(SalesOrder(
            so_number=f'BZ-{oid}', ptc_reference_number=o['invoice'][:50], shop_id=shop_id,
            channel_id=shop_channel[shop_id], warehouse=hq, dr=dr, order_date=o['date'],
            timestamp=timezone.make_aware(datetime.datetime.combine(o['date'], datetime.time(12))),
            status=SalesOrder.STATUS_CONFIRMED, source=SalesOrder.SOURCE_BIZOM_UPLOAD, created_by=user,
        ))
    SalesOrder.objects.bulk_create(so_rows, batch_size=2000)
    ids = _so_ids([r.so_number for r in so_rows])
    line_rows = []
    total_m = Decimal('0')
    dates = set()
    for oid, o, _dr in to_add:
        dates.add(o['date'])
        for sku_id, (m, value) in o['lines'].items():
            qty = m.quantize(Q3)
            if qty <= 0:
                continue
            total_m += qty
            line_rows.append(SalesOrderLine(sales_order_id=ids[f'BZ-{oid}'], sku_id=sku_id, quantity=qty,
                                            unit_price=(value / qty).quantize(Q2)))
    SalesOrderLine.objects.bulk_create(line_rows, batch_size=2000)

    cancelled = 0
    for part in _chunks([f'BZ-{k}' for k in cancelled_ids - set(orders)]):
        cancelled += SalesOrder.objects.filter(
            so_number__in=part, source=SalesOrder.SOURCE_BIZOM_UPLOAD, status=SalesOrder.STATUS_CONFIRMED,
        ).update(status=SalesOrder.STATUS_CANCELLED)

    return {
        'kind': 'orders', 'rows_in_file': rows, 'orders_in_file': len(orders),
        'orders_added': len(so_rows), 'lines_added': len(line_rows), 'volume_added_m': str(total_m),
        'orders_already_in': skipped_existing, 'orders_cancelled': cancelled, 'orders_held': held,
        'outlets_added': new_outlets,
        'dates': [d.isoformat() for d in sorted(dates)][:1] + ([sorted(dates)[-1].isoformat()] if len(dates) > 1 else []),
        'unknown_skus': [{'name': k, 'm': str(v.quantize(Q3))} for k, v in sorted(unknown_skus.items())],
        'unknown_drs': [{'code': k, 'orders': v} for k, v in sorted(unknown_drs.items())],
        'bad_dates': bad_dates,
    }
