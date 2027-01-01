from decimal import Decimal

import calendar
import datetime
from collections import defaultdict

from django.conf import settings
from django.db.models import Q, Sum
from django.utils import timezone
from rest_framework import viewsets
from rest_framework.decorators import action
from rest_framework.exceptions import PermissionDenied, ValidationError
from rest_framework.permissions import IsAuthenticated
from rest_framework.views import APIView
from rest_framework.response import Response

from accounts.permissions import RolePermission

from .models import AccountGroup, ChartOfAccount, JournalEntry, JournalLine, Party, Voucher
from .serializers import (
    AccountGroupSerializer, ChartOfAccountSerializer, JournalEntrySerializer,
    PartySerializer, VoucherSerializer,
)


def _next_voucher_number(voucher_type):
    year = timezone.localdate().year
    prefix = {'PAYMENT': 'PV', 'JOURNAL': 'JV', 'EXPENSE': 'EV'}.get(voucher_type, 'VV')
    seq = Voucher.objects.filter(voucher_number__startswith=f'{prefix}-{year}-').count() + 1
    candidate = f'{prefix}-{year}-{seq:05d}'
    while Voucher.objects.filter(voucher_number=candidate).exists():
        seq += 1
        candidate = f'{prefix}-{year}-{seq:05d}'
    return candidate


def _aging_bucket(days):
    if days <= 30:
        return '0-30'
    if days <= 60:
        return '31-60'
    if days <= 90:
        return '61-90'
    return '90+'


def _party_aging(party):
    """
    Days a party's balance has been continuously outstanding, approximated
    by walking their ledger chronologically and tracking the date the
    balance last crossed from settled (<=0) to owing (>0).
    """
    lines = JournalLine.objects.filter(party=party).select_related('entry').order_by('entry__date', 'entry__id', 'id')
    running = Decimal('0')
    start_date = None
    for line in lines:
        delta = line.debit - line.credit
        if party.party_type == Party.SUPPLIER:
            delta = -delta
        prev = running
        running += delta
        if prev <= 0 < running:
            start_date = line.entry.date
        elif running <= 0:
            start_date = None
    if running <= 0:
        return None
    days = (timezone.localdate() - start_date).days if start_date else 0
    return {
        'party_id': party.id, 'party_name': party.name, 'balance': running,
        'days_outstanding': days, 'bucket': _aging_bucket(days),
    }


class AccountGroupViewSet(viewsets.ModelViewSet):
    queryset = AccountGroup.objects.all()
    serializer_class = AccountGroupSerializer
    permission_classes = [RolePermission]


class ChartOfAccountViewSet(viewsets.ModelViewSet):
    """Account Groups, Subgroups, Chart of Accounts (requirement doc, Accounts #1)."""
    queryset = ChartOfAccount.objects.select_related('group').all()
    serializer_class = ChartOfAccountSerializer
    permission_classes = [RolePermission]
    filterset_fields = ['account_type', 'is_active']
    search_fields = ['code', 'name']


