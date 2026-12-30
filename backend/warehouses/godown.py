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

from .models import (DSRChannelTarget, DSRCorrection, DSROnHand, GodownCount, GodownIssue, GodownLineName, GodownMovement,
                     StockLedgerEntry, Warehouse)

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
# Kamran, 23 Dec 2026: typed on the sheet and counted in his closing, but no stock ledger entry
# (the Sale File already moves the stock for those devices). Stored with the sign applied.
BOOK_KINDS = {M.KIND_RTF: -1, M.KIND_SHOP: -1, **{k: -1 for k in M.CUSTOM_KINDS}}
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
        if c['key'] == 'CBPM' and not any(x['key'] == 'CBPMLEP' for x in columns):
            # Hamza, 22 Dec 2026: CbPMO LEP separately in the DSR (until it has its own SKU and
            # Sale File column, 23 Dec).
            out.append({'key': 'CBPMLEP', 'label': 'CbPMO LEP', 'section': c['section'], 'group': c['group'],
                        'base': 'CBPM', 'bizom_name': 'Capstan by Pall Mall Q2 LEP 20HL'})
    # Hamza, 22 Dec 2026: the DSR's columns in BIZOM's closing order (each section on its own);
    # anything BIZOM's list doesn't name keeps its place at the end.
    rank = {o['key']: i for i, o in enumerate(bizom_closing_order({c['key'] for c in out})) if o['key']}
    return sorted(out, key=lambda c: (rank.get(c['key'], len(BIZOM_CLOSING_ORDER)), out.index(c)))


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


