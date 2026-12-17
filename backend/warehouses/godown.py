"""
The distributor's daily godown sheet (team requests 3 and 11 Dec 2026), date by
date, one column per brand / Velo SKU like the sales entry sheet:

    Opening (physical stock: Sargodha godown incl. the Madam stock kept there)
    + Received from PTC          (entered here)   + PTC purchase orders received (system)
    + Free / scheme stock         (entered here)
    + Depot transfer in / - out   (entered here)  +/- other transfers (system)
    - Issued to DRs, + Returned by DRs            (from the sales entry)
    - Wholesale (mandi device)                    (from the sales entry)
    Mandi pending +/- (memo, not in closing): mandi sold physically less mandi
    sold in BIZOM, for the day and as a running balance
    - Sales entered directly (no issuance)        (from the sales entry)
    - RTFs, - Shop sale                           (from the sales entry, by device)
    - D&D, - Missing stock from CBC, +/- Swap     (entered here)
    = System closing
    Physical count (entered here), Difference = count - system closing
    Reasons for the difference: issued to TSM, stolen, count correction, other
    Unexplained = difference - reasons;  Closing = system closing + reasons

Lines entered here are GodownMovement totals; saving posts only the change to the
stock ledger (append-only) and, at cost, to the accounts. The same day figures,
with sales by channel, make the BIZOM closing DSR (closing_dsr).
"""
import datetime
from collections import defaultdict
from decimal import Decimal

from django.conf import settings
from django.contrib.auth.models import User
from django.db import transaction
from django.db.models import Sum
from django.utils import timezone

from accounting.models import ChartOfAccount, JournalEntry, Party

from .models import DSRCorrection, GodownCount, GodownMovement, StockLedgerEntry, Warehouse

D0 = Decimal('0')
M = GodownMovement

# kind -> (sign of a positive entry, ledger entry type)
KIND_EFFECT = {
    M.KIND_PTC: (1, StockLedgerEntry.PURCHASE_IN),
    M.KIND_FREE: (1, StockLedgerEntry.ADJUSTMENT),
    M.KIND_DEPOT_IN: (1, StockLedgerEntry.TRANSFER_IN),
    M.KIND_DEPOT_OUT: (-1, StockLedgerEntry.TRANSFER_OUT),
    M.KIND_DND: (-1, StockLedgerEntry.ADJUSTMENT),
    M.KIND_MISSING_CBC: (-1, StockLedgerEntry.ADJUSTMENT),
    M.KIND_SWAP: (0, StockLedgerEntry.ADJUSTMENT),      # 0 = signed as entered
    M.KIND_TSM: (-1, StockLedgerEntry.ADJUSTMENT),
    M.KIND_STOLEN: (-1, StockLedgerEntry.ADJUSTMENT),
    M.KIND_COUNT: (0, StockLedgerEntry.ADJUSTMENT),
    M.KIND_OTHER: (0, StockLedgerEntry.ADJUSTMENT),
}
REASON_KINDS = [M.KIND_TSM, M.KIND_STOLEN, M.KIND_COUNT, M.KIND_OTHER]
REF_PREFIX = 'GDN'


def _q3(v):
    return Decimal(v).quantize(Decimal('0.001'))


def _warehouses():
    hq = Warehouse.objects.filter(is_head_office=True).first()
    adj = Warehouse.objects.filter(code='SGD-ADJ').first()
    return hq, [w.id for w in (hq, adj) if w]


def _columns():
    from catalog.models import SKU
    from distribution.actual_entry import column_matches, entry_columns

    columns = entry_columns()
    skus = list(SKU.objects.all())
    sku_col, col_sku = {}, {}
    for c in columns:
        for sku in skus:
            if column_matches(c, sku.bizom_name or sku.name, sku.category):
                sku_col[sku.id] = c['key']
                col_sku.setdefault(c['key'], sku)
    return columns, sku_col, col_sku


