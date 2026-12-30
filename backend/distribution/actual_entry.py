"""
Daily actual-sale entry, in the same shape as Mumtaz & Co's "ACTUAL SALE"
sheet: one row per DR, one column per sheet brand, a retail block and a
scattered-wholesale block, in M's. the KPO keys it in daily; it drives
DR commission and the actual book (stock + revenue).

The sheet tracks brands, not every BIZOM SKU, so each column covers one or
more SKUs. Column meanings confirmed by the distributor (17 Nov 2026):
the header "B&H" is Velo Nano, "CI" is Capstan International *and* Capstan
Select (same commission), and CbPM Q2 LEP is counted under CbPMO.

Saving is append-only like the rest of the ledger: changes to a day post
delta stock movements and a delta journal entry, never edits to old ones.
"""
import re
from collections import defaultdict
from decimal import ROUND_HALF_UP, Decimal

from django.conf import settings
from django.contrib.auth.models import User
from django.db import transaction
from django.db.models import Sum

from accounting.models import ChartOfAccount, JournalEntry
from catalog.models import SKU, Channel, ChannelPrice
from warehouses.models import StockLedgerEntry, Warehouse

from . import channels
from .models import ActualSale, DRAdjustment, DRDashboardFigure, DRIssuance, dr_party_for

D0 = Decimal('0')

# key, label (as on their sheet), SKUs by BIZOM name, or a match rule.
SHEET_COLUMNS = [
    {'key': 'BH', 'label': 'B&H', 'skus': ['Benson & Hedges 20HL - New']},
    {'key': 'NANO', 'label': 'Velo Nano', 'match': 'velo_nano', 'default': 'VELO Polar Mint 6MG - Nano - 15s'},
    {'key': 'DHL', 'label': 'DHL', 'skus': ['Dunhill Lights 20HL']},
    {'key': 'DHS', 'label': 'DH Switch', 'skus': ['Dunhill Switch 20HL']},
    {'key': 'JPGL', 'label': 'JPGL', 'skus': ['Gold Leaf Classic 20HL']},
    {'key': 'JPGLSP', 'label': 'JPGL Sp.', 'skus': ['Dunhill Special 20HL']},
    # Hamza, 22 Dec 2026: Elite (CbPM Elite) gets its own column.
    {'key': 'CE', 'label': 'Elite', 'skus': ['CbPM Elite']},
    {'key': 'JP', 'label': 'JP', 'skus': ['John Player 20HL Poly Pack']},
    {'key': 'CF', 'label': 'Capstan Filter', 'skus': ['Capstan Filter 20HL']},
    {'key': 'VELO', 'label': 'Velo', 'match': 'velo_other', 'default': 'VELO Polar Mint 10MG'},
    {'key': 'GF', 'label': 'Gold Flake', 'skus': ['Gold Flake by Rothmans 20HL']},
    {'key': 'CBPM', 'label': 'CbPMO', 'skus': ['Capstan by Pall Mall 20HL']},
    # Hamza, 23 Dec 2026: CbPMO LEP in its own column (was merged with CbPMO since 2 Dec).
    {'key': 'CBPMLEP', 'label': 'CbPMO LEP', 'skus': ['Capstan by Pall Mall Q2 LEP 20HL']},
    {'key': 'CI', 'label': 'CI (+ Select)', 'skus': ['Capstan International 20HL', 'Capstan Select 20HL']},
    {'key': 'EMB', 'label': 'Embassy', 'skus': ['Embassy Filter 20HL']},
    # Hamza, 22 Dec 2026: Lucky Strike Berry and Mint (rates and commission given that day).
    {'key': 'LSB', 'label': 'Lucky Strike Berry', 'skus': ['Lucky Strike Berry KS 20/200']},
    {'key': 'LSM', 'label': 'Lucky Strike Mint', 'skus': ['Lucky Strike Mint KS 20/200']},
]
COLUMN_BY_KEY = {c['key']: c for c in SHEET_COLUMNS}
BUCKETS = [ActualSale.BUCKET_RETAIL, ActualSale.BUCKET_SCATTERED]