class PartyViewSet(viewsets.ModelViewSet):
    """Suppliers, retailers and wholesalers with a running ledger balance (requirement doc, Accounts #5)."""
    queryset = Party.objects.all()
    serializer_class = PartySerializer
    permission_classes = [RolePermission]
    filterset_fields = ['party_type', 'is_active']
    search_fields = ['name']

    @action(detail=True, methods=['get'])
    def ledger(self, request, pk=None):
        """View and print party ledger (requirement doc, Accounts #5, #7): running balance, optional date range."""
        party = self.get_object()
        qs = JournalLine.objects.filter(party=party).select_related('entry', 'account').order_by(
            'entry__date', 'entry__id', 'id'
        )
        date_from = request.query_params.get('date_from')
        date_to = request.query_params.get('date_to')
        if date_from:
            qs = qs.filter(entry__date__gte=date_from)
        if date_to:
            qs = qs.filter(entry__date__lte=date_to)

        # Opening balance = balance of everything strictly before date_from (0 if no date_from given).
        opening_balance = Decimal('0')
        if date_from:
            prior = JournalLine.objects.filter(party=party, entry__date__lt=date_from)
            totals = prior.aggregate(d=Sum('debit'), c=Sum('credit'))
            delta = (totals['d'] or Decimal('0')) - (totals['c'] or Decimal('0'))
            opening_balance = -delta if party.party_type == Party.SUPPLIER else delta

        running = opening_balance
        rows = []
        for line in qs:
            delta = line.debit - line.credit
            if party.party_type == Party.SUPPLIER:
                delta = -delta
            running += delta
            rows.append({
                'date': line.entry.date, 'narration': line.entry.narration,
                'reference': line.entry.reference, 'account_code': line.account.code,
                'debit': line.debit, 'credit': line.credit, 'balance': running,
            })
        return Response({
            'party': PartySerializer(party).data, 'opening_balance': opening_balance,
            'lines': rows, 'closing_balance': running,
        })

    @action(detail=False, methods=['get'])
    def period(self, request):
        """Every party's opening, debit, credit and closing for a date range (owner request, 31 Dec 2026:
        date filter on Parties & Ledgers). No dates = all time."""
        date_from = request.query_params.get('date_from') or None
        date_to = request.query_params.get('date_to') or None
        lines = JournalLine.objects.filter(party__isnull=False)
        if date_to:
            lines = lines.filter(entry__date__lte=date_to)
        before = Q(entry__date__lt=date_from) if date_from else Q(pk__in=[])
        totals = {r['party_id']: r for r in lines.values('party_id').annotate(
            od=Sum('debit', filter=before), oc=Sum('credit', filter=before),
            d=Sum('debit', filter=~before), c=Sum('credit', filter=~before))}
        zero = Decimal('0')
        out = []
        for party in Party.objects.order_by('name'):
            t = totals.get(party.id, {})
            sign = -1 if party.party_type == Party.SUPPLIER else 1
            opening = sign * ((t.get('od') or zero) - (t.get('oc') or zero))
            debit, credit = t.get('d') or zero, t.get('c') or zero
            out.append({'id': party.id, 'name': party.name, 'party_type': party.party_type, 'opening': opening,
                        'debit': debit, 'credit': credit, 'closing': opening + sign * (debit - credit)})
        return Response(out)

    @action(detail=False, methods=['get'])
    def aged_receivables(self, request):
        """Aged receivables — mandatory per questionnaire #3."""
        rows = [
            _party_aging(p) for p in Party.objects.filter(party_type__in=[Party.RETAILER, Party.WHOLESALER])
        ]
        return Response([r for r in rows if r])

    @action(detail=False, methods=['get'])
    def aged_payables(self, request):
        """Aged payables — mandatory per questionnaire #3."""
        rows = [_party_aging(p) for p in Party.objects.filter(party_type=Party.SUPPLIER)]
        return Response([r for r in rows if r])


def branch_scope(user):
    """
    The one branch (warehouse id) a user's vouchers are limited to, or None for every branch.
    Abdul Mueed, 22 Dec 2026: Sargodha's accountant handles all expenses and cross-checks the
    outstations; at an outstation the DM enters that branch's. So the owner and the
    Accountant see every branch, and anyone else with a branch on their profile sees theirs.
    """
    if user.is_superuser or user.groups.filter(name=settings.ROLE_ACCOUNTANT).exists():
        return None
    profile = getattr(user, 'profile', None)
    return getattr(profile, 'warehouse_id', None)


def _head_office_id():
    from warehouses.models import Warehouse
    return Warehouse.objects.filter(is_head_office=True).values_list('id', flat=True).first()


