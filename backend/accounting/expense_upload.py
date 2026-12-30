"""
Upload a month of their expense sheet (Haider / Mueed, 30 Dec 2026), so the team loads it themselves.

Same sheet and the same posting as the client updates (core/client_updates.py: read_expenses /
UpdateApplier._expense_month): one voucher per line on its day, on the head's own expense account; staff
salary is left to payroll; the owner's rows are drawings (equity). Which owner row goes to whose drawings
account is learnt from the months already posted (the names stay out of the code, which is public).
A month is posted once (reference EXP-YYYYMM): loading the same month again is refused.
"""
import datetime
import tempfile

from django.db import transaction

from core.client_updates import DRAWINGS_ITEMS, PAYROLL_ITEMS, UpdateApplier, head_key, norm, read_expenses

from .models import ChartOfAccount, JournalEntry, JournalLine

MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC']


def sheet_names(path):
    import openpyxl

    return openpyxl.load_workbook(path, read_only=True).sheetnames


def guess_sheet(names, year, month):
    """Their yearly workbook has one tab per month (JAN, FEB, MARCH ... DEC) plus old years and summaries."""
    want = MONTHS[month - 1]
    plain = [n for n in names if n.strip().upper().startswith(want) and not any(ch.isdigit() for ch in n)]
    return plain[0] if plain else (names[0] if len(names) == 1 else '')


def learned_drawings():
    """{normalised item: equity account} from owner rows already posted from their sheets."""
    out = {}
    lines = (JournalLine.objects.filter(entry__reference__startswith='EXP-', debit__gt=0,
                                        account__account_type=ChartOfAccount.TYPE_EQUITY)
             .select_related('account', 'entry'))
    for line in lines:
        item = line.entry.narration.split(': ', 1)[-1].split(' - ')[0].replace(' (drawings)', '')
        out.setdefault(norm(item), line.account)
    return out


class _Applier(UpdateApplier):
    def _expense_accounts(self):
        return learned_drawings()


def read(upload, sheet=None):
    with tempfile.NamedTemporaryFile(suffix='.xlsx') as tmp:
        for chunk in upload.chunks():
            tmp.write(chunk)
        tmp.flush()
        names = sheet_names(tmp.name)
        if sheet and sheet not in names:
            raise ValueError(f'No tab "{sheet}" in this file.')
        rows = read_expenses(tmp.name, sheet or None) if (sheet or len(names) == 1) else []
    return names, rows


def summary(rows, show_owner):
    """Totals the screen shows before posting. The owner's own rows are totalled for the owner only."""
    special = learned_drawings()
    payroll = {norm(i) for i in PAYROLL_ITEMS}
    drawings_items = {norm(i) for i in DRAWINGS_ITEMS} | set(special)
    heads, out = {}, {'running': 0.0, 'drawings': 0.0, 'payroll': 0.0, 'lines': len(rows)}
    days = set()
    for r in rows:
        item = norm(r['item'])
        days.add(r['day'])
        if item in payroll:
            out['payroll'] += r['amount']
        elif item in drawings_items:  # as post_month posts them (UpdateApplier._expense_month)
            out['drawings'] += r['amount']
        else:
            out['running'] += r['amount']
            label = f"{r['section']} - {r['item'].strip()}" if head_key(r['section'], r['item'])[0] else r['item'].strip()
            heads[label] = heads.get(label, 0.0) + r['amount']
    out['heads'] = sorted(({'head': k, 'amount': round(v, 2)} for k, v in heads.items()), key=lambda x: -x['amount'])
    out['days'] = sorted(days)
    if not show_owner:
        out['drawings'] = None
    return out


def month_state(year, month):
    reference = f'EXP-{year}{month:02d}'
    start = datetime.date(year, month, 1)
    end = (start + datetime.timedelta(days=32)).replace(day=1) - datetime.timedelta(days=1)
    vouchers = JournalEntry.objects.filter(source=JournalEntry.SOURCE_VOUCHER, date__range=(start, end)).exclude(
        reference__startswith='EXP-').exclude(reference__startswith='SEED').count()
    return {'already_loaded': JournalEntry.objects.filter(reference=reference).exists(), 'vouchers_entered': vouchers}


@transaction.atomic
def post_month(rows, year, month, user):
    applier = _Applier({'expenses': [{'month': f'{year}-{month:02d}', 'rows': rows}]}, log=lambda *_: None)
    applier.owner = user
    heads = applier._expense_heads(rows)
    applier._expense_month({'month': f'{year}-{month:02d}', 'rows': rows}, heads)
    return applier.result.get('expenses', {}).get(f'{year}-{month:02d}', {})