def column_matches(column, name, category):
    """Whether a SKU (by BIZOM name and category) belongs to a sheet column."""
    if 'skus' in column:
        return name in column['skus']
    is_nano = 'nano' in name.lower()
    if column['match'] == 'velo_nano':
        return category == SKU.CATEGORY_NC and is_nano
    return category == SKU.CATEGORY_NC and not is_nano


def column_for_sku(sku, columns=SHEET_COLUMNS):
    for column in columns:
        if column_matches(column, sku.bizom_name or sku.name, sku.category):
            return column['key']
    return None


def _velo_mg(name):
    match = re.search(r'(\d+)\s*mg', name, re.IGNORECASE)
    return int(match.group(1)) if match else 0


def _velo_label(name):
    label = re.sub(r'^velo\s+', '', name, flags=re.IGNORECASE)
    label = re.sub(r'\s*\d+\s*mg', '', label, flags=re.IGNORECASE)
    label = re.sub(r'\s*-\s*nano\s*-\s*15s', ' Nano', label, flags=re.IGNORECASE)
    label = re.sub(r'music edition', 'ME', label, flags=re.IGNORECASE)
    return ' '.join(w if w.isupper() else w.capitalize() for w in label.split())


def extra_fmc_skus():
    """Cigarette SKUs that no fixed sheet column covers (new products), not the placeholders for
    unconfirmed PTC invoice codes."""
    fixed = {n for c in SHEET_COLUMNS for n in c.get('skus', [])}
    return [s for s in SKU.objects.filter(category=SKU.CATEGORY_FMC).order_by('id')
            if (s.bizom_name or s.name) not in fixed and not s.name.startswith('Unconfirmed')]


def entry_columns():
    """
    Columns of the daily entry screen: the sheet's cigarette (FMC) brands,
    then every Velo (NC) SKU on its own, grouped by strength (team request
    24 Nov 2026: "we need all the SKUs of 6, 10, 14 and 17 mg").
    """
    columns = []
    known = set(SKU.objects.exclude(bizom_name='').values_list('bizom_name', flat=True))
    for c in SHEET_COLUMNS:
        if 'skus' not in c:
            continue
        if c['key'] in ('LSB', 'LSM', 'CBPMLEP') and not known.intersection(c['skus']):
            continue   # until the SKU is loaded (client updates)
        if c['key'] == 'CI':
            # Capstan Select has its own, lower rate: its own column (team, 24 Nov 2026).
            columns.append({**c, 'label': 'Capstan Intl', 'skus': ['Capstan International 20HL'],
                            'section': 'FMC', 'group': 'Cigarettes (FMC)'})
            columns.append({'key': 'CSEL', 'label': 'Capstan Select', 'skus': ['Capstan Select 20HL'],
                            'section': 'FMC', 'group': 'Cigarettes (FMC)'})
            continue
        columns.append({**c, 'section': 'FMC', 'group': 'Cigarettes (FMC)'})
    # Cigarettes added on the New product form (Hamza, 30 Dec 2026): a column each, after the sheet's own.
    columns += [{'key': f'F{s.id}', 'label': s.variant or s.name, 'skus': [s.bizom_name or s.name],
                 'section': 'FMC', 'group': 'Cigarettes (FMC)'} for s in extra_fmc_skus()]
    # Music Edition right after its flavour (Hamza, 23 Dec 2026).
    flavour = lambda s: re.sub(r'\s*ME$', '', _velo_label(s.bizom_name or s.name)).lower()  # noqa: E731
    velo = sorted(
        SKU.objects.filter(category=SKU.CATEGORY_NC),
        key=lambda s: (_velo_mg(s.bizom_name or s.name), 'nano' not in (s.bizom_name or s.name).lower(),
                       flavour(s), 'music' in (s.bizom_name or s.name).lower()),
    )
    for sku in velo:
        name = sku.bizom_name or sku.name
        columns.append({'key': f'V{sku.id}', 'label': f'{_velo_label(name)} {_velo_mg(name)}mg', 'skus': [name],
                        'section': 'NC', 'group': f'Velo {_velo_mg(name)} mg'})
    return columns


def default_sku_name(column):
    return column.get('default') or column['skus'][0]