def _day_rows(day, sku_col, wh_ids, groups):
    """One day's lines on Kamran's godown sheet (everything except the opening)."""
    from distribution.models import ActualSale, DRAdjustment, DRIssuance

    rows = defaultdict(lambda: defaultdict(lambda: D0))   # row key -> column key -> M
    ledger = StockLedgerEntry.objects.filter(warehouse_id__in=wh_ids, sku_id__in=list(sku_col))
    # System movements on the day not entered on this sheet.
    for r in (ledger.filter(created_at__date=day).exclude(entry_type=StockLedgerEntry.OPENING_BALANCE)
              .exclude(reference__startswith=REF_PREFIX)
              # The 23 Dec stock cut-over (team request) brought the system to Hamza's on hand,
              # which this sheet already starts from: not a movement on Kamran's sheet.
              .exclude(reference__startswith='RESET-').values('sku_id', 'entry_type')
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
    by_group_sales = defaultdict(lambda: defaultdict(lambda: D0))
    channel_sales = defaultdict(lambda: defaultdict(lambda: D0))
    dr_sales = defaultdict(lambda: D0)   # (dr, column) -> M, route DRs only
    # Wholesale (Kamran, 11 Dec 2026): the single mandi device, on its own line.
    for r in (ActualSale.objects.filter(date=day, sku_id__in=list(sku_col))
              .values('dr_id', 'sku_id', 'channel_type').annotate(q=Sum('quantity_m'))):
        col = sku_col[r['sku_id']]
        group = groups.get(r['dr_id'], 'dr')
        by_group_sales[group][col] += r['q']
        channel_sales[r['channel_type'] or 'DD'][col] += r['q']
        if group == 'dr':
            dr_sales[(r['dr_id'], col)] += r['q']
    # Kamran, 21 Dec 2026: issuance is what he enters DR-wise from the godown (GodownIssue);
    # returns still come from Hamza's Sale File (DRIssuance). Both sides of each are kept
    # so the sheet can show where the godown and the Sale File differ.
    has_issue = set()
    for iss in DRIssuance.objects.filter(date=day):
        if groups.get(iss.dr_id, 'dr') != 'dr':
            continue
        has_issue.add((iss.dr_id, iss.column))
        rows['issued_salefile'][iss.column] += iss.issued_m
        rows['returned'][iss.column] += iss.returned_m
    godown_issue = False
    for iss in GodownIssue.objects.filter(date=day):
        if groups.get(iss.dr_id, 'dr') != 'dr':
            continue
        godown_issue = True
        has_issue.add((iss.dr_id, iss.column))
        rows['issued'][iss.column] += iss.issued_m
        rows['returned_godown'][iss.column] += iss.returned_m
    for col in set(rows['issued']) | set(rows['issued_salefile']):
        rows['issue_difference'][col] = rows['issued'][col] - rows['issued_salefile'][col]
    for col in set(rows['returned_godown']) | set(rows['returned']):
        rows['return_difference'][col] = rows['returned_godown'][col] - rows['returned'][col]
    if not godown_issue:
        # Nothing entered on Kamran's DR-wise issuance yet: the Sale File's issuance stands in.
        rows['issued'] = rows['issued_salefile']
    # Kamran, 23 Dec 2026: the godown follows his own issuance; only a DR sale with no
    # issuance at all (typed straight into the Sale File) comes from Hamza.
    for (dr_id, col), q in dr_sales.items():
        if (dr_id, col) not in has_issue:
            rows['direct_sales'][col] += q
    rows['wholesale'] = by_group_sales['wholesale']
    # Kamran, 23 Dec 2026: RTFs and shop sale are typed on this sheet (RTF / SHOP_SALE lines);
    # the Sale File figures are kept for reference only.
    rows['rtf_salefile'] = by_group_sales['rtf']
    rows['shop_salefile'] = by_group_sales['shop']
    # Madam adjustment from the Sale File: sold on the company book, kept here as Madam pending.
    for r in DRAdjustment.objects.filter(date=day).values('column').annotate(q=Sum('banam_m')):
        rows['madam_banam'][r['column']] += r['q']
    rows['_channels'] = channel_sales
    return rows


def _day_effect(rows, col):
    """What the day's lines do to Kamran's closing (before the reasons for a count difference)."""
    g = lambda key: rows[key][col]  # noqa: E731
    return (g('po_received') + g('other_transfers') + g('other_adjustments')
            + sum((g(kind) for kind in KIND_EFFECT if kind not in REASON_KINDS), D0)
            + sum((g(kind) for kind in BOOK_KINDS), D0)
            - g('issued') + g('returned') - g('direct_sales') - g('wholesale') - g('madam_banam'))


def _godown_base(day):
    """Latest day before ``day`` with Hamza's closing on hand: Kamran's sheet restarts from it."""
    return DSROnHand.objects.filter(date__lt=day).order_by('-date').values_list('date', flat=True).first()


def day_sheet(day):
    hq, wh_ids = _warehouses()
    columns, sku_col, col_sku = _columns()
    groups = _dr_groups()
    rows = _day_rows(day, sku_col, wh_ids, groups)
    channel_sales = rows.pop('_channels')

    base = _godown_base(day)
    if base:
        # Kamran, 23 Dec 2026: the morning opening is Hamza's closing on hand; his own lines run
        # from there, so the sheet no longer depends on the stock ledger (the Sale File).
        for oh in DSROnHand.objects.filter(date=base):
            rows['opening'][oh.column] += oh.quantity_m
        d = base + datetime.timedelta(days=1)
        while d < day:
            earlier = _day_rows(d, sku_col, wh_ids, groups)
            for c in columns:
                rows['opening'][c['key']] += (_day_effect(earlier, c['key'])
                                              + sum((earlier[k][c['key']] for k in REASON_KINDS), D0))
            d += datetime.timedelta(days=1)
    else:
        ledger = StockLedgerEntry.objects.filter(warehouse_id__in=wh_ids, sku_id__in=list(sku_col))
        for r in (ledger.filter(created_at__date__lt=day).values('sku_id').annotate(q=Sum('quantity_change'))):
            rows['opening'][sku_col[r['sku_id']]] += r['q']
        for r in (ledger.filter(created_at__date=day, entry_type=StockLedgerEntry.OPENING_BALANCE)
                  .values('sku_id').annotate(q=Sum('quantity_change'))):
            rows['opening'][sku_col[r['sku_id']]] += r['q']

    _mandi_pending(day, sku_col, rows)
    _madam_pending(day, sku_col, rows)
    _dsr_opening(day, sku_col, wh_ids, rows)

    dsr_cols = dsr_columns(columns)
    corrections = defaultdict(dict)
    for corr in DSRCorrection.objects.filter(date=day):
        corrections[corr.column][corr.row] = str(corr.quantity_m)
    on_hand = {oh.column: str(oh.quantity_m) for oh in DSROnHand.objects.filter(date=day)}
    counts = {sku_col[c.sku_id]: c.counted for c in GodownCount.objects.filter(date=day, sku_id__in=list(sku_col))}
    out = {}
    for c in columns:
        k = c['key']
        g = lambda key: rows[key][k]  # noqa: E731
        reasons = sum((g(kind) for kind in REASON_KINDS), D0)
        # Kamran's running book: opening + the day's lines, before the reasons for a count difference.
        system_closing = g('opening') + _day_effect(rows, k)
        cell = {key: str(rows[key][k]) for key in (
            'opening', 'po_received', 'other_transfers', 'other_adjustments', 'issued', 'returned',
            'direct_sales', 'rtf_salefile', 'shop_salefile', 'wholesale', 'mandi_pending', 'mandi_ref_day',
            'dsr_opening', 'madam_banam', 'madam_pending', *BOOK_KINDS,
            'issued_salefile', 'returned_godown', 'issue_difference', 'return_difference',
            *KIND_EFFECT, *M.MEMO_KINDS)}
        # Kamran, 24 Dec 2026: Madam pending is stock in the godown, so it is part of his closing;
        # system_closing (before it) is the figure that matches Hamza's closing on hand.
        godown_stock = system_closing + g('madam_pending')
        cell['system_closing'] = str(system_closing)
        cell['godown_stock'] = str(godown_stock)
        cell['closing'] = str(godown_stock + reasons)
        if k in counts:
            diff = counts[k] - godown_stock
            cell.update({'count': str(counts[k]), 'difference': str(diff), 'unexplained': str(diff - reasons)})
        cell['channels'] = {ch: str(v[k]) for ch, v in channel_sales.items() if v[k]}
        cell['packs_per_m'] = str(packs_per_m(c, col_sku.get(k)))
        cell['dsr_corrections'] = corrections.get(k, {})
        if on_hand:
            cell['on_hand'] = on_hand.get(k, '0')
        out[k] = cell
    for mc in dsr_cols:
        if 'base' in mc:   # Music Edition: a DSR-only column
            out[mc['key']] = {'dsr_opening': str(rows['dsr_opening'][mc['key']]),
                              'packs_per_m': out[mc['base']]['packs_per_m'],
                              'dsr_corrections': corrections.get(mc['key'], {})}
            if on_hand:
                out[mc['key']]['on_hand'] = on_hand.get(mc['key'], '0')
    return {
        'date': day.isoformat(),
        'warehouse': hq.name if hq else '',
        'columns': [{x: c[x] for x in ('key', 'label', 'section', 'group')} for c in columns],
        'cells': out,
        'dsr_columns': dsr_cols,
        'bizom_closing_order': bizom_closing_order({c['key'] for c in dsr_cols}),
        'kinds': [{'key': k, 'label': lbl, 'sign': BOOK_KINDS.get(k) or KIND_EFFECT.get(k, (0,))[0], 'reason': k in REASON_KINDS,
                   'memo': k in M.MEMO_KINDS} for k, lbl in M.KIND_CHOICES],
        'has_godown_issue': GodownIssue.objects.filter(date=day).exists(),
        'line_names': line_names(day),
        'has_on_hand': bool(on_hand),
    }



# Hamza's BIZOM closing on hand, in the order BIZOM asks for it (22 Dec 2026). Cigarettes by
# Sale File column (AY = Capstan Filter, SX = Gold Flake, Hamza 22 Dec), Velo by SKU code
# ('ME:' = that flavour's Music Edition column). None = no Closing DSR column for it yet
# (Lucky Strike: no SKU in the system yet). B&H / JP / JPGL LEP are discontinued (Hamza, 28 Dec 2026).
BIZOM_CLOSING_ORDER = [
    ('DUNHIL LITE', 'DHL'), ('DH SWISS', 'DHS'), ('DH SPL', 'JPGLSP'), ('JPGL', 'JPGL'), ('B&H', 'BH'),
    ('ELITE', 'CE'), ('JP', 'JP'), ('AY', 'CF'), ('CBPMO', 'CBPM'), ('SX', 'GF'), ('EMBASSY', 'EMB'),
    ('INTER', 'CI'), ('BF 10 MG', 'VELO-BF10M'), ('PM 10 MG', 'VELO-PM10M'), ('FL', 'VELO-FL10M'),
    ('ELACHI', 'VELO-RE10M'), ('TROPICE', 'VELO-TI10M'), ('WM', 'VELO-WW10M'), ('BF 14 MG', 'VELO-BF14M'),
    ('PM 14', 'VELO-PM14M'), ('Mango Flame 14MG', 'VELO-MF14M'), ('STROM 14 MG', 'VELO-PS14M'),
    ('GRAPE', 'VELO-GG10M'), ('PM 17', 'VELO-PM17M'), ('GRAPE 17', 'VELO-GG17M'), ('LUCKY BERRY', 'LSB'),
    ('MINT', 'LSM'), ('SELECT', 'CSEL'), ('bf 6', 'VELO-BF6MN15S'), ('pm 6', 'VELO-PM6MN15S'),
    ('perpmint 10 mg', 'VELO-FP10M'),   # B&H / JP / JPGL LEP: discontinued by PTC (Hamza, 28 Dec 2026)
    ('cbpmo lep', 'CBPMLEP'), ('PM 10', 'ME:VELO-PM10M'), ('BF 10', 'ME:VELO-BF10M'),
    ('TROPICAL ICE', 'ME:VELO-TI10M'), ('WM', 'ME:VELO-WW10M'), ('GRAPE', 'ME:VELO-GG10M'),
    ('FL', 'ME:VELO-FL10M'), ('PM 6', 'ME:VELO-PM6MN15S'), ('BF 6', 'ME:VELO-BF6MN15S'),
    ('BF 4', 'VELO-BF4MN15S'),
]


def bizom_closing_order(keys):
    """[{label, key}] with key the Closing DSR column (None when there is none)."""
    from catalog.models import SKU

    ids = dict(SKU.objects.filter(code__startswith='VELO-').values_list('code', 'id'))
    out = []
    for label, ref in BIZOM_CLOSING_ORDER:
        key = ref
        if ref and ref.startswith('ME:') and f'{ref[3:]}-ME' in ids:
            key = f"V{ids[ref[3:] + '-ME']}"   # Music Edition with its own SKU (23 Dec 2026)
        elif ref and ref.startswith('ME:'):
            key = f"ME{ids.get(ref[3:])}"
        elif ref and ref.startswith('VELO-'):
            key = f"V{ids.get(ref)}"
        out.append({'label': label, 'key': key if key in keys else None})
    # New cigarettes (New product form): after the last cigarette, before the Velos.
    from distribution.actual_entry import extra_fmc_skus

    first_velo = next((i for i, (_, ref) in enumerate(BIZOM_CLOSING_ORDER)
                       if (ref or '').startswith(('VELO-', 'ME:'))), len(out))
    new_fmc = [{'label': s.bizom_name or s.name, 'key': f'F{s.id}'} for s in extra_fmc_skus() if f'F{s.id}' in keys]
    out[first_velo:first_velo] = new_fmc
    # Products added later (e.g. Velo 8 mg, from the New product form): at the end of the list.
    listed = {o['key'] for o in out}
    for sku in SKU.objects.filter(category=SKU.CATEGORY_NC, status=SKU.STATUS_ACTIVE).order_by('id'):
        key = f'V{sku.id}'
        if key in keys and key not in listed:
            out.append({'label': sku.bizom_name or sku.name, 'key': key})
    return out


# Godown-sheet lines that count on the Closing DSR besides sales: receipts, free stock,
# transfers, D&D and missing outers. Swap and the count-difference reasons are godown-side.
# Kamran, 23 Dec 2026: D&D and missing outers are godown-side and not shown to Hamza.
DSR_KINDS = [M.KIND_PTC, M.KIND_FREE, M.KIND_DEPOT_IN, M.KIND_DEPOT_OUT]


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
    # Hamza's closing on hand (22 Dec 2026): the book restarts from the latest one before the day.
    base = DSROnHand.objects.filter(date__lt=day).order_by('-date').values_list('date', flat=True).first()
    after = {'date__gt': base} if base else {}
    if base:
        for oh in DSROnHand.objects.filter(date=base):
            out[oh.column] += oh.quantity_m
    else:
        for r in (ledger.filter(entry_type=StockLedgerEntry.OPENING_BALANCE, created_at__date__lte=day)
                  .values('sku_id').annotate(q=Sum('quantity_change'))):
            out[sku_col[r['sku_id']]] += r['q']
    moved = ledger.filter(created_at__date__lt=day, entry_type__in=[
        StockLedgerEntry.PURCHASE_IN, StockLedgerEntry.PURCHASE_RETURN_OUT,
        StockLedgerEntry.TRANSFER_IN, StockLedgerEntry.TRANSFER_OUT]).exclude(reference__startswith=REF_PREFIX)
    if base:
        moved = moved.filter(created_at__date__gt=base)
    for r in moved.values('sku_id').annotate(q=Sum('quantity_change')):
        out[sku_col[r['sku_id']]] += r['q']
    for r in (M.objects.filter(date__lt=day, kind__in=DSR_KINDS, sku_id__in=skus, **after)
              .values('sku_id').annotate(q=Sum('quantity'))):
        out[sku_col[r['sku_id']]] += r['q']
    for r in (ActualSale.objects.filter(date__lt=day, sku_id__in=skus, **after)
              .values('sku_id').annotate(q=Sum('quantity_m'))):
        out[sku_col[r['sku_id']]] -= r['q']
    # Hamza, 24 Dec 2026: the Madam adjustment is already inside his salesmen's sale, so it is
    # not taken off the Closing DSR again (it was, 23-24 Dec).
    # Hamza's corrections on earlier days' Closing DSR (DSR only, 17 Dec 2026).
    for r in (DSRCorrection.objects.filter(date__lt=day, **after)
              .values('column', 'row').annotate(q=Sum('quantity_m'))):
        out[r['column']] += _dsr_sign(r['row']) * r['q']


def _madam_pending(day, sku_col, rows):
    """
    Madam adjusted stock (Hamza / Kamran, 23 Dec 2026): Banam entered on the Sale File is sold
    on the company book but stays in the godown (Wasooli, entered as a minus, the other way),
    so Kamran shows it as pending and his closing matches Hamza's. The balance is his pending
    as typed here (MADAM_PENDING, e.g. the 22 Dec figures) plus every adjustment up to the day.
    A memo, like mandi pending: no stock change.
    """
    from distribution.models import DRAdjustment

    for r in (M.objects.filter(date__lte=day, kind=M.KIND_MADAM_PENDING, sku_id__in=list(sku_col))
              .values('sku_id').annotate(q=Sum('quantity'))):
        rows['madam_pending'][sku_col[r['sku_id']]] += r['q']
    for r in DRAdjustment.objects.filter(date__lte=day).values('column').annotate(q=Sum('banam_m')):
        rows['madam_pending'][r['column']] += r['q']


def _mandi_pending(day, sku_col, rows):
    """
    Mandi pending (Kamran, 11 and 21 Dec 2026): the wholesale stock adjusted on a
    day, typed on this sheet after confirming (MANDI_PENDING); the balance is every
    entry up to the day. A memo, like the Madam adjustment: no stock change.
    For reference the sheet also shows the day's mandi sold physically less mandi
    sold in BIZOM (mandi_ref_day), which is what this line used to be worked out from.
    """
    from distribution.models import ActualSale, SalesOrder, SalesOrderLine
    from django.db.models import Case, CharField, F, Value, When

    for r in (M.objects.filter(date__lte=day, kind=M.KIND_MANDI_PENDING, sku_id__in=list(sku_col))
              .values('sku_id').annotate(q=Sum('quantity'))):
        rows['mandi_pending'][sku_col[r['sku_id']]] += r['q']
    actual = ActualSale.objects.filter(date=day, channel_type='MANDI', sku_id__in=list(sku_col))
    company = (SalesOrderLine.objects
               .filter(sales_order__order_date=day, sales_order__status=SalesOrder.STATUS_CONFIRMED,
                       sales_order__source=SalesOrder.SOURCE_BIZOM_UPLOAD, sku_id__in=list(sku_col))
               .annotate(ch=Case(When(sales_order__dr__profile__sales_channel='MANDI', then=Value('MANDI')),
                                 default=F('sales_order__channel__channel_type'), output_field=CharField()))
               .filter(ch='MANDI'))
    for qs, qty, sign in ((actual, 'quantity_m', 1), (company, 'quantity', -1)):
        for r in qs.values('sku_id').annotate(q=Sum(qty)):
            rows['mandi_ref_day'][sku_col[r['sku_id']]] += sign * r['q']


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


def line_names(day):
    """{kind: name} for Kamran's own lines: the latest name typed on or before the day."""
    out = {}
    for row in GodownLineName.objects.filter(date__lte=day).order_by('kind', '-date'):
        out.setdefault(row.kind, row.name)
    return {k: out.get(k, '') for k in M.CUSTOM_KINDS}


@transaction.atomic
def save_day(day, values, counts, user, notes=None, names=None):
    """
    values: {column_key: {kind: M}} (the total for the day; a sign is applied for
    one-way kinds, signed kinds take the number as entered). counts: {column_key: M or ''}.
    """
    hq, _ = _warehouses()
    _, _, col_sku = _columns()
    notes = notes or {}
    changed = 0
    current = line_names(day)
    for kind, name in (names or {}).items():
        name = str(name or '').strip()[:60]
        if kind in M.CUSTOM_KINDS and name != current[kind]:
            GodownLineName.objects.update_or_create(date=day, kind=kind, defaults={'name': name, 'updated_by': user})
            changed += 1
    for col, kinds in (values or {}).items():
        sku = col_sku.get(col)
        if sku is None:
            continue
        for kind, raw in kinds.items():
            if kind in M.MEMO_KINDS:
                qty = _q3(raw or 0)
                if qty:
                    M.objects.update_or_create(date=day, warehouse=hq, sku=sku, kind=kind,
                                               defaults={'quantity': qty, 'updated_by': user})
                    changed += 1
                else:
                    changed += M.objects.filter(date=day, warehouse=hq, sku=sku, kind=kind).delete()[0]
                continue
            if kind in BOOK_KINDS:
                target = _q3(raw or 0) * BOOK_KINDS[kind]
                if target:
                    M.objects.update_or_create(date=day, warehouse=hq, sku=sku, kind=kind,
                                               defaults={'quantity': target, 'updated_by': user})
                    changed += 1
                else:
                    changed += M.objects.filter(date=day, warehouse=hq, sku=sku, kind=kind).delete()[0]
                continue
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


@transaction.atomic
def save_dsr_on_hand(day, values, user):
    """
    values: {column: M} — Hamza's full closing on hand for the day (blank = 0); replaces any
    saved for that day. values=None / {} removes it. Closing DSR only: no stock or accounts.
    """
    columns, _, _ = _columns()
    keys = {c['key'] for c in dsr_columns(columns)}
    rows = {}
    for col, raw in (values or {}).items():
        if col not in keys:
            raise ValueError(f'unknown column {col}')
        qty = _q3(Decimal(str(raw or '0').replace(',', '') or '0'))
        if qty < 0:
            raise ValueError(f'on hand cannot be negative ({col})')
        rows[col] = qty
    DSROnHand.objects.filter(date=day).delete()
    if any(rows.values()):
        DSROnHand.objects.bulk_create([DSROnHand(date=day, column=c, quantity_m=q, updated_by=user)
                                       for c, q in rows.items() if q])
    return {'on_hand': sum(1 for q in rows.values() if q)}


def resolve_dsr_column(ref):
    """A column key from a Sale File key ('JP'), a Velo SKU code or 'ME:<Velo code>'."""
    from catalog.models import SKU

    if ref.startswith('ME:') or ref.startswith('VELO-'):
        code = ref[3:] if ref.startswith('ME:') else ref
        own = SKU.objects.filter(code=f'{code}-ME').values_list('id', flat=True).first() if ref.startswith('ME:') else None
        if own:
            return f'V{own}'
        sku_id = SKU.objects.filter(code=code).values_list('id', flat=True).first()
        return (f'ME{sku_id}' if ref.startswith('ME:') else f'V{sku_id}') if sku_id else None
    return ref


# -- Kamran's DR-wise issuance / return (21 Dec 2026) -------------------------------------

def _issue_drs():
    """The DRs Kamran issues to: route DRs only (RTF, shop and mandi devices are on their own lines)."""
    groups = _dr_groups()
    return [u for u in User.objects.filter(groups__name=settings.ROLE_DR, is_active=True)
            .select_related('profile').order_by('profile__dr_code') if groups.get(u.id) == 'dr']


def issue_sheet(day):
    from distribution.models import DRIssuance

    columns, _, _ = _columns()
    drs = _issue_drs()
    ids = {u.id for u in drs}
    values, salefile = defaultdict(dict), defaultdict(dict)
    for row in GodownIssue.objects.filter(date=day, dr_id__in=ids):
        values[str(row.dr_id)][row.column] = [str(row.issued_m), str(row.returned_m)]
    for row in DRIssuance.objects.filter(date=day, dr_id__in=ids):
        salefile[str(row.dr_id)][row.column] = [str(row.issued_m), str(row.returned_m)]
    return {
        'date': day.isoformat(),
        'columns': [{x: c[x] for x in ('key', 'label', 'section', 'group')} for c in columns],
        'drs': [{'id': u.id, 'name': u.get_full_name() or u.username, 'code': u.profile.dr_code} for u in drs],
        'values': values,
        'salefile': salefile,
    }


@transaction.atomic
def save_issues(day, values, user):
    """values: {dr_id: {column: {issued: M, returned: M}}}; either side may be left out; both 0 removes."""
    columns, _, _ = _columns()
    keys = {c['key'] for c in columns}
    allowed = {u.id for u in _issue_drs()}
    changed = 0
    for dr_id, cols in (values or {}).items():
        if int(dr_id) not in allowed:
            raise ValueError(f'not a route DR: {dr_id}')
        for col, sides in (cols or {}).items():
            if col not in keys:
                raise ValueError(f'unknown column {col}')
            row = GodownIssue.objects.filter(date=day, dr_id=int(dr_id), column=col).first()
            issued = _q3(str(sides.get('issued', row.issued_m if row else 0) or 0).replace(',', '') or 0)
            returned = _q3(str(sides.get('returned', row.returned_m if row else 0) or 0).replace(',', '') or 0)
            if not issued and not returned:
                if row:
                    row.delete()
                    changed += 1
                continue
            if row and (row.issued_m, row.returned_m) == (issued, returned):
                continue
            GodownIssue.objects.update_or_create(date=day, dr_id=int(dr_id), column=col, defaults={
                'issued_m': issued, 'returned_m': returned, 'updated_by': user})
            changed += 1
    return {'rows_changed': changed}


# -- Hamza's Daily Sales Review on the Closing DSR (16-22 Dec 2026) ------------------------

REVIEW_CHANNELS = {'FMC': ['DD', 'VDD', 'WS', 'VWS', 'MANDI'], 'NC': ['DD', 'VDD']}


def _review_channel(channel):
    """Shop sale counts as DD in the review (Hamza, 22 Dec 2026)."""
    return 'DD' if channel in ('SHOP', '', None) else channel


def working_days(day):
    """Days of the month without Sundays: (in the month, up to and including the day)."""
    import calendar
    last = calendar.monthrange(day.year, day.month)[1]
    days = [datetime.date(day.year, day.month, d) for d in range(1, last + 1)]
    work = [d for d in days if d.weekday() != 6]
    return len(work), len([d for d in work if d <= day])


def daily_review(day):
    """
    Month target and ECD per day per channel (entered), and the Closing DSR's sale by
    channel for the month before the day ("mtd_before"; Sale File + DSR corrections).
    The screen adds the day itself from the Closing DSR it shows, unsaved entries included,
    so SS Today and MTD match it exactly.
    """
    from distribution.models import ActualSale

    columns, sku_col, _ = _columns()
    section_of = {c['key']: c['section'] for c in dsr_columns(columns)}
    first = day.replace(day=1)
    mtd = {sec: defaultdict(lambda: D0) for sec in REVIEW_CHANNELS}
    for r in (ActualSale.objects.filter(date__gte=first, date__lt=day, sku_id__in=list(sku_col))
              .values('sku_id', 'channel_type').annotate(q=Sum('quantity_m'))):
        sec = section_of.get(sku_col[r['sku_id']])
        if sec in mtd:
            mtd[sec][_review_channel(r['channel_type'])] += r['q']
    for r in (DSRCorrection.objects.filter(date__gte=first, date__lt=day, row__in=DSRCorrection.SALE_ROWS)
              .values('column', 'row').annotate(q=Sum('quantity_m'))):
        sec = section_of.get(r['column'])
        if sec in mtd:
            mtd[sec][_review_channel(r['row'])] += r['q']
    targets = {(t.section, t.channel): t for t in DSRChannelTarget.objects.filter(year=day.year, month=day.month)}
    total, gone = working_days(day)
    return {
        'date': day.isoformat(), 'total_days': total, 'gone': gone,
        'sections': {sec: [{
            'channel': ch,
            'target': str(targets[(sec, ch)].target_m) if (sec, ch) in targets else '0',
            'ecd': str(targets[(sec, ch)].ecd_per_day) if (sec, ch) in targets else '0',
            'mtd_before': str(mtd[sec][ch]),
        } for ch in chans] for sec, chans in REVIEW_CHANNELS.items()},
        'other_sale_before': {sec: {ch: str(v) for ch, v in mtd[sec].items() if ch not in chans and v}
                              for sec, chans in REVIEW_CHANNELS.items()},
    }


@transaction.atomic
def save_review_targets(day, values, user):
    """values: {section: {channel: {target: M, ecd: M}}} for the day's month."""
    for sec, chans in (values or {}).items():
        if sec not in REVIEW_CHANNELS:
            raise ValueError(f'unknown section {sec}')
        for ch, vals in (chans or {}).items():
            if ch not in REVIEW_CHANNELS[sec]:
                raise ValueError(f'unknown channel {ch}')
            row, _ = DSRChannelTarget.objects.get_or_create(year=day.year, month=day.month, section=sec, channel=ch)
            for field, key in (('target_m', 'target'), ('ecd_per_day', 'ecd')):
                if key in vals:
                    setattr(row, field, _q3(str(vals[key] or 0).replace(',', '') or 0))
            row.updated_by = user
            row.save()