class VoucherViewSet(viewsets.ModelViewSet):
    """Payment / journal / expense vouchers (requirement doc, Accounts #3, #8, #9)."""
    queryset = Voucher.objects.select_related('party', 'debit_account', 'journal_entry', 'warehouse').prefetch_related('lines')
    serializer_class = VoucherSerializer
    permission_classes = [RolePermission]
    filterset_fields = ['voucher_type', 'status', 'party', 'warehouse']

    def get_queryset(self):
        qs = super().get_queryset()
        scope = branch_scope(self.request.user)
        return qs if scope is None else qs.filter(warehouse_id=scope)

    def _branch(self, serializer):
        scope = branch_scope(self.request.user)
        chosen = serializer.validated_data.get('warehouse')
        if scope is not None:
            if chosen is not None and chosen.id != scope:
                raise PermissionDenied('You can only enter vouchers for your own branch.')
            return scope
        return chosen.id if chosen is not None else _head_office_id()

    def perform_create(self, serializer):
        extra = {'created_by': self.request.user, 'warehouse_id': self._branch(serializer)}
        if not serializer.validated_data.get('voucher_number'):
            extra['voucher_number'] = _next_voucher_number(serializer.validated_data.get('voucher_type', 'JOURNAL'))
        serializer.save(**extra)

    def perform_update(self, serializer):
        serializer.save(warehouse_id=self._branch(serializer))

    @action(detail=True, methods=['post'])
    def post_voucher(self, request, pk=None):
        voucher = self.get_object()
        try:
            voucher.post(user=request.user)
        except ValueError as exc:
            return Response({'detail': str(exc)}, status=400)
        return Response(VoucherSerializer(voucher).data)


class JournalEntryViewSet(viewsets.ReadOnlyModelViewSet):
    """Read-only audit trail of every posted entry, including auto-posted ones from Sales/Purchasing/HR."""
    queryset = JournalEntry.objects.prefetch_related('lines__account', 'lines__party').all()
    serializer_class = JournalEntrySerializer
    permission_classes = [RolePermission]
    filterset_fields = ['source']
    search_fields = ['reference', 'narration']
    ordering_fields = ['date']