def q3(value):
    return Decimal(value).quantize(Decimal('0.001'), rounding=ROUND_HALF_UP)


def q2(value):
    return Decimal(value).quantize(Decimal('0.01'), rounding=ROUND_HALF_UP)


def _drs():
    return (
        # Discontinued BIZOM devices (DR05/13/29, 23 Nov 2026) are made inactive.
        User.objects.filter(groups__name=settings.ROLE_DR, is_active=True)
        .select_related('profile').order_by('profile__dr_code')
    )


def _price_lists(day, columns):
    """Rs per M per price channel and column, from the BIZOM (non-filer) price lists."""
    skus = {s.bizom_name or s.name: s for s in SKU.objects.all()}
    sku_ids = {c['key']: skus[default_sku_name(c)].id for c in columns if default_sku_name(c) in skus}
    out = {}
    for channel in Channel.objects.filter(filer_status=Channel.NON_FILER).order_by('id'):
        if channel.channel_type in out:
            continue
        latest = {}
        for sku_id, price in (ChannelPrice.objects.filter(channel=channel, effective_from__lte=day)
                              .order_by('sku_id', 'effective_from').values_list('sku_id', 'price')):
            latest[sku_id] = price
        out[channel.channel_type] = {key: str(latest[sid]) for key, sid in sku_ids.items() if sid in latest}
    out[channels.SHOP] = out.get(Channel.TYPE_DD, {})
    return out


def day_grid(day):
    """The sheet for one day: DR rows x column values, per bucket."""
    columns = entry_columns()
    values = defaultdict(lambda: {b: defaultdict(lambda: D0) for b in BUCKETS})
    for sale in ActualSale.objects.filter(date=day).select_related('sku'):
        key = column_for_sku(sale.sku, columns)
        if key:
            values[sale.dr_id][sale.bucket][key] += sale.quantity_m
    issuance = defaultdict(dict)
    for row in DRIssuance.objects.filter(date=day):
        issuance[str(row.dr_id)][row.column] = [str(row.issued_m), str(row.returned_m)]
    adjustments = defaultdict(dict)
    for row in DRAdjustment.objects.filter(date=day).exclude(banam_m=0):
        adjustments[str(row.dr_id)][row.column] = str(row.banam_m)
    dashboard = {str(f.dr_id): {k: str(getattr(f, k)) for k in DRDashboardFigure.SLOTS}
                 for f in DRDashboardFigure.objects.filter(date=day)}
    return {
        'date': day.isoformat(),
        'dashboard': dashboard,
        'columns': [{k: c[k] for k in ('key', 'label', 'section', 'group')} for c in columns],
        'prices': _price_lists(day, columns),
        'channels': [{'key': k, 'label': channels.LABELS[k]} for k in channels.ORDER],
        'issuance': issuance,
        'adjustments': adjustments,
        'adjustment_month': adjustment_month(day),
        'drs': [
            {'id': u.id, 'code': u.profile.dr_code, 'name': u.first_name or u.username,
             'channel': channels.dr_channel(u)}
            for u in _drs()
        ],
        'values': {
            str(dr_id): {b: {k: str(v) for k, v in cols.items()} for b, cols in buckets.items()}
            for dr_id, buckets in values.items()
        },
    }


