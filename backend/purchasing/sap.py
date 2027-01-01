"""
SAP balance with PTC (Kamran, 12 Dec 2026; their "SAP BALANCE SARGODHA" sheet):
date-wise, what was paid online into PTC's SAP, less that day's PTC invoice
amount, and the remaining balance.

No separate table: the PTC party ledger already holds both sides.
- Invoice amount = credits to the PTC party not from payments: PTC invoices
  (purchase orders) and PTC receipts entered on the Godown Sheet.
- SAP online = payments to PTC (voucher-source debits). Typing a day's amount
  here posts only the difference as a bank payment (Dr PTC / Cr Bank, reference
  SAP-<date>), so it also corrects September's seeded same-day payments.
- Other = trade incentives / returns / reversals from PTC (other debits).
Remaining = carried balance + online + other - invoice (positive = advance with PTC).

Complete track (client, 12 Dec 2026): each payment is a PTCPayment row (date, amount,
SAP / bank reference); the day's online total is the sum of its payments and is
posted as above. Each PTC invoice is listed from the ledger with its invoice number.
A one-time opening SAP balance is posted against owner's equity (reference SAP-OPENING).
"""
import calendar
import datetime
from collections import defaultdict
from decimal import Decimal

from django.db import transaction
from django.db.models import Sum

from accounting.models import ChartOfAccount, JournalEntry, JournalLine, Party

PTC_NAME = 'Pakistan Tobacco Company (PTC)'
D0 = Decimal('0')
REF = 'SAP-'
OPENING_REF = 'SAP-OPENING'
TD_REF = 'TD-'
# PTC receiving comes in through Kamran's Godown Sheet from the 23 Dec 2026 stock cut-over.
GODOWN_FROM = datetime.date(2026, 12, 23)


def ptc_party():
    party, _ = Party.objects.get_or_create(name=PTC_NAME, defaults={'party_type': Party.SUPPLIER})
    return party


def _lines(party):
    return JournalLine.objects.filter(party=party)


def _split(qs):
    """(online, other, invoice) sums for a JournalLine queryset (the opening balance counts as other)."""
    pay = qs.filter(entry__source=JournalEntry.SOURCE_VOUCHER).aggregate(d=Sum('debit'), c=Sum('credit'))
    rest = qs.exclude(entry__source=JournalEntry.SOURCE_VOUCHER).aggregate(d=Sum('debit'), c=Sum('credit'))
    return ((pay['d'] or D0) - (pay['c'] or D0), rest['d'] or D0, rest['c'] or D0)


def _net(reference, debit, credit):
    """
    Godown Sheet PTC receiving is re-posted as +/- corrections under one reference per day, so it
    is netted (a correction is not a return from PTC). Invoices and incentives stay gross.
    """
    if (reference or '').startswith(('GDN', TD_REF)):
        net = credit - debit
        return (-net, D0) if net < 0 else (D0, net)
    return debit, credit