class FinancialStatementsViewSet(viewsets.ViewSet):
    """
    Income statement, balance sheet and cashflow statement (requirement
    doc, Accounts #4, #6). A ViewSet (not ModelViewSet) since these are
    computed, not stored — RolePermission checks against JournalEntry's
    `view` permission since all actions here are read-only reports.
    """
    permission_classes = [RolePermission]
    queryset = JournalEntry.objects.none()

    @action(detail=False, methods=['get'])
    def income_statement(self, request):
        date_from = request.query_params.get('date_from') or timezone.localdate().replace(day=1).isoformat()
        date_to = request.query_params.get('date_to') or timezone.localdate().isoformat()
        lines = JournalLine.objects.filter(
            entry__date__gte=date_from, entry__date__lte=date_to
        ).select_related('account')

        income, expenses = {}, {}
        for line in lines:
            acc = line.account
            if acc.account_type == ChartOfAccount.TYPE_INCOME:
                row = income.setdefault(acc.code, {'code': acc.code, 'name': acc.name, 'amount': Decimal('0')})
                row['amount'] += line.credit - line.debit
            elif acc.account_type == ChartOfAccount.TYPE_EXPENSE:
                row = expenses.setdefault(acc.code, {'code': acc.code, 'name': acc.name, 'amount': Decimal('0')})
                row['amount'] += line.debit - line.credit

        total_income = sum((r['amount'] for r in income.values()), Decimal('0'))
        total_expenses = sum((r['amount'] for r in expenses.values()), Decimal('0'))
        return Response({
            'date_from': date_from, 'date_to': date_to,
            'income': list(income.values()), 'expenses': list(expenses.values()),
            'total_income': total_income, 'total_expenses': total_expenses,
            'net_income': total_income - total_expenses,
        })

    @action(detail=False, methods=['get'])
    def balance_sheet(self, request):
        as_of = request.query_params.get('as_of') or timezone.localdate().isoformat()
        lines = JournalLine.objects.filter(entry__date__lte=as_of).select_related('account')

        assets, liabilities, equity = {}, {}, {}
        income_total = expense_total = Decimal('0')
        for line in lines:
            acc = line.account
            net = line.debit - line.credit
            if acc.account_type == ChartOfAccount.TYPE_ASSET:
                assets.setdefault(acc.code, {'code': acc.code, 'name': acc.name, 'amount': Decimal('0')})['amount'] += net
            elif acc.account_type == ChartOfAccount.TYPE_LIABILITY:
                liabilities.setdefault(acc.code, {'code': acc.code, 'name': acc.name, 'amount': Decimal('0')})['amount'] += -net
            elif acc.account_type == ChartOfAccount.TYPE_EQUITY:
                equity.setdefault(acc.code, {'code': acc.code, 'name': acc.name, 'amount': Decimal('0')})['amount'] += -net
            elif acc.account_type == ChartOfAccount.TYPE_INCOME:
                income_total += -net
            elif acc.account_type == ChartOfAccount.TYPE_EXPENSE:
                expense_total += net

        equity_rows = list(equity.values())
        equity_rows.append({'code': 'RE', 'name': 'Retained Earnings (cumulative)', 'amount': income_total - expense_total})
        total_assets = sum((a['amount'] for a in assets.values()), Decimal('0'))
        total_liabilities = sum((l['amount'] for l in liabilities.values()), Decimal('0'))
        total_equity = sum((e['amount'] for e in equity_rows), Decimal('0'))
        return Response({
            'as_of': as_of, 'assets': list(assets.values()), 'liabilities': list(liabilities.values()),
            'equity': equity_rows, 'total_assets': total_assets,
            'total_liabilities': total_liabilities, 'total_equity': total_equity,
        })

    @action(detail=False, methods=['get'])
    def cashflow_statement(self, request):
        date_from = request.query_params.get('date_from') or timezone.localdate().replace(day=1).isoformat()
        date_to = request.query_params.get('date_to') or timezone.localdate().isoformat()
        cash_codes = [ChartOfAccount.CASH, ChartOfAccount.BANK]

        opening = JournalLine.objects.filter(
            account__code__in=cash_codes, entry__date__lt=date_from
        ).aggregate(d=Sum('debit'), c=Sum('credit'))
        opening_cash = (opening['d'] or Decimal('0')) - (opening['c'] or Decimal('0'))

        period = JournalLine.objects.filter(
            account__code__in=cash_codes, entry__date__gte=date_from, entry__date__lte=date_to
        ).select_related('entry')

        by_source = {}
        total_in = total_out = Decimal('0')
        for line in period:
            total_in += line.debit
            total_out += line.credit
            row = by_source.setdefault(line.entry.source, {'source': line.entry.source, 'inflow': Decimal('0'), 'outflow': Decimal('0')})
            row['inflow'] += line.debit
            row['outflow'] += line.credit

        return Response({
            'date_from': date_from, 'date_to': date_to, 'opening_cash': opening_cash,
            'total_inflows': total_in, 'total_outflows': total_out,
            'closing_cash': opening_cash + total_in - total_out, 'by_source': list(by_source.values()),
        })


# Accounts that are not running costs: cost of goods sold and stock write-offs.
NOT_EXPENSE_HEADS = {ChartOfAccount.COST_OF_GOODS_SOLD, ChartOfAccount.INVENTORY_ADJUSTMENTS}