@transaction.atomic
def save_day(day, grid, user):
    """
    Apply a day's sheet. ``grid`` is {dr_id: {bucket: {column_key: M}}};
    columns left out are unchanged. Returns a short summary.
    """
    skus = {s.bizom_name or s.name: s for s in SKU.objects.all()}
    columns = entry_columns()
    by_key = {**COLUMN_BY_KEY, **{c['key']: c for c in columns}}
    price_channels = {c.channel_type: c for c in Channel.objects.filter(filer_status=Channel.NON_FILER).order_by('-id')}
    hq = Warehouse.objects.filter(is_head_office=True).first()
    changed_rows = 0
    drs_touched = 0

    for dr_id, buckets in grid.items():
        dr = User.objects.select_related('profile').get(pk=int(dr_id), groups__name=settings.ROLE_DR)
        warehouse = dr.profile.warehouse or hq
        dr_ch = channels.dr_channel(dr)
        stock_delta = defaultdict(lambda: D0)   # sku_id -> M
        value_delta = cost_delta = D0
        for bucket, columns in buckets.items():
            if bucket not in BUCKETS:
                continue
            channel_type = channels.sale_channel(dr_ch, bucket)
            price_channel = price_channels.get(channels.price_channel_type(channel_type))
            existing = {
                row.sku_id: row for row in ActualSale.objects.filter(date=day, dr=dr, bucket=bucket).select_related('sku')
            }
            for key, raw in columns.items():
                column = by_key.get(key)
                if column is None:
                    continue
                target = q3(raw or 0)
                rows = [r for r in existing.values() if column_matches(column, r.sku.bizom_name or r.sku.name, r.sku.category)]
                current = sum((r.quantity_m for r in rows), D0)
                if target == current:
                    continue
                # Keep the existing variant mix (e.g. Velo flavours) when rescaling;
                # a new entry goes to the column's main SKU.
                if current and rows:
                    new_qty = {r.sku_id: q3(r.quantity_m / current * target) for r in rows}
                    drift = target - sum(new_qty.values(), D0)
                    new_qty[rows[0].sku_id] += drift
                    sku_by_id = {r.sku_id: r.sku for r in rows}
                else:
                    sku = skus[default_sku_name(column)]
                    new_qty = {sku.id: target}
                    sku_by_id = {sku.id: sku}
                for sku_id, qty in new_qty.items():
                    row = existing.get(sku_id)
                    old = row.quantity_m if row else D0
                    sku = sku_by_id[sku_id]
                    if row:
                        price = row.unit_price
                        if qty == 0:
                            row.delete()
                        else:
                            row.quantity_m = qty
                            row.save(update_fields=['quantity_m'])
                    elif qty != 0:
                        price = (ChannelPrice.current_price(price_channel.id, sku.id, day)
                                 if price_channel else None) or sku.current_cost_price
                        ActualSale.objects.create(
                            date=day, dr=dr, warehouse=warehouse, sku=sku, bucket=bucket,
                            quantity_m=qty, unit_price=price, source=ActualSale.SOURCE_MANUAL,
                            channel_type=channel_type,
                        )
                    else:
                        continue
                    delta = qty - old
                    stock_delta[sku_id] += delta
                    value_delta += delta * price
                    cost_delta += delta * sku.current_cost_price
                    changed_rows += 1

        if not stock_delta:
            continue
        drs_touched += 1
        reference = f'ACT-{dr.profile.dr_code}-{day:%Y%m%d}'
        for sku_id, delta in stock_delta.items():
            if delta == 0:
                continue
            StockLedgerEntry.objects.create(
                warehouse=warehouse, sku_id=sku_id,
                entry_type=StockLedgerEntry.SALE_OUT if delta > 0 else StockLedgerEntry.SALE_RETURN_IN,
                quantity_change=-delta, reference=reference, created_by=user,
                notes='Daily sales entry',
            )
        _post_value_delta(dr, day, q2(value_delta), q2(cost_delta), reference, user)

    return {'rows_changed': changed_rows, 'drs_updated': drs_touched}


def save_issuance_rows(day, values, user):
    """
    Store the ISSUANCE / RETURN sheet: ``values`` is
    {dr_id: {column_key: {"issued": M, "returned": M}}}; either side may be
    left out to keep what was saved. Returns {dr_id: columns touched} for
    ``sync_retail_from_issuance``, which turns them into the DR's retail sale.
    """
    touched = {}
    known = {c['key'] for c in entry_columns()}
    for dr_id, cols in values.items():
        dr = User.objects.get(pk=int(dr_id), groups__name=settings.ROLE_DR)
        for key, sides in cols.items():
            if key not in known:
                continue
            row, _ = DRIssuance.objects.get_or_create(date=day, dr=dr, column=key)
            if 'issued' in sides:
                row.issued_m = q3(sides['issued'] or 0)
            if 'returned' in sides:
                row.returned_m = q3(sides['returned'] or 0)
            row.updated_by = user
            row.save()
            touched.setdefault(str(dr.id), set()).add(key)
    return touched