def dsr_columns(columns):
    """
    Closing DSR columns: the Sale File's, plus a Music Edition column after each Velo
    flavour that has a BIZOM Music Edition pack (Hamza, 17 Dec 2026: merged in the Sale
    File because the rate is the same, but PTC wants them separate in the DSR).
    """
    from catalog.models import SKU

    music = {}
    for sku in SKU.objects.exclude(bizom_aliases=''):
        names = [n.strip() for n in sku.bizom_aliases.splitlines() if 'music' in n.lower()]
        if names:
            music[f'V{sku.id}'] = (sku.id, names[0])
    out = []
    for c in columns:
        out.append({x: c[x] for x in ('key', 'label', 'section', 'group')})
        if c['key'] in music:
            sku_id, name = music[c['key']]
            out.append({'key': f'ME{sku_id}', 'label': f"{c['label']} Music", 'section': c['section'],
                        'group': c['group'], 'base': c['key'], 'bizom_name': name})
    return out


def _dsr_sign(row):
    return -1 if row in DSRCorrection.SALE_ROWS else 1


def packs_per_m(column, sku):
    """
    Outers / blisters per M (Awais and Hamza, 11-12 Dec 2026): a cigarette outer is
    10 packs of 20 = 200 sticks, so 5 per M; a Velo blister is 5 cans, so 0.1 M at
    20 pouches a can (10 per M) and 0.075 M for Nano at 15 a can (13.33 per M).
    """
    if column.get('section') == 'NC':
        pouches = (sku.sticks_per_pack if sku else 20) or 20
        return (Decimal(1000) / (5 * pouches)).quantize(Decimal('0.0001'))
    return Decimal(5)


def _dr_groups():
    """DR users by device type: RTF (company staff on the shop device), shop device, other DRs."""
    groups = {}
    for u in User.objects.filter(groups__name=settings.ROLE_DR).select_related('profile'):
        code = getattr(u.profile, 'dr_code', '') or ''
        if '_RTF' in code:
            groups[u.id] = 'rtf'
        elif getattr(u.profile, 'sales_channel', '') == 'SHOP':
            groups[u.id] = 'shop'
        elif getattr(u.profile, 'sales_channel', '') == 'MANDI':
            groups[u.id] = 'wholesale'
        else:
            groups[u.id] = 'dr'
    return groups