def month_sheet(year, month):
    party = ptc_party()
    start = datetime.date(year, month, 1)
    end = datetime.date(year, month, calendar.monthrange(year, month)[1])
    online0, other0, invoice0 = _split(_lines(party).filter(entry__date__lt=start))
    opening = online0 + other0 - invoice0

    days = defaultdict(lambda: {'online': D0, 'other': D0, 'invoice': D0, 'seeded': False})
    qs = _lines(party).filter(entry__date__gte=start, entry__date__lte=end)
    for r in (qs.filter(entry__source=JournalEntry.SOURCE_VOUCHER)
              .values('entry__date').annotate(d=Sum('debit'), c=Sum('credit'))):
        days[r['entry__date']]['online'] += (r['d'] or D0) - (r['c'] or D0)
    for r in (qs.exclude(entry__source=JournalEntry.SOURCE_VOUCHER)
              .values('entry__date', 'entry__reference').annotate(d=Sum('debit'), c=Sum('credit'))):
        d, c = _net(r['entry__reference'], r['d'] or D0, r['c'] or D0)
        days[r['entry__date']]['other'] += d
        days[r['entry__date']]['invoice'] += c
    for d in (qs.filter(entry__source=JournalEntry.SOURCE_VOUCHER, entry__narration__icontains='seeded')
              .values_list('entry__date', flat=True).distinct()):
        days[d]['seeded'] = True
    for d in qs.filter(entry__reference__startswith=REF).values_list('entry__date', flat=True).distinct():
        days[d]['seeded'] = False   # a real amount has been entered for the day

    rows, balance = [], opening
    totals = {'online': D0, 'other': D0, 'invoice': D0}
    for n in range(1, end.day + 1):
        day = datetime.date(year, month, n)
        v = days.get(day, {'online': D0, 'other': D0, 'invoice': D0, 'seeded': False})
        balance += v['online'] + v['other'] - v['invoice']
        for k in totals:
            totals[k] += v[k]
        rows.append({'date': day.isoformat(), 'online': str(v['online']), 'other': str(v['other']),
                     'invoice': str(v['invoice']), 'balance': str(balance), 'seeded': v['seeded']})
    from .models import PTCPayment, PurchaseOrder

    payments = [{
        'id': p.id, 'date': p.date.isoformat(), 'amount': str(p.amount), 'reference': p.reference,
        'bank': p.bank, 'note': p.note, 'by': (p.created_by.get_full_name() or p.created_by.username) if p.created_by else '',
    } for p in PTCPayment.objects.filter(date__gte=start, date__lte=end).select_related('created_by').order_by('date', 'id')]

    from .models import PTCTradeDiscount
    discounts = [{
        'id': t.id, 'date': t.date.isoformat(), 'invoice_no': t.invoice_no, 'amount': str(t.amount), 'note': t.note,
        'by': (t.created_by.get_full_name() or t.created_by.username) if t.created_by else '',
    } for t in PTCTradeDiscount.objects.filter(date__gte=start, date__lte=end).select_related('created_by').order_by('date', 'id')]

    # PTC invoices (and trade discounts) for the month, one line per document.
    docs = defaultdict(lambda: {'credit': D0, 'debit': D0})
    for r in (qs.exclude(entry__source=JournalEntry.SOURCE_VOUCHER)
              .values('entry__date', 'entry__reference', 'entry__source').annotate(d=Sum('debit'), c=Sum('credit'))):
        key = (r['entry__date'], r['entry__reference'], r['entry__source'])
        docs[key]['credit'] += r['c'] or D0
        docs[key]['debit'] += r['d'] or D0
    for key in list(docs):
        d, c = _net(key[1], docs[key]['debit'], docs[key]['credit'])
        if not d and not c:
            del docs[key]   # a Godown Sheet entry that was corrected back to nothing
        else:
            docs[key] = {'debit': d, 'credit': c}
    po_refs = dict(PurchaseOrder.objects.filter(po_number__in=[k[1] for k in docs])
                   .values_list('po_number', 'ptc_reference_number'))
    invoices = []
    for (d, ref, source), v in sorted(docs.items(), key=lambda x: (x[0][0], x[0][1] or '')):
        if ref == OPENING_REF:
            kind = 'Opening SAP balance'
        elif ref in po_refs:
            kind = 'PTC invoice'
        elif (ref or '').startswith(TD_REF):
            kind = 'Trade discount (claim)'
        elif (ref or '').startswith('GDN'):
            kind = 'PTC receiving (Godown Sheet)'
        else:
            kind = 'Other'
        if kind == 'PTC invoice' and v['debit'] and not v['credit']:
            kind = 'Trade discount (claim)'
        invoice_no = po_refs.get(ref) or ((ref or '')[len(TD_REF):] if kind == 'Trade discount (claim)' and ref.startswith(TD_REF) else '')
        invoices.append({'date': d.isoformat(), 'document': ref, 'invoice_no': invoice_no, 'kind': kind,
                         'invoice': str(v['credit']), 'other': str(v['debit'])})

    # Invoices as PTC billed them, kept as a record only (owner, 1 Jan 2027; PTCInvoiceRecord).
    from .models import PTCInvoiceRecord
    posted = dict(PurchaseOrder.objects.exclude(ptc_reference_number='')
                  .values_list('ptc_reference_number', 'po_number'))
    records = []
    for r in PTCInvoiceRecord.objects.filter(date__gte=start, date__lte=end):
        if r.invoice_no in posted:
            status = f'In the books ({posted[r.invoice_no]})'
        elif r.date >= GODOWN_FROM:
            status = 'In the books via Godown Sheet'
        else:
            status = 'Record only (before the 23 Dec cut-over)'
        records.append({
            'invoice_no': r.invoice_no, 'date': r.date.isoformat(), 'quantity': str(r.quantity),
            'amount': str(r.amount), 'advance_tax': str(r.advance_tax), 'trade_incentive': str(r.trade_incentive),
            'net_receivable': str(r.net_receivable), 'fbr_invoice_no': r.fbr_invoice_no, 'status': status,
            'lines': [{'description': d, 'code': c, 'quantity': q, 'rate': rate, 'amount': a}
                      for d, c, q, rate, a in r.lines],
        })

    online_all, other_all, invoice_all = _split(_lines(party))
    today_balance = online_all + other_all - invoice_all
    has_opening = JournalLine.objects.filter(party=party, entry__reference=OPENING_REF).exists()
    return {
        'month': f'{year:04d}-{month:02d}', 'opening': str(opening), 'rows': rows,
        'totals': {k: str(v) for k, v in totals.items()}, 'closing': str(balance),
        'payments': payments, 'invoices': invoices, 'discounts': discounts, 'invoice_records': records,
        'balance_now': str(today_balance), 'opening_set': has_opening,
    }