@transaction.atomic
def save_entry(day, user, issuance=None, values=None):
    """
    Save a day's issuance / return and retail / scattered cells together, so
    a change to both never trips over the order they are saved in. Each DR's
    retail sale (issuance minus scattered) and its stock and revenue follow.
    """
    touched = save_issuance_rows(day, issuance or {}, user)
    summary = {'rows_changed': 0, 'drs_updated': 0}
    if values:
        summary = save_day(day, values, user)
        for dr_id, buckets in values.items():
            if ActualSale.BUCKET_SCATTERED in buckets:
                touched[str(dr_id)] = None
    synced = sync_retail_from_issuance(day, touched, user)
    return {'rows_changed': summary['rows_changed'] + synced['rows_changed'],
            'drs_updated': len({*map(str, values or {}), *touched})}


def save_adjustments(day, values, user):
    """
    The day's Madam adjustments (Banam), {dr_id: {column_key: M}}; a cell set to 0
    is removed. Company book only: no stock, revenue or ledger posting.
    """
    known = {c['key'] for c in entry_columns()}
    for dr_id, cols in values.items():
        dr = User.objects.get(pk=int(dr_id), groups__name=settings.ROLE_DR)
        for key, raw in cols.items():
            if key not in known:
                raise ValueError(f'unknown column {key}')
            qty = q3(raw or 0)   # Banam +, Wasooli - (Kamran's pending file, 23 Dec 2026)
            if qty == 0:
                DRAdjustment.objects.filter(date=day, dr=dr, column=key).delete()
            else:
                DRAdjustment.objects.update_or_create(
                    date=day, dr=dr, column=key, defaults={'banam_m': qty, 'updated_by': user})


def adjustment_values(day, dr_id=None):
    """
    {dr_id: {'fmc': Rs, 'nc': Rs, 'wasooli': Rs, 'm': M}}: each DR's Banam for the day
    at the BIZOM price for their retail channel (as invoiced), split cigarettes / Velo
    like the cash slip; minus entries are Wasooli.
    """
    columns = {c['key']: c for c in entry_columns()}
    prices = _price_lists(day, list(columns.values()))
    rows = DRAdjustment.objects.filter(date=day).select_related('dr__profile')
    if dr_id is not None:
        rows = rows.filter(dr_id=dr_id)
    out = {}
    for row in rows:
        col = columns.get(row.column)
        if col is None:
            continue
        ch = channels.price_channel_type(channels.sale_channel(channels.dr_channel(row.dr), ActualSale.BUCKET_RETAIL))
        price = Decimal(prices.get(ch, prices.get(Channel.TYPE_DD, {})).get(row.column) or 0)
        acc = out.setdefault(row.dr_id, {'fmc': D0, 'nc': D0, 'wasooli': D0, 'm': D0})
        if row.banam_m < 0:
            acc['wasooli'] -= row.banam_m * price
        else:
            acc['fmc' if col['section'] == 'FMC' else 'nc'] += row.banam_m * price
        acc['m'] += row.banam_m
    return {k: {f: q2(v) if f != 'm' else v for f, v in acc.items()} for k, acc in out.items()}


def adjustment_month(day):
    """
    Madam adjustment for the month before the day (Hamza, 24 Dec 2026: "total of that adjust
    stock daily and monthly"): M per column and the Banam FMC / NC and Wasooli amounts. The
    screen adds the day itself from what is typed.
    """
    first = day.replace(day=1)
    out = {'m': defaultdict(lambda: D0), 'fmc': D0, 'nc': D0, 'wasooli': D0}
    for r in (DRAdjustment.objects.filter(date__gte=first, date__lt=day)
              .values('column').annotate(q=Sum('banam_m'))):
        out['m'][r['column']] += r['q']
    for d in (DRAdjustment.objects.filter(date__gte=first, date__lt=day)
              .values_list('date', flat=True).distinct()):
        for acc in adjustment_values(d).values():
            for f in ('fmc', 'nc', 'wasooli'):
                out[f] += acc[f]
    return {'m': {k: str(v) for k, v in out['m'].items() if v}, **{f: str(q2(out[f])) for f in ('fmc', 'nc', 'wasooli')}}