class ExpenseRegisterView(APIView):
    """
    Their monthly expense register (EXPNESS 2026.xlsx): expense heads grouped by section, one
    column per day, for one branch or all. Expenses posted without a voucher (loaded from their
    register, payroll) count under the head office. Owner drawings rows are shown to the owner only.
    """
    permission_classes = [IsAuthenticated]

    def get(self, request):
        user = request.user
        if not (user.is_superuser or user.has_perm('accounting.view_voucher')):
            raise PermissionDenied()
        try:
            year, month = map(int, request.query_params.get('month', '').split('-'))
            start = datetime.date(year, month, 1)
        except ValueError:
            raise ValidationError({'month': 'Use YYYY-MM.'})
        days = calendar.monthrange(year, month)[1]
        end = start.replace(day=days)
        scope = branch_scope(user)
        wanted = request.query_params.get('warehouse') or ''
        if scope is not None:
            wanted = str(scope)
        head_office = _head_office_id()

        heads = Q(account__account_type=ChartOfAccount.TYPE_EXPENSE) & ~Q(account__code__in=NOT_EXPENSE_HEADS)
        if user.is_superuser:
            # Drawings taken through expense entries (their register's owner rows).
            heads |= Q(account__account_type=ChartOfAccount.TYPE_EQUITY, entry__source=JournalEntry.SOURCE_VOUCHER)
        lines = (JournalLine.objects.filter(heads, entry__date__range=(start, end))
                 .select_related('account__group', 'entry__voucher'))
        cells = defaultdict(lambda: defaultdict(Decimal))
        accounts = {}
        for line in lines:
            voucher = getattr(line.entry, 'voucher', None)
            branch = (voucher.warehouse_id if voucher and voucher.warehouse_id else head_office)
            if wanted and str(branch) != wanted:
                continue
            amount = line.debit - line.credit
            if amount:
                cells[line.account_id][line.entry.date.day] += amount
                accounts[line.account_id] = line.account
        sections = defaultdict(list)
        for acc_id, by_day in cells.items():
            total = sum(by_day.values())
            if not total:
                continue
            acc = accounts[acc_id]
            section = 'Owner drawings' if acc.account_type == ChartOfAccount.TYPE_EQUITY else (
                acc.group.name if acc.group and acc.group.parent_id else 'Other expenses')
            sections[section].append({
                'code': acc.code, 'name': acc.name, 'total': str(total),
                'days': {d: str(v) for d, v in sorted(by_day.items()) if v},
            })
        order = sorted(sections, key=lambda k: (k == 'Owner drawings', min(r['code'] for r in sections[k])))
        return Response({
            'month': f'{year}-{month:02d}', 'days': days, 'branch_locked': scope is not None,
            'warehouse': wanted, 'head_office': head_office,
            'sections': [{'name': k, 'rows': sorted(sections[k], key=lambda r: r['code'])} for k in order],
        })


class ExpenseUploadView(APIView):
    """
    Expense register → "Upload month" (Haider / Mueed, 30 Dec 2026): their expense workbook, one month's tab,
    checked first (POST without confirm) then posted (confirm=1). See accounting/expense_upload.py.
    multipart: file, month YYYY-MM, sheet (the month's tab), confirm 0/1.
    """
    permission_classes = [IsAuthenticated]

    def post(self, request):
        from . import expense_upload as eu

        user = request.user
        if not (user.is_superuser or user.has_perm('accounting.add_voucher')):
            raise PermissionDenied()
        upload = request.FILES.get('file')
        if upload is None:
            raise ValidationError({'detail': 'Choose the expense sheet (.xlsx).'})
        try:
            year, month = map(int, str(request.data.get('month') or '').split('-'))
            datetime.date(year, month, 1)
        except ValueError:
            raise ValidationError({'detail': 'Pick the month (YYYY-MM).'})
        try:
            names, _ = eu.read(upload)
            sheet = request.data.get('sheet') or eu.guess_sheet(names, year, month)
            upload.seek(0)
            names, rows = eu.read(upload, sheet)
        except ValueError as exc:
            raise ValidationError({'detail': str(exc)})
        except Exception:  # noqa: BLE001 - not an Excel workbook
            raise ValidationError({'detail': 'Could not read the file. Upload their expense workbook as .xlsx.'})
        state = eu.month_state(year, month)
        out = {'sheets': names, 'sheet': sheet, 'month': f'{year}-{month:02d}', **state,
               **eu.summary(rows, user.is_superuser)}
        if str(request.data.get('confirm')) == '1':
            if state['already_loaded']:
                raise ValidationError({'detail': f'{year}-{month:02d} is already loaded from the sheet.'})
            if not rows:
                raise ValidationError({'detail': f'The "{sheet}" tab has no expenses.'})
            eu.post_month(rows, year, month, user)
            out['posted'] = True
            out['already_loaded'] = True
        return Response(out)