@transaction.atomic
def save_online(values, user):
    """values: {date: amount}. The day's total online payment; only the change is posted."""
    party = ptc_party()
    changed = 0
    for raw_date, raw_amount in values.items():
        day = datetime.date.fromisoformat(raw_date)
        target = Decimal(str(raw_amount or '0').replace(',', '') or '0').quantize(Decimal('0.01'))
        if target < 0:
            raise ValueError(f'{raw_date}: the online amount cannot be negative.')
        current, _, _ = _split(_lines(party).filter(entry__date=day))
        delta = (target - current).quantize(Decimal('0.01'))
        if not delta:
            continue
        amount = abs(delta)
        ptc = {'account': ChartOfAccount.ACCOUNTS_PAYABLE, 'party': party}
        lines = ([{**ptc, 'debit': amount}, {'account': ChartOfAccount.BANK, 'credit': amount}] if delta > 0
                 else [{'account': ChartOfAccount.BANK, 'debit': amount}, {**ptc, 'credit': amount}])
        JournalEntry.create_posted(
            source=JournalEntry.SOURCE_VOUCHER, date=day, reference=f'{REF}{day.isoformat()}', lines=lines,
            narration=f'SAP online payment to PTC {day.isoformat()}: now {target} ({delta:+})', created_by=user,
        )
        changed += 1
    return {'days_changed': changed}


def sync_day(day, user):
    """Post the day's online total = the sum of its recorded payments."""
    from .models import PTCPayment
    total = PTCPayment.objects.filter(date=day).aggregate(s=Sum('amount'))['s'] or D0
    return save_online({day.isoformat(): str(total)}, user)


@transaction.atomic
def add_payment(data, user):
    from .models import PTCPayment
    try:
        day = datetime.date.fromisoformat(str(data.get('date')))
        amount = Decimal(str(data.get('amount') or '0').replace(',', '')).quantize(Decimal('0.01'))
    except (ValueError, ArithmeticError):
        raise ValueError('Give a valid date and amount.')
    if amount <= 0:
        raise ValueError('The amount must be more than zero.')
    p = PTCPayment.objects.create(date=day, amount=amount, reference=(data.get('reference') or '')[:60],
                                  bank=(data.get('bank') or '')[:60], note=(data.get('note') or '')[:200],
                                  created_by=user)
    sync_day(day, user)
    return p


@transaction.atomic
def delete_payment(payment_id, user):
    from .models import PTCPayment
    p = PTCPayment.objects.filter(id=payment_id).first()
    if p is None:
        raise ValueError('Payment not found.')
    day = p.date
    p.delete()
    sync_day(day, user)