def day_sheet(day):
    from distribution.models import ActualSale, DRIssuance

    hq, wh_ids = _warehouses()
    columns, sku_col, col_sku = _columns()
    rows = defaultdict(lambda: defaultdict(lambda: D0))   # row key -> column key -> M

    ledger = StockLedgerEntry.objects.filter(warehouse_id__in=wh_ids, sku_id__in=list(sku_col))
    for r in (ledger.filter(created_at__date__lt=day).values('sku_id').annotate(q=Sum('quantity_change'))):
        rows['opening'][sku_col[r['sku_id']]] += r['q']
    for r in (ledger.filter(created_at__date=day, entry_type=StockLedgerEntry.OPENING_BALANCE)
              .values('sku_id').annotate(q=Sum('quantity_change'))):
        rows['opening'][sku_col[r['sku_id']]] += r['q']

    # System movements on the day not entered on this sheet.
    for r in (ledger.filter(created_at__date=day).exclude(entry_type=StockLedgerEntry.OPENING_BALANCE)
              .exclude(reference__startswith=REF_PREFIX).values('sku_id', 'entry_type')
              .annotate(q=Sum('quantity_change'))):
        col = sku_col[r['sku_id']]
        t = r['entry_type']
        if t in (StockLedgerEntry.PURCHASE_IN, StockLedgerEntry.PURCHASE_RETURN_OUT):
            rows['po_received'][col] += r['q']
        elif t in (StockLedgerEntry.TRANSFER_IN, StockLedgerEntry.TRANSFER_OUT):
            rows['other_transfers'][col] += r['q']
        elif t in (StockLedgerEntry.SALE_OUT, StockLedgerEntry.SALE_RETURN_IN):
            rows['ledger_sales'][col] += r['q']
        else:
            rows['other_adjustments'][col] += r['q']

    # This sheet's own lines.
    for mv in M.objects.filter(date=day, sku_id__in=list(sku_col)):
        rows[mv.kind][sku_col[mv.sku_id]] += mv.quantity

    # From the sales entry, by device type.
    groups = _dr_groups()
    by_group_sales = defaultdict(lambda: defaultdict(lambda: D0))
    channel_sales = defaultdict(lambda: defaultdict(lambda: D0))
    # Wholesale (Kamran, 11 Dec 2026): the single mandi device, on its own line.
    for r in (ActualSale.objects.filter(date=day, sku_id__in=list(sku_col))
              .values('dr_id', 'sku_id', 'channel_type').annotate(q=Sum('quantity_m'))):
        col = sku_col[r['sku_id']]
        by_group_sales[groups.get(r['dr_id'], 'dr')][col] += r['q']
        channel_sales[r['channel_type'] or 'DD'][col] += r['q']
    for iss in DRIssuance.objects.filter(date=day):
        if groups.get(iss.dr_id, 'dr') != 'dr':
            continue
        rows['issued'][iss.column] += iss.issued_m
        rows['returned'][iss.column] += iss.returned_m
    for col in set(by_group_sales['dr']) | set(rows['issued']) | set(rows['returned']):
        rows['direct_sales'][col] = by_group_sales['dr'][col] - (rows['issued'][col] - rows['returned'][col])
    rows['rtf'] = by_group_sales['rtf']
    rows['wholesale'] = by_group_sales['wholesale']
    rows['shop_sale'] = by_group_sales['shop']

    _mandi_pending(day, sku_col, rows)
    _dsr_opening(day, sku_col, wh_ids, rows)

    dsr_cols = dsr_columns(columns)
    corrections = defaultdict(dict)
    for corr in DSRCorrection.objects.filter(date=day):
        corrections[corr.column][corr.row] = str(corr.quantity_m)
    counts = {sku_col[c.sku_id]: c.counted for c in GodownCount.objects.filter(date=day, sku_id__in=list(sku_col))}
    out = {}
    for c in columns:
        k = c['key']
        g = lambda key: rows[key][k]  # noqa: E731
        reasons = sum((g(kind) for kind in REASON_KINDS), D0)
        # Ledger-based: everything that moved today except the reasons for the difference.
        system_closing = (g('opening') + g('po_received') + g('other_transfers') + g('ledger_sales')
                          + g('other_adjustments')
                          + sum((g(kind) for kind in KIND_EFFECT if kind not in REASON_KINDS), D0))
        cell = {key: str(rows[key][k]) for key in (
            'opening', 'po_received', 'other_transfers', 'other_adjustments', 'issued', 'returned',
            'direct_sales', 'rtf', 'shop_sale', 'wholesale', 'mandi_pending_day', 'mandi_pending', 'dsr_opening',
            *KIND_EFFECT)}
        cell['system_closing'] = str(system_closing)
        cell['closing'] = str(system_closing + reasons)
        if k in counts:
            diff = counts[k] - system_closing
            cell.update({'count': str(counts[k]), 'difference': str(diff), 'unexplained': str(diff - reasons)})
        cell['channels'] = {ch: str(v[k]) for ch, v in channel_sales.items() if v[k]}
        cell['packs_per_m'] = str(packs_per_m(c, col_sku.get(k)))
        cell['dsr_corrections'] = corrections.get(k, {})
        out[k] = cell
    for mc in dsr_cols:
        if 'base' in mc:   # Music Edition: a DSR-only column
            out[mc['key']] = {'dsr_opening': str(rows['dsr_opening'][mc['key']]),
                              'packs_per_m': out[mc['base']]['packs_per_m'],
                              'dsr_corrections': corrections.get(mc['key'], {})}
    return {
        'date': day.isoformat(),
        'warehouse': hq.name if hq else '',
        'columns': [{x: c[x] for x in ('key', 'label', 'section', 'group')} for c in columns],
        'cells': out,
        'dsr_columns': dsr_cols,
        'kinds': [{'key': k, 'label': lbl, 'sign': KIND_EFFECT[k][0], 'reason': k in REASON_KINDS}
                  for k, lbl in M.KIND_CHOICES],
    }


# Godown-sheet lines that count on the Closing DSR besides sales: receipts, free stock,
# transfers, D&D and missing outers. Swap and the count-difference reasons are godown-side.
DSR_KINDS = [M.KIND_PTC, M.KIND_FREE, M.KIND_DEPOT_IN, M.KIND_DEPOT_OUT, M.KIND_DND, M.KIND_MISSING_CBC]


