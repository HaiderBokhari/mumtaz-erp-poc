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


def ptc_party():
    party, _ = Party.objects.get_or_create(name=PTC_NAME, defaults={'party_type': Party.SUPPLIER})
    return party


def _lines(party):
    return JournalLine.objects.filter(party=party)


def _split(qs):
    """(online, other, invoice) sums for a JournalLine queryset."""
    pay = qs.filter(entry__source=JournalEntry.SOURCE_VOUCHER).aggregate(d=Sum('debit'), c=Sum('credit'))
    rest = qs.exclude(entry__source=JournalEntry.SOURCE_VOUCHER).aggregate(d=Sum('debit'), c=Sum('credit'))
    return ((pay['d'] or D0) - (pay['c'] or D0), rest['d'] or D0, rest['c'] or D0)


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
              .values('entry__date').annotate(d=Sum('debit'), c=Sum('credit'))):
        days[r['entry__date']]['other'] += r['d'] or D0
        days[r['entry__date']]['invoice'] += r['c'] or D0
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
    return {
        'month': f'{year:04d}-{month:02d}', 'opening': str(opening), 'rows': rows,
        'totals': {k: str(v) for k, v in totals.items()}, 'closing': str(balance),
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