@transaction.atomic
def set_opening(data, user):
    """
    The SAP balance with PTC before the first day in the system (+ = advance with PTC,
    - = owed to PTC). Posted against owner's equity; setting it again posts only the change.
    """
    party = ptc_party()
    try:
        day = datetime.date.fromisoformat(str(data.get('date')))
        target = Decimal(str(data.get('amount') or '0').replace(',', '')).quantize(Decimal('0.01'))
    except (ValueError, ArithmeticError):
        raise ValueError('Give a valid date and amount.')
    agg = JournalLine.objects.filter(party=party, entry__reference=OPENING_REF).aggregate(d=Sum('debit'), c=Sum('credit'))
    delta = target - ((agg['d'] or D0) - (agg['c'] or D0))
    if not delta:
        return
    amount = abs(delta)
    ptc = {'account': ChartOfAccount.ACCOUNTS_PAYABLE, 'party': party}
    equity = {'account': ChartOfAccount.OWNER_EQUITY}
    lines = ([{**ptc, 'debit': amount}, {**equity, 'credit': amount}] if delta > 0
             else [{**equity, 'debit': amount}, {**ptc, 'credit': amount}])
    JournalEntry.create_posted(
        source=JournalEntry.SOURCE_OPENING_BALANCE, date=day, reference=OPENING_REF, lines=lines,
        narration=f'Opening SAP balance with PTC: {target} ({delta:+})', created_by=user,
    )


def _sync_discount(invoice_no, day, user):
    """Post the invoice's trade discount total = the sum of its records (only the change)."""
    from .models import PTCTradeDiscount
    party = ptc_party()
    ref = f'{TD_REF}{invoice_no}'
    target = PTCTradeDiscount.objects.filter(invoice_no=invoice_no).aggregate(s=Sum('amount'))['s'] or D0
    agg = JournalLine.objects.filter(party=party, entry__reference=ref).aggregate(d=Sum('debit'), c=Sum('credit'))
    delta = target - ((agg['d'] or D0) - (agg['c'] or D0))
    if not delta:
        return
    income, _ = ChartOfAccount.objects.get_or_create(
        code='4100', defaults={'name': 'Trade incentive from PTC', 'account_type': ChartOfAccount.TYPE_INCOME,
                               'group': ChartOfAccount.get(ChartOfAccount.SALES_REVENUE).group})
    amount = abs(delta)
    ptc = {'account': ChartOfAccount.ACCOUNTS_PAYABLE, 'party': party}
    lines = ([{**ptc, 'debit': amount}, {'account': income, 'credit': amount}] if delta > 0
             else [{'account': income, 'debit': amount}, {**ptc, 'credit': amount}])
    JournalEntry.create_posted(
        source=JournalEntry.SOURCE_PURCHASE, date=day, reference=ref, lines=lines,
        narration=f'Trade discount (claim) on PTC invoice {invoice_no}: now {target} ({delta:+})', created_by=user,
    )


@transaction.atomic
def add_discount(data, user):
    from .models import PTCTradeDiscount
    try:
        day = datetime.date.fromisoformat(str(data.get('date')))
        amount = Decimal(str(data.get('amount') or '0').replace(',', '')).quantize(Decimal('0.01'))
    except (ValueError, ArithmeticError):
        raise ValueError('Give a valid date and amount.')
    invoice_no = str(data.get('invoice_no') or '').strip()[:40]
    if not invoice_no:
        raise ValueError('Give the PTC invoice number.')
    if amount <= 0:
        raise ValueError('The amount must be more than zero.')
    PTCTradeDiscount.objects.create(date=day, invoice_no=invoice_no, amount=amount,
                                    note=(data.get('note') or '')[:200], created_by=user)
    _sync_discount(invoice_no, day, user)


@transaction.atomic
def delete_discount(discount_id, user):
    from .models import PTCTradeDiscount
    t = PTCTradeDiscount.objects.filter(id=discount_id).first()
    if t is None:
        raise ValueError('Trade discount not found.')
    invoice_no, day = t.invoice_no, t.date
    t.delete()
    _sync_discount(invoice_no, day, user)