def save_issuance(day, values, user):
    """The ISSUANCE / RETURN sheet on its own (kept for scripts)."""
    return save_entry(day, user, issuance=values)


def sync_retail_from_issuance(day, dr_columns, user):
    """
    A DR's retail sale for a column with an issuance row is issued - returned
    - scattered: what they sold as scattered wholesale came out of the same
    issuance (Hamza, 16 Dec 2026: "whatever comes in Scattered will be
    subtracted from Retail"), so it must not leave the godown twice.
    ``dr_columns`` is {dr_id: columns to refresh, or None for all of them}.
    """
    by_key = {**COLUMN_BY_KEY, **{c['key']: c for c in entry_columns()}}
    grid = {}
    for dr_id, keys in dr_columns.items():
        issuance = DRIssuance.objects.filter(date=day, dr_id=int(dr_id))
        if keys is not None:
            issuance = issuance.filter(column__in=list(keys))
        scattered = list(ActualSale.objects.filter(date=day, dr_id=int(dr_id), bucket=ActualSale.BUCKET_SCATTERED)
                         .select_related('sku', 'dr'))
        out = {}
        for row in issuance:
            column = by_key.get(row.column)
            if column is None:
                continue
            sc = sum((s.quantity_m for s in scattered
                      if column_matches(column, s.sku.bizom_name or s.sku.name, s.sku.category)), D0)
            net = row.sale_m - sc
            if net < 0:
                name = scattered[0].dr.first_name if scattered else f'DR {dr_id}'
                raise ValueError(
                    f'{name}, {column["label"]}: scattered {sc.normalize():f} M is more than issued - returned '
                    f'{row.sale_m.normalize():f} M.')
            out[row.column] = str(net)
        if out:
            grid[str(dr_id)] = {ActualSale.BUCKET_RETAIL: out}
    return save_day(day, grid, user) if grid else {'rows_changed': 0, 'drs_updated': 0}


def save_dashboard(day, values, user):
    """
    {dr_id: {amount, ttp, wholesale, incentive}}: the DR's BIZOM dashboard value
    and the gap slots for the day. A plain number is the dashboard amount only.
    Fields left out keep what was saved; a DR with every slot empty is removed.
    """
    for dr_id, raw in values.items():
        dr = User.objects.get(pk=int(dr_id), groups__name=settings.ROLE_DR)
        fields = raw if isinstance(raw, dict) else {'amount': raw}
        row = DRDashboardFigure.objects.filter(date=day, dr=dr).first() or DRDashboardFigure(date=day, dr=dr)
        for key in DRDashboardFigure.SLOTS:
            if key in fields:
                setattr(row, key, q2(fields[key] or 0))
        if all(not getattr(row, key) for key in DRDashboardFigure.SLOTS):
            if row.pk:
                row.delete()
            continue
        row.updated_by = user
        row.save()


def _post_value_delta(dr, day, value, cost, reference, user):
    """Revenue for the change only (append-only): a sale for an increase, a reversal for a decrease."""
    if not value and not cost:
        return
    reversal = value < 0 or (value == 0 and cost < 0)
    value, cost = abs(value), abs(cost)
    lines = [
        {'account': ChartOfAccount.ACCOUNTS_RECEIVABLE, 'debit': value, 'party': dr_party_for(dr)},
        {'account': ChartOfAccount.SALES_REVENUE, 'credit': value},
    ]
    if cost > 0:
        lines += [
            {'account': ChartOfAccount.COST_OF_GOODS_SOLD, 'debit': cost},
            {'account': ChartOfAccount.INVENTORY, 'credit': cost},
        ]
    if reversal:
        lines = [{**line, 'debit': line.get('credit', D0), 'credit': line.get('debit', D0)} for line in lines]
    JournalEntry.create_posted(
        source=JournalEntry.SOURCE_SALE_RETURN if reversal else JournalEntry.SOURCE_SALE,
        date=day, reference=reference, narration=f'Daily sales entry: {dr.first_name}',
        lines=lines, created_by=user,
    )