def _dsr_opening(day, sku_col, wh_ids, rows):
    """
    Hamza's Closing DSR keeps its own running book (12 Dec 2026): opening is the
    previous day's DSR closing, plus PTC receiving (entered by Akhtar on this sheet),
    less the channel-wise sale from his sale file, = closing, which he then matches
    with Akhtar's godown. So the DSR opening for a day is the opening stock loaded
    into the system, plus every earlier day's receipts / free stock / transfers /
    D&D / missing, less every earlier day's sale-file sales.
    """
    from distribution.models import ActualSale

    out = rows['dsr_opening']
    skus = list(sku_col)
    ledger = StockLedgerEntry.objects.filter(warehouse_id__in=wh_ids, sku_id__in=skus)
    for r in (ledger.filter(entry_type=StockLedgerEntry.OPENING_BALANCE, created_at__date__lte=day)
              .values('sku_id').annotate(q=Sum('quantity_change'))):
        out[sku_col[r['sku_id']]] += r['q']
    for r in (ledger.filter(created_at__date__lt=day, entry_type__in=[
                StockLedgerEntry.PURCHASE_IN, StockLedgerEntry.PURCHASE_RETURN_OUT,
                StockLedgerEntry.TRANSFER_IN, StockLedgerEntry.TRANSFER_OUT])
              .exclude(reference__startswith=REF_PREFIX).values('sku_id').annotate(q=Sum('quantity_change'))):
        out[sku_col[r['sku_id']]] += r['q']
    for r in (M.objects.filter(date__lt=day, kind__in=DSR_KINDS, sku_id__in=skus)
              .values('sku_id').annotate(q=Sum('quantity'))):
        out[sku_col[r['sku_id']]] += r['q']
    for r in (ActualSale.objects.filter(date__lt=day, sku_id__in=skus)
              .values('sku_id').annotate(q=Sum('quantity_m'))):
        out[sku_col[r['sku_id']]] -= r['q']
    # Hamza's corrections on earlier days' Closing DSR (DSR only, 17 Dec 2026).
    for r in DSRCorrection.objects.filter(date__lt=day).values('column', 'row').annotate(q=Sum('quantity_m')):
        out[r['column']] += _dsr_sign(r['row']) * r['q']


def _mandi_pending(day, sku_col, rows):
    """
    Mandi pending (Kamran, 11 Dec 2026): what the mandi device sold physically
    less what was entered as mandi sale in BIZOM. Sold 2 and BIZOM 1 -> +1;
    next day sold 1 and BIZOM 3 -> -2 for the day, -1 balance. A memo line, like
    the Madam adjustment: it does not change the godown stock.
    """
    from django.db.models import Case, CharField, F, Value, When

    from distribution.models import ActualSale, SalesOrder, SalesOrderLine

    actual = ActualSale.objects.filter(date__lte=day, channel_type='MANDI', sku_id__in=list(sku_col))
    company = (SalesOrderLine.objects
               .filter(sales_order__order_date__lte=day, sales_order__status=SalesOrder.STATUS_CONFIRMED,
                       sales_order__source=SalesOrder.SOURCE_BIZOM_UPLOAD, sku_id__in=list(sku_col))
               .annotate(ch=Case(When(sales_order__dr__profile__sales_channel='MANDI', then=Value('MANDI')),
                                 default=F('sales_order__channel__channel_type'), output_field=CharField()))
               .filter(ch='MANDI'))
    for qs, date_field, qty, sign in ((actual, 'date', 'quantity_m', 1),
                                      (company, 'sales_order__order_date', 'quantity', -1)):
        for r in qs.values('sku_id').annotate(q=Sum(qty)):
            rows['mandi_pending'][sku_col[r['sku_id']]] += sign * r['q']
        for r in qs.filter(**{date_field: day}).values('sku_id').annotate(q=Sum(qty)):
            rows['mandi_pending_day'][sku_col[r['sku_id']]] += sign * r['q']


def _party(name, party_type):
    party, _ = Party.objects.get_or_create(name=name, defaults={'party_type': party_type})
    return party


def _post_value(kind, sku, delta, day, reference, user, note):
    """Value the change at cost and post it (append-only; a negative change reverses)."""
    value = (abs(delta) * sku.current_cost_price).quantize(Decimal('0.01'))
    if not value:
        return
    inv = ChartOfAccount.INVENTORY
    if kind == M.KIND_PTC:
        other = {'account': ChartOfAccount.ACCOUNTS_PAYABLE,
                 'party': _party('Pakistan Tobacco Company (PTC)', Party.SUPPLIER)}
    elif kind == M.KIND_FREE:
        income, _ = ChartOfAccount.objects.get_or_create(
            code='4100', defaults={'name': 'Trade incentive from PTC', 'account_type': ChartOfAccount.TYPE_INCOME,
                                   'group': ChartOfAccount.get(ChartOfAccount.SALES_REVENUE).group})
        other = {'account': income}
    elif kind in (M.KIND_DEPOT_IN, M.KIND_DEPOT_OUT):
        other = {'account': ChartOfAccount.ACCOUNTS_PAYABLE if kind == M.KIND_DEPOT_IN
                 else ChartOfAccount.ACCOUNTS_RECEIVABLE,
                 'party': _party(f"Depot: {note or 'other depot'}", Party.SUPPLIER)}
    else:
        other = {'account': ChartOfAccount.INVENTORY_ADJUSTMENTS}
    stock_up = delta > 0
    lines = ([{'account': inv, 'debit': value}, {**other, 'credit': value}] if stock_up
             else [{**other, 'debit': value}, {'account': inv, 'credit': value}])
    JournalEntry.create_posted(
        source=JournalEntry.SOURCE_STOCK_ADJUSTMENT, date=day, reference=reference, lines=lines,
        narration=f"Godown sheet: {dict(M.KIND_CHOICES)[kind]} {sku.code} {delta:+} M", created_by=user,
    )


@transaction.atomic
def save_day(day, values, counts, user, notes=None):
    """
    values: {column_key: {kind: M}} (the total for the day; a sign is applied for
    one-way kinds, signed kinds take the number as entered). counts: {column_key: M or ''}.
    """
    hq, _ = _warehouses()
    _, _, col_sku = _columns()
    notes = notes or {}
    changed = 0
    for col, kinds in (values or {}).items():
        sku = col_sku.get(col)
        if sku is None:
            continue
        for kind, raw in kinds.items():
            if kind not in KIND_EFFECT:
                continue
            sign, entry_type = KIND_EFFECT[kind]
            qty = _q3(raw or 0)
            target = qty * sign if sign else qty
            row = M.objects.filter(date=day, warehouse=hq, sku=sku, kind=kind).first()
            old = row.quantity if row else D0
            delta = target - old
            if not delta:
                continue
            note = notes.get(kind, '') or (row.note if row else '')
            if row:
                row.quantity, row.note, row.updated_by = target, note, user
                row.save()
            else:
                M.objects.create(date=day, warehouse=hq, sku=sku, kind=kind, quantity=target, note=note, updated_by=user)
            reference = f'{REF_PREFIX}-{day:%Y%m%d}-{kind}'
            entry = StockLedgerEntry.objects.create(
                warehouse=hq, sku=sku, entry_type=entry_type, quantity_change=delta, reference=reference,
                created_by=user, notes=f"Godown sheet: {dict(M.KIND_CHOICES)[kind]}" + (f' ({note})' if note else ''),
            )
            StockLedgerEntry.objects.filter(pk=entry.pk).update(
                created_at=timezone.make_aware(datetime.datetime.combine(day, datetime.time(20))))
            _post_value(kind, sku, delta, day, reference, user, note)
            changed += 1
    for col, raw in (counts or {}).items():
        sku = col_sku.get(col)
        if sku is None:
            continue
        if raw in (None, ''):
            GodownCount.objects.filter(date=day, warehouse=hq, sku=sku).delete()
        else:
            GodownCount.objects.update_or_create(date=day, warehouse=hq, sku=sku,
                                                 defaults={'counted': _q3(raw), 'updated_by': user})
    return {'rows_changed': changed}


@transaction.atomic
def save_dsr_corrections(day, values, user):
    """
    values: {column: {row: change in M}} for the day, the change against the Sale File /
    running book figure (0 or blank removes it). Closing DSR only: no stock or accounts.
    """
    columns, _, _ = _columns()
    keys = {c['key'] for c in dsr_columns(columns)}
    changed = 0
    for col, rows in (values or {}).items():
        if col not in keys:
            raise ValueError(f'unknown column {col}')
        for row, raw in (rows or {}).items():
            if row not in DSRCorrection.ROWS:
                raise ValueError(f'unknown row {row}')
            qty = _q3(Decimal(str(raw or '0').replace(',', '') or '0'))
            if qty == 0:
                changed += DSRCorrection.objects.filter(date=day, column=col, row=row).delete()[0]
            else:
                DSRCorrection.objects.update_or_create(date=day, column=col, row=row,
                                                       defaults={'quantity_m': qty, 'updated_by': user})
                changed += 1
    return {'corrections': changed}
