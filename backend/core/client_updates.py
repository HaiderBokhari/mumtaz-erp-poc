"""
Incremental client updates: answers and files the distributor sends after
the main bundle was loaded. Unlike ``BundleLoader`` this never resets
anything, so it can run on a live instance where staff are already keying
in data. Every step is idempotent (safe to apply twice).

What it applies (team answers, 23 Nov 2026):
- DR devices permanently discontinued in BIZOM are made inactive, so they
  drop out of the daily entry screens (history stays).
- Renames, e.g. DR28 is the wholesale mandi device, not "Shop Sale".
- Monthly DR targets from their "TARGET OCT AND NOV" sheet, matched to DRs
  by name (names the sheet spells differently are listed, not guessed).
- Price-list corrections: each SKU's rate per BIZOM price list is the
  most common invoiced rate, not the month's average (which a few discount
  days pull down, e.g. Gold Leaf), fixing the rates loaded with the bundle.
- Each DR's own sales channel (DD / VDD / MANDI / SHOP), and the channel
  tag on actual-sale rows that have none yet.
- The distributor's own retailer rates for the Sale File (Hamza, 19 Dec 2026:
  BIZOM-derived rates were a few paisa off his), on the DD / VDD price lists from
  a date, with that period's saved sale rows repriced and the revenue difference
  posted (append-only).
- Channel targets and ECD per day for the Closing DSR's Daily Sales Review.
- One month of real expenses from their Expences sheet, replacing the
  seeded running costs (the seeded entries are reversed, not deleted).
  Lines that are a family member's drawings rather than business costs go
  to their own equity account (``expense_accounts``), one per person, and
  lines posted before such a mapping existed are reclassified.

Real client data never goes into git: ``build_client_updates`` reads their
files into a git-ignored ``updates.json.gz`` which is applied with
``apply_client_updates`` locally, or uploaded to the owner-only
``/api/admin/client-bundle/`` like the main bundle.
"""
import calendar
import datetime
import re
from decimal import Decimal

from django.contrib.auth.models import User
from django.db import transaction
from django.utils import timezone

from accounting.models import AccountGroup, ChartOfAccount, JournalEntry, Party


def cutover_account():
    """Equity account for stock cut-overs (RESET-): they correct earlier months, so they never touch the
    income statement (owner, 31 Dec 2026)."""
    acc, _ = ChartOfAccount.objects.get_or_create(
        code=ChartOfAccount.STOCK_CUTOVER, defaults={
            'name': 'Stock cut-over (earlier months)', 'account_type': ChartOfAccount.TYPE_EQUITY,
            'group': AccountGroup.objects.filter(accounts__account_type=ChartOfAccount.TYPE_EQUITY).first()})
    return acc
from catalog.models import Channel
from distribution.models import ActualSale, SalesTarget
from hr.models import Employee

D0 = Decimal('0')
SEEDED_EXPENSE_REF = 'EXP-SEEDED'
SEEDED_EXPENSE_REVERSAL_REF = 'EXP-SEEDED-REV'

# Lines on their expense sheet that are not business running costs.
DRAWINGS_ITEMS = {'owner salary', 'madam all persnol expenses', 'madam all personal expenses'}
# DR/staff salaries are already posted from the pay structure (hr.SalaryPayment).
PAYROLL_ITEMS = {'staff salary'}


def norm(name):
    return re.sub(r'[^a-z]', '', str(name or '').lower())


# Same head spelt two ways across their monthly sheets.
HEAD_ALIASES = {'gymkana': 'gymkhana'}
# Items too generic to name an account on their own (prefixed with their section).
GENERIC_ITEMS = {'others', 'other'}
EXPENSE_HEAD_CODE_START = 6000


def head_key(section, item):
    item = HEAD_ALIASES.get(norm(item), norm(item))
    return (norm(section), item) if item in GENERIC_ITEMS else ('', item)


# -- reading their files ------------------------------------------------------------

def read_targets(path):
    """TARGET OCT AND NOV.xlsx: rows of DR | FSO | TARGET | ACH | %."""
    import openpyxl

    ws = openpyxl.load_workbook(path, data_only=True).worksheets[0]
    rows, header = [], None
    for values in ws.iter_rows(values_only=True):
        cells = [str(v).strip() if v is not None else '' for v in values]
        if header is None:
            if 'DR' in cells and 'TARGET' in cells:
                header = {name: i for i, name in enumerate(cells) if name}
            continue
        name = cells[header['DR']]
        if not name or name.upper() == 'TOTAL':
            if name.upper() == 'TOTAL':
                break
            continue
        raw = values[header['TARGET']]
        rows.append({
            'name': name,
            'fso': cells[header.get('FSO', header['DR'] + 1)],
            'target_m': float(raw) if isinstance(raw, (int, float)) else None,
        })
    return rows


def read_expenses(path, sheet=None):
    """Their monthly Expences sheet: section rows (A, B, ...), item rows with one column per day.
    `sheet` picks a month's tab in their yearly workbook (EXPNESS 2026.xlsx: JAN ... DEC)."""
    import openpyxl

    wb = openpyxl.load_workbook(path, data_only=True)
    ws = wb[sheet] if sheet else wb.worksheets[0]
    day_cols, section, out = None, '', []
    for values in ws.iter_rows(values_only=True):
        cells = list(values)
        first = str(cells[0]).strip() if cells[0] is not None else ''
        label = str(cells[1]).strip() if len(cells) > 1 and cells[1] is not None else ''
        if day_cols is None:
            if first.upper().startswith('SR'):
                day_cols = {}
                for i, v in enumerate(cells):
                    if isinstance(v, (int, float)) and 1 <= v <= 31 and int(v) not in day_cols.values():
                        day_cols[i] = int(v)
            continue
        if first.upper().startswith('GRAND'):
            section = 'Owner'
            continue
        if re.fullmatch(r'[A-Z]', first) and label:
            section = label
            continue
        if not label or label.lower() == 'total':
            continue
        for i, day in day_cols.items():
            v = cells[i] if i < len(cells) else None
            if isinstance(v, (int, float)) and v:
                out.append({'day': day, 'section': section, 'item': label, 'amount': round(float(v), 2)})
    return out


def modal_prices(bundle):
    """{sku name: {price list: rate per M}} — the rate most M were invoiced at."""
    from collections import Counter, defaultdict

    names = bundle['sku_names']
    weight = defaultdict(Counter)
    for order in bundle['orders']:
        pricelist = order[5]
        for idx, m, value, _ait in order[6]:
            if m > 0 and value > 0:
                weight[(names[idx], pricelist)][round(value / m)] += m
    out = defaultdict(dict)
    for (name, pricelist), counter in weight.items():
        rate, _ = counter.most_common(1)[0]
        out[name][pricelist] = rate
    return out


def refine_modal_prices(bundle, rates):
    """Replace each modal whole-rupee rate with the exact average of the lines invoiced at it."""
    from collections import defaultdict

    names = bundle['sku_names']
    acc = defaultdict(lambda: [0.0, 0.0])
    for order in bundle['orders']:
        pricelist = order[5]
        for idx, m, value, _ait in order[6]:
            name = names[idx]
            if m > 0 and value > 0 and round(value / m) == rates.get(name, {}).get(pricelist):
                a = acc[(name, pricelist)]
                a[0] += m
                a[1] += value
    return {name: {pl: round(acc[(name, pl)][1] / acc[(name, pl)][0], 2) for pl in pls}
            for name, pls in rates.items()}


# -- applying -------------------------------------------------------------------------

class UpdateApplier:
    def __init__(self, updates, log=print):
        self.u = updates
        self.log = log
        self.owner = User.objects.filter(is_superuser=True).order_by('id').first()
        self.result = {}

    @transaction.atomic
    def run(self):
        self._inactive()
        self._renames()
        self._new_skus()
        self._sku_aliases()
        self._split_packs()
        self._depot_transfers()
        self._prices()
        self._retail_rates()
        self._channels()
        self._dsr_targets()
        self._dsr_on_hand()
        self._godown_memo()
        self._stock_reset()
        self._targets()
        self._expenses()
        self._ptc_invoice_register()
        self.log('Client updates applied.')
        return self.result

    def _ptc_invoice_register(self):
        """
        PTC invoices kept as a record only (owner, 1 Jan 2027): see purchasing.PTCInvoiceRecord.
        Keyed by invoice number, so applying twice changes nothing. Posts nothing.
        """
        from purchasing.models import PTCInvoiceRecord
        specs = self.u.get('ptc_invoice_register') or []
        made = updated = 0
        for inv in specs:
            _obj, created = PTCInvoiceRecord.objects.update_or_create(invoice_no=inv['no'], defaults={
                'date': datetime.date.fromisoformat(inv['date']),
                'quantity': Decimal(str(inv['qty'])), 'amount': Decimal(str(inv['amount'])),
                'advance_tax': Decimal(str(inv.get('ait', 0))),
                'trade_incentive': Decimal(str(inv.get('trade_incentive', 0))),
                'net_receivable': Decimal(str(inv['net'])), 'fbr_invoice_no': inv.get('fbr_no', ''),
                'lines': inv['lines'], 'source': inv.get('source', '')[:200],
            })
            made += created
            updated += not created
        if specs:
            self.log(f'PTC invoice register (record only): {made} added, {updated} refreshed')
        self.result['ptc_invoice_register'] = made

    def _dr(self, code):
        return User.objects.select_related('profile').filter(profile__dr_code=code).first()

    def _inactive(self):
        codes = self.u.get('inactive_drs', [])
        n = User.objects.filter(profile__dr_code__in=codes, is_active=True).update(is_active=False)
        self.log(f'Inactive DRs: {", ".join(codes) or "none"} ({n} changed)')
        self.result['inactive_drs'] = codes

    def _renames(self):
        for code, name in self.u.get('dr_renames', {}).items():
            user = self._dr(code)
            if user is None or user.first_name == name:
                continue
            old_party = f'DR {code} - {user.get_full_name() or user.username}'
            user.first_name, user.last_name = name, ''
            user.save(update_fields=['first_name', 'last_name'])
            Employee.objects.filter(user=user).update(full_name=name)
            Party.objects.filter(name=old_party).update(name=f'DR {code} - {name}')
            self.log(f'Renamed {code} to {name}')

    def _sku_aliases(self):
        """
        BIZOM names counted under another SKU (distributor, 25 Nov 2026: Music Edition and
        loyalty packs under their permanent variant), so the BIZOM upload matches them.
        """
        from catalog.models import SKU
        from distribution.bizom_upload import _norm
        added = []
        by_name = {_norm(s.bizom_name or s.name): s for s in SKU.objects.all()}
        for alias, target in self.u.get('sku_aliases', {}).items():
            if _norm(alias) in by_name:
                continue   # has its own SKU now (see _split_packs)
            sku = by_name.get(_norm(target))
            if sku is None:
                self.log(f'SKU alias: {target} not found, {alias} left unmatched')
                continue
            names = [n for n in (sku.bizom_aliases or '').splitlines() if n.strip()]
            if _norm(alias) not in {_norm(n) for n in names}:
                sku.bizom_aliases = '\n'.join(names + [alias])
                sku.save(update_fields=['bizom_aliases'])
                added.append(alias)
        self.log(f'SKU aliases: {len(added)} added')
        self.result['sku_aliases'] = added

    def _new_skus(self):
        """
        SKUs launched after the BIZOM export (e.g. Velo 4mg Nano, Dec 2026): created with the
        rate the distributor gave, on every channel's price list from the launch date.
        """
        from catalog.models import SKU, Brand, ChannelPrice, CostPriceHistory
        from hr.models import CommissionRate

        made = []
        for spec in self.u.get('new_skus', []):
            existing = SKU.objects.filter(bizom_name=spec['bizom_name']).first()
            if existing:
                retail, scattered = spec.get('commission', [0, 0])
                CommissionRate.objects.filter(sku=existing).update(retail_per_m=retail, scattered_per_m=scattered)
                cost = Decimal(str(spec.get('cost_rate', spec['rate'])))
                if existing.current_cost_price != cost:
                    existing.current_cost_price = cost
                    existing.save(update_fields=['current_cost_price'])
                    CostPriceHistory.objects.create(sku=existing, cost_price=cost, changed_by=self.owner,
                                                    note=spec.get('note', ''), effective_from=timezone.now())
                    made.append(f"{spec['bizom_name']} cost {cost}")
                continue
            brand = Brand.objects.filter(name=spec['brand']).first() or Brand.objects.create(
                name=spec['brand'], code=re.sub(r'[^A-Z]', '', spec['brand'].upper())[:12] or 'BRAND')
            rate = Decimal(str(spec['rate']))
            cost = Decimal(str(spec.get('cost_rate', spec['rate'])))
            launch = datetime.date.fromisoformat(spec['launch_date'])
            sku = SKU.objects.create(
                code=spec['code'], name=spec['bizom_name'], bizom_name=spec['bizom_name'], brand=brand,
                category=spec['category'], variant=spec.get('variant', ''), pack_size=spec.get('pack_size', ''),
                sticks_per_pack=spec.get('sticks_per_pack', 20), current_cost_price=cost,
            )
            CostPriceHistory.objects.create(
                sku=sku, cost_price=cost, changed_by=self.owner, note=spec.get('note', ''),
                effective_from=timezone.make_aware(datetime.datetime.combine(launch, datetime.time(6))),
            )
            for channel in Channel.objects.all():
                ChannelPrice.objects.create(channel=channel, sku=sku, price=rate, effective_from=launch,
                                            changed_by=self.owner)
            retail, scattered = spec.get('commission', [0, 0])
            CommissionRate.objects.create(sku=sku, retail_per_m=retail, scattered_per_m=scattered)
            made.append(spec['bizom_name'])
        if self.u.get('new_skus'):
            self.log(f'New SKUs: {", ".join(made) or "none (already there)"}')
        self.result['new_skus'] = made

    # Hamza, 23 Dec 2026: Music Edition packs and CbPMO LEP get their own Sale File columns.
    SPLIT_PACKS = ('music edition', 'q2 lep')

    def _split_packs(self):
        """
        BIZOM packs that were counted under their permanent variant (aliases) become SKUs of
        their own, at the same price list, cost and commission, so the Sale File, godown sheet
        and Closing DSR carry them separately. The Closing DSR's old Music Edition columns
        (ME<flavour id>) move to the new SKU's column. Idempotent.
        """
        from catalog.models import SKU, ChannelPrice, CostPriceHistory
        from hr.models import CommissionRate
        from warehouses.models import DSRCorrection, DSROnHand

        made = []
        for base in SKU.objects.exclude(bizom_aliases=''):
            names = [n.strip() for n in base.bizom_aliases.splitlines() if n.strip()]
            keep = []
            for name in names:
                if not any(k in name.lower() for k in self.SPLIT_PACKS):
                    keep.append(name)
                    continue
                code = f"{base.code}-{'ME' if 'music' in name.lower() else 'LEP'}"
                sku = SKU.objects.filter(code=code).first()
                if sku is None:
                    sku = SKU.objects.create(
                        code=code, name=name, bizom_name=name, brand=base.brand, category=base.category,
                        variant=base.variant, pack_size=base.pack_size, sticks_per_pack=base.sticks_per_pack,
                        current_cost_price=base.current_cost_price,
                    )
                    ChannelPrice.objects.bulk_create([
                        ChannelPrice(channel_id=p.channel_id, sku=sku, price=p.price, effective_from=p.effective_from,
                                     changed_by=self.owner)
                        for p in ChannelPrice.objects.filter(sku=base)])
                    CostPriceHistory.objects.create(sku=sku, cost_price=base.current_cost_price, changed_by=self.owner,
                                                    note=f'Split from {base.code}', effective_from=timezone.now())
                    rate = CommissionRate.objects.filter(sku=base).first()
                    CommissionRate.objects.create(sku=sku, retail_per_m=rate.retail_per_m if rate else 0,
                                                  scattered_per_m=rate.scattered_per_m if rate else 0)
                    made.append(name)
                if 'music' in name.lower():
                    for model in (DSROnHand, DSRCorrection):
                        model.objects.filter(column=f'ME{base.id}').update(column=f'V{sku.id}')
            if keep != names:
                base.bizom_aliases = '\n'.join(keep)
                base.save(update_fields=['bizom_aliases'])
        self.log(f'Own SKUs for Music Edition / LEP packs: {", ".join(made) or "none new"}')
        self.result['split_packs'] = made

    def _depot_transfers(self):
        """
        Stock received from another depot (e.g. from Pindi, 9 Sep 2026): a TRANSFER_IN on the
        Sargodha godown's stock ledger, once per reference. Stock only: how it is settled with the
        sending depot is not known yet, so nothing is posted to the accounts.
        """
        from catalog.models import SKU
        from warehouses.models import StockLedgerEntry, StockLevel, Warehouse

        hq = Warehouse.objects.filter(is_head_office=True).first()
        done = []
        for spec in self.u.get('depot_transfers_in', []):
            day = datetime.date.fromisoformat(spec['date'])
            for i, (sku_name, qty) in enumerate(spec['lines']):
                ref = f"{spec['reference']}-{i + 1}"
                if StockLedgerEntry.objects.filter(reference=ref).exists():
                    continue
                sku = SKU.objects.get(bizom_name=sku_name)
                entry = StockLedgerEntry.objects.create(
                    warehouse=hq, sku=sku, entry_type=StockLedgerEntry.TRANSFER_IN,
                    quantity_change=Decimal(str(qty)), reference=ref, created_by=self.owner,
                    notes=f"Depot transfer from {spec['from']}",
                )
                StockLedgerEntry.objects.filter(pk=entry.pk).update(
                    created_at=timezone.make_aware(datetime.datetime.combine(day, datetime.time(9))))
                done.append(f'{sku_name} {qty} M')
        if done:
            StockLevel.rebuild_from_ledger()
        # Paid for: Dr Inventory (+ any tax on it), Cr Bank / Cash. Posted once per reference.
        for spec in self.u.get('depot_transfers_in', []):
            pay = spec.get('payment')
            if not pay or JournalEntry.objects.filter(reference=f"{spec['reference']}-PAY").exists():
                continue
            value, tax = Decimal(str(pay['value'])), Decimal(str(pay.get('tax', 0)))
            lines = [{'account': ChartOfAccount.INVENTORY, 'debit': value}]
            if tax:
                lines.append({'account': ChartOfAccount.ADVANCE_TAX_FBR, 'debit': tax})
            lines.append({'account': ChartOfAccount.BANK if pay['method'] == 'bank' else ChartOfAccount.CASH,
                          'credit': value + tax})
            JournalEntry.create_posted(
                source=JournalEntry.SOURCE_PURCHASE, date=datetime.date.fromisoformat(pay['date']),
                reference=f"{spec['reference']}-PAY", created_by=self.owner, lines=lines,
                narration=f"Paid {spec['from']} for depot transfer {spec['reference']} ({pay['method']})",
            )
            done.append(f"paid Rs {value + tax:,.2f}")
        if self.u.get('depot_transfers_in'):
            self.log(f'Depot transfers in: {", ".join(done) or "already recorded"}')

    def _prices(self):
        from catalog.models import SKU, ChannelPrice

        rates = self.u.get('prices')
        if not rates:
            return
        wholesale = {Channel.TYPE_WS, Channel.TYPE_VWS, Channel.TYPE_MANDI}
        fixed = []
        for sku in SKU.objects.exclude(bizom_name=''):
            lists = rates.get(sku.bizom_name)
            if not lists:
                continue
            retail = lists.get('RETAIL_PRICE_NON_TAX FILER') or max(lists.values())
            for channel in Channel.objects.all():
                if channel.channel_type in wholesale:
                    rate = lists.get('WHOLESALE_PRICE_NON_TAX_FILER') or retail
                elif channel.filer_status == Channel.FILER:
                    rate = lists.get('RETAIL_PRICE_TAX FILER') or retail
                else:
                    rate = retail
                row = ChannelPrice.objects.filter(channel=channel, sku=sku).order_by('effective_from').first()
                rate = Decimal(str(rate)).quantize(Decimal('0.01'))
                if row and abs(row.price - rate) >= 1:
                    # A correction of the loaded list, not a price change: fix the row in place.
                    row.price = rate
                    row.save(update_fields=['price'])
                    fixed.append(f'{sku.bizom_name} / {channel.name}')
        self.log(f'Price list: {len(fixed)} rates corrected' + (f' ({", ".join(sorted({f.split(" / ")[0] for f in fixed}))})' if fixed else ''))
        self.result['prices_fixed'] = fixed

    def _retail_rates(self):
        """
        {"effective_from": date, "rates": {BIZOM SKU name: Rs per M}} on the non-filer DD and
        VDD price lists (Shop sale is priced like DD). Saved Sale File rows on those lists from
        that date are repriced; the difference is posted as a sale / reversal per DR and day.
        """
        from catalog.models import SKU, ChannelPrice
        from distribution.actual_entry import _post_value_delta, q2

        spec = self.u.get('retail_rates') or {}
        if not spec.get('rates'):
            return
        start = datetime.date.fromisoformat(spec['effective_from'])
        skus = {s.bizom_name: s for s in SKU.objects.exclude(bizom_name='')}
        unknown = sorted(n for n in spec['rates'] if n not in skus)
        lists = list(Channel.objects.filter(filer_status=Channel.NON_FILER,
                                            channel_type__in=[Channel.TYPE_DD, Channel.TYPE_VDD]))
        new_rate = {}
        set_count = 0
        for name, raw in spec['rates'].items():
            sku = skus.get(name)
            if not sku:
                continue
            rate = Decimal(str(raw)).quantize(Decimal('0.01'))
            for channel in lists:
                new_rate[(channel.channel_type, sku.id)] = rate
                row, created = ChannelPrice.objects.get_or_create(
                    channel=channel, sku=sku, effective_from=start,
                    defaults={'price': rate, 'changed_by': self.owner})
                if not created and row.price != rate:
                    row.price = rate
                    row.save(update_fields=['price'])
                set_count += 1
        diffs = {}
        repriced = 0
        for sale in ActualSale.objects.filter(date__gte=start, channel_type__in=['DD', 'VDD', 'SHOP']).select_related('dr__profile'):
            rate = new_rate.get(('DD' if sale.channel_type == 'SHOP' else sale.channel_type, sale.sku_id))
            if rate is None or sale.unit_price == rate:
                continue
            key = (sale.dr_id, sale.date)
            diffs[key] = diffs.get(key, D0) + sale.quantity_m * (rate - sale.unit_price)
            sale.unit_price = rate
            sale.save(update_fields=['unit_price'])
            repriced += 1
        drs = {u.id: u for u in User.objects.filter(id__in={k[0] for k in diffs}).select_related('profile')}
        total = D0
        for (dr_id, day), diff in sorted(diffs.items(), key=lambda kv: (kv[0][1], kv[0][0])):
            value = q2(diff)
            if value:
                dr = drs[dr_id]
                _post_value_delta(dr, day, value, D0, f'ACT-{dr.profile.dr_code}-{day:%Y%m%d}-RATE', self.owner)
                total += value
        self.log(f'Retailer rates from {start}: {set_count} price-list rows set, {repriced} sale rows repriced '
                 f'(revenue {total:+} Rs)' + (f'; not found: {", ".join(unknown)}' if unknown else ''))
        self.result['retail_rates'] = {'set': set_count, 'repriced': repriced, 'revenue_change': str(total),
                                       'unknown': unknown}

    def _dsr_on_hand(self):
        """Hamza's closing on hand for a day ({date, values: {column ref: M}}); the Closing DSR restarts from it."""
        from warehouses.godown import resolve_dsr_column, save_dsr_on_hand

        from warehouses.models import DSROnHand

        for spec in self.u.get('dsr_on_hand', []):
            day = datetime.date.fromisoformat(spec['date'])
            if DSROnHand.objects.filter(date=day).exists():
                # Fill only (1 Jan 2027): Hamza's own figures for the day are never overwritten.
                self.log(f'Closing on hand {day}: already there, left as is')
                continue
            values, missing = {}, []
            for ref, qty in spec['values'].items():
                key = resolve_dsr_column(ref)
                if key:
                    values[key] = values.get(key, 0) + qty
                else:
                    missing.append(ref)
            result = save_dsr_on_hand(day, values, self.owner)
            total = sum(Decimal(str(q)) for q in values.values())
            self.log(f'Closing on hand {day}: {result["on_hand"]} figures, {total:,.3f} M'
                     + (f'; no column for {", ".join(missing)}' if missing else ''))

    def _godown_memo(self):
        """Memo lines on Kamran's godown sheet ({date, kind, values: {column: M}}), e.g. his Madam pending."""
        from catalog.models import SKU
        from warehouses.godown import save_day
        from warehouses.models import GodownMovement

        # Velo columns are keyed by SKU id (V<id>), which differs between databases: the file
        # names them by SKU code (e.g. VELO-PM10M).
        velo = {f'{code}': f'V{pk}' for code, pk in SKU.objects.filter(code__startswith='VELO-').values_list('code', 'id')}
        for spec in self.u.get('godown_memo', []):
            day = datetime.date.fromisoformat(spec['date'])
            missing = [c for c in spec['values'] if c.startswith('VELO-') and c not in velo]
            if missing:
                self.log(f"Godown {spec['kind'].lower()} {day}: unknown Velo SKU(s) {', '.join(missing)}, skipped")
            values = {velo.get(c, c): q for c, q in spec['values'].items() if c not in missing}
            if GodownMovement.objects.filter(date=day, kind=spec['kind']).exists():
                # Fill only (1 Jan 2027): Kamran's own lines for the day are never overwritten.
                self.log(f"Godown {spec['kind'].lower().replace('_', ' ')} {day}: already there, left as is")
                continue
            save_day(day, {col: {spec['kind']: str(q)} for col, q in values.items()}, {}, self.owner)
            total = sum(Decimal(str(q)) for q in spec['values'].values())
            self.log(f"Godown {spec['kind'].lower().replace('_', ' ')} {day}: {len(spec['values'])} figures, {total:,.2f} M")

    def _stock_reset(self):
        """
        Cut-over of the system's stock to the team's figures (team request, 24 Dec 2026: Hamza's
        closing on hand is the stock; the Sale File was not saved daily Oct - 22 Dec, so the
        ledger still carried those months' sales, and the adjusted godown held the whole
        BIZOM-vs-actual history). One ADJUSTMENT per SKU dated the day's end brings Sargodha HQ to
        Hamza's closing on hand and the adjusted godown (SGD-ADJ) to 0; Kamran's Madam pending
        stays on his godown sheet until its signs and the Velo figures are confirmed. Valued at cost
        in one journal (stock written down to inventory adjustments). Runs once per date.
        spec: {date, note}.
        """
        from warehouses.godown import _columns
        from warehouses.models import DSROnHand, StockLedgerEntry, Warehouse

        spec = self.u.get('stock_reset')
        if not spec:
            return
        day = datetime.date.fromisoformat(spec['date'])
        reference = f'RESET-{day:%Y%m%d}'
        if StockLedgerEntry.objects.filter(reference=reference).exists():
            self.log(f'Stock reset {day}: already done')
            return
        on_hand = dict(DSROnHand.objects.filter(date=day).values_list('column', 'quantity_m'))
        hq = Warehouse.objects.filter(is_head_office=True).first()
        adj = Warehouse.objects.filter(code='SGD-ADJ').first()
        if not on_hand or not hq:
            self.log(f'Stock reset {day}: no closing on hand for the day, skipped')
            return
        _, sku_col, col_sku = _columns()
        when = timezone.make_aware(datetime.datetime.combine(day, datetime.time(23, 59)))
        note = f"Stock reset to the team's figures ({spec.get('note', 'team request')})"

        def business_day(reference, created_at):
            # The Sale File (ACT-...-YYYYMMDD) and godown sheet (GDN-YYYYMMDD-...) carry their day in the
            # reference; a day saved later is still that day's stock.
            m = re.search(r'(?:^ACT-.*-|^GDN-)(\d{8})', reference or '')
            if m:
                return datetime.datetime.strptime(m.group(1), '%Y%m%d').date()
            return timezone.localtime(created_at).date()

        def balances(wh):
            out = {}
            for sku_id, q, ref, at in (StockLedgerEntry.objects.filter(warehouse=wh)
                                       .values_list('sku_id', 'quantity_change', 'reference', 'created_at')):
                if business_day(ref, at) <= day:
                    out[sku_id] = out.get(sku_id, Decimal('0')) + q
            return out

        targets = []   # (warehouse, sku_id, target)
        hq_bal = balances(hq)
        for sku_id, col in sku_col.items():
            primary = col_sku[col].id == sku_id
            targets.append((hq, sku_id, on_hand.get(col, Decimal('0')) if primary else Decimal('0')))
        # Hamza's on hand is the whole godown: stock on SKUs with no Sale File column (e.g. PTC invoice
        # lines whose code was never matched to a brand) is already counted under the real brands.
        unmapped = [k for k, q in hq_bal.items() if q and k not in sku_col]
        targets += [(hq, sku_id, Decimal('0')) for sku_id in unmapped]
        if adj:
            targets += [(adj, sku_id, Decimal('0')) for sku_id in balances(adj)]
        adj_bal = balances(adj) if adj else {}
        from catalog.models import SKU
        skus = SKU.objects.in_bulk([t[1] for t in targets])
        value, moved = Decimal('0'), {hq.code: Decimal('0'), 'SGD-ADJ': Decimal('0')}
        for wh, sku_id, target in targets:
            current = (hq_bal if wh == hq else adj_bal).get(sku_id, Decimal('0'))
            delta = target - current
            if not delta:
                continue
            entry = StockLedgerEntry.objects.create(warehouse=wh, sku_id=sku_id, entry_type=StockLedgerEntry.ADJUSTMENT,
                                                    quantity_change=delta, reference=reference, created_by=self.owner,
                                                    notes=note)
            StockLedgerEntry.objects.filter(pk=entry.pk).update(created_at=when)
            value += delta * skus[sku_id].current_cost_price
            moved[wh.code] = moved.get(wh.code, Decimal('0')) + delta
        value = value.quantize(Decimal('0.01'))
        if value:
            inv, adjust = ChartOfAccount.INVENTORY, cutover_account()
            lines = ([{'account': inv, 'debit': value}, {'account': adjust, 'credit': value}] if value > 0
                     else [{'account': adjust, 'debit': -value}, {'account': inv, 'credit': -value}])
            JournalEntry.create_posted(source=JournalEntry.SOURCE_STOCK_ADJUSTMENT, date=day, reference=reference,
                                       lines=lines, narration=note, created_by=self.owner)
        names = [skus[k].name for k in unmapped]
        self.log(f'Stock reset {day}: HQ {moved.get(hq.code, 0):+,.3f} M, adjusted godown {moved.get("SGD-ADJ", 0):+,.3f} M, '
                 f'value {value:+,.2f} at cost' + (f'; set to 0 (not on the on hand list): {", ".join(names)}' if names else ''))

    def _dsr_targets(self):
        from warehouses.models import DSRChannelTarget

        rows = self.u.get('dsr_targets') or []
        for r in rows:
            DSRChannelTarget.objects.update_or_create(
                year=r['year'], month=r['month'], section=r['section'], channel=r['channel'],
                defaults={'target_m': Decimal(str(r['target'])), 'ecd_per_day': Decimal(str(r['ecd'])),
                          'updated_by': self.owner})
        if rows:
            self.log(f'Daily Sales Review: {len(rows)} channel targets set')

    def _channels(self):
        from accounts.models import UserProfile
        from distribution.channels import backfill_sale_channels

        for profile in UserProfile.objects.filter(user__groups__name='Distribution Representative', sales_channel=''):
            grade = getattr(Employee.objects.filter(user_id=profile.user_id).select_related('pay_grade').first(),
                            'pay_grade', None)
            profile.sales_channel = Channel.TYPE_VDD if grade and grade.name == 'VDD' else Channel.TYPE_DD
            profile.save(update_fields=['sales_channel'])
        from distribution.channels import sale_channel
        from hr.models import PayGrade

        grades = {g.name: g for g in PayGrade.objects.all()}
        changed = []
        for code, channel in self.u.get('dr_channels', {}).items():
            if UserProfile.objects.filter(dr_code=code).exclude(sales_channel=channel).update(sales_channel=channel):
                changed.append(code)
            for bucket in ('RETAIL', 'SCATTERED'):
                ActualSale.objects.filter(dr__profile__dr_code=code, bucket=bucket).exclude(
                    channel_type=sale_channel(channel, bucket)).update(channel_type=sale_channel(channel, bucket))
            # A DD/VDD DR is paid on that grade's salary structure from now on.
            if channel in (Channel.TYPE_DD, Channel.TYPE_VDD) and channel in grades:
                grade = grades[channel]
                Employee.objects.filter(user__profile__dr_code=code).exclude(pay_grade=grade).update(
                    pay_grade=grade, monthly_salary=grade.fixed,
                    role=f'Distribution Representative ({grade.name})')
        n = backfill_sale_channels()
        self.log(f'Channels: {len(self.u.get("dr_channels", {}))} DR overrides '
                 f'({", ".join(changed) or "none"} changed), {n} sale rows tagged')

    def _targets(self):
        targets = self.u.get('targets')
        if not targets:
            return
        channel = Channel.objects.filter(
            channel_type=Channel.TYPE_DD, filer_status=Channel.NON_FILER).order_by('id').first()
        aliases = {norm(k): v for k, v in self.u.get('target_aliases', {}).items()}
        drs = {}
        for user in User.objects.filter(groups__name='Distribution Representative').select_related('profile'):
            drs.setdefault(norm(user.first_name), user)
            drs[user.profile.dr_code.lower()] = user
        matched, unmatched, skipped_inactive = [], [], []
        zero = []
        for row in targets['rows']:
            if row['target_m'] is None:
                continue
            # A 0 target is a DR with no target (TARGET OF OCT NOV DEC.xlsx, 30 Dec: "NAVEED" / "SAFDAR" under other
            # FSOs). Their names match DRs who do have targets, so a 0 would wipe those: skip it, and say so.
            if not row['target_m']:
                zero.append(row['name'].strip())
                continue
            user = drs.get(aliases.get(norm(row['name']), '').lower()) or drs.get(norm(row['name']))
            if user is None:
                unmatched.append(row['name'])
                continue
            if not user.is_active:
                skipped_inactive.append(row['name'])
                continue
            for year, month in targets['months']:
                # Fill only (1 Jan 2027): a target the team typed on the DR Targets page is never overwritten.
                SalesTarget.objects.get_or_create(
                    dr=user, channel=channel, year=year, month=month,
                    defaults={'target_volume_m': Decimal(str(row['target_m']))},
                )
            matched.append(row['name'])
        self.log(f'Targets: {len(matched)} DRs set for {targets["months"]}; '
                 f'not matched: {", ".join(unmatched) or "none"}; discontinued: {", ".join(skipped_inactive) or "none"}; '
                 f'0 target, skipped: {", ".join(zero) or "none"}')
        self.result['targets'] = {'matched': matched, 'unmatched': unmatched, 'discontinued': skipped_inactive, 'zero': zero}

    def _expenses(self):
        months = self.u.get('expenses')
        if not months:
            return
        months = months if isinstance(months, list) else [months]
        heads = self._expense_heads([row for m in months for row in m['rows']])
        for exp in months:
            self._expense_month(exp, heads)

    def _expense_heads(self, rows):
        """
        One expense account per head on their register (grouped by its section), so expense
        vouchers and the expense register use their own heads (Hamza / Abdul Mueed, 22 Dec 2026).
        Staff salary (payroll) and owner rows are left out. {head_key: account}
        """
        parent = AccountGroup.objects.filter(name='Expenses', parent__isnull=True).first()
        general = ChartOfAccount.get(ChartOfAccount.GENERAL_EXPENSE)
        by_name = {norm(a.name): a for a in ChartOfAccount.objects.filter(account_type=ChartOfAccount.TYPE_EXPENSE)}
        skip = {norm(i) for i in PAYROLL_ITEMS | DRAWINGS_ITEMS} | set(self._expense_accounts())
        out, created = {}, 0
        for row in rows:
            if row['section'] == 'Owner' or norm(row['item']) in skip:
                continue
            key = head_key(row['section'], row['item'])
            if key in out:
                continue
            item = row['item'].strip()
            name = f"{row['section'].strip()} - {item.title()}" if key[0] else item
            account = by_name.get(norm(name))
            if account is None:
                group, _ = AccountGroup.objects.get_or_create(name=row['section'].strip(), parent=parent)
                code = EXPENSE_HEAD_CODE_START
                while ChartOfAccount.objects.filter(code=str(code)).exists():
                    code += 1
                account = ChartOfAccount.objects.create(
                    code=str(code), name=name, account_type=ChartOfAccount.TYPE_EXPENSE,
                    group=group or general.group)
                by_name[norm(name)] = account
                created += 1
            out[key] = account
        if created:
            self.log(f'Expense heads: {created} accounts added from their register')
        return out

    def _expense_month(self, exp, heads):
        year, month = map(int, exp['month'].split('-'))
        reference = f'EXP-{year}{month:02d}'
        special = self._expense_accounts()
        if JournalEntry.objects.filter(reference=reference).exists():
            self._reclassify(reference, special)
            self._reclassify_heads(reference, heads)
            self.log(f'Expenses for {exp["month"]} already posted.')
            return
        # Their real figures replace the seeded estimates: reverse the seeded entries.
        if not JournalEntry.objects.filter(reference=SEEDED_EXPENSE_REVERSAL_REF).exists():
            for entry in JournalEntry.objects.filter(reference=SEEDED_EXPENSE_REF).prefetch_related('lines__account'):
                JournalEntry.create_posted(
                    source=JournalEntry.SOURCE_VOUCHER, date=entry.date, reference=SEEDED_EXPENSE_REVERSAL_REF,
                    narration=f'Reversal: {entry.narration} (replaced by real expenses)', created_by=self.owner,
                    lines=[{'account': line.account, 'debit': line.credit, 'credit': line.debit, 'party': line.party}
                           for line in entry.lines.all()],
                )
        last_day = calendar.monthrange(year, month)[1]
        totals = {'expense': D0, 'drawings': D0, 'payroll_skipped': D0}
        for row in exp['rows']:
            item = norm(row['item'])
            amount = Decimal(str(row['amount']))
            if item in {norm(i) for i in PAYROLL_ITEMS}:
                totals['payroll_skipped'] += amount
                continue
            drawings = item in special or item in {norm(i) for i in DRAWINGS_ITEMS}
            account = special.get(item) or (ChartOfAccount.OWNER_EQUITY if drawings else (
                heads.get(head_key(row['section'], row['item'])) or ChartOfAccount.GENERAL_EXPENSE))
            totals['drawings' if drawings else 'expense'] += amount
            JournalEntry.create_posted(
                source=JournalEntry.SOURCE_VOUCHER,
                date=datetime.date(year, month, min(row['day'], last_day)), reference=reference,
                narration=self._narration(row, drawings),
                created_by=self.owner,
                lines=[{'account': account, 'debit': amount}, {'account': ChartOfAccount.BANK, 'credit': amount}],
            )
        self.log(f'Expenses {exp["month"]}: Rs {totals["expense"]:,.0f} running costs, '
                 f'Rs {totals["drawings"]:,.0f} owner drawings; staff salary Rs {totals["payroll_skipped"]:,.0f} '
                 'left to payroll.')
        self.result.setdefault('expenses', {})[exp['month']] = {k: str(v) for k, v in totals.items()}

    def _reclassify_heads(self, reference, heads):
        """Move a month posted to General Expense onto their heads (append-only, once per entry)."""
        general = ChartOfAccount.get(ChartOfAccount.GENERAL_EXPENSE)
        moved = 0
        for entry in JournalEntry.objects.filter(reference=reference).prefetch_related('lines__account'):
            debit = next((line for line in entry.lines.all() if line.debit), None)
            if debit is None or debit.account_id != general.id or ': ' not in entry.narration:
                continue
            section, item = entry.narration.split(': ', 1)
            target = heads.get(head_key(section, item.split(' - ')[0]))
            marker = f'Reclass of entry #{entry.id}'
            if target is None or JournalEntry.objects.filter(
                    reference=f'{reference}-HEADS', narration__startswith=marker).exists():
                continue
            JournalEntry.create_posted(
                source=JournalEntry.SOURCE_VOUCHER, date=entry.date, reference=f'{reference}-HEADS',
                narration=f'{marker}: {entry.narration} -> {target.name}', created_by=self.owner,
                lines=[{'account': target, 'debit': debit.debit}, {'account': general, 'credit': debit.debit}],
            )
            moved += 1
        if moved:
            self.log(f'{reference}: {moved} lines moved from General Expense to their expense heads')

    def _narration(self, row, drawings):
        label = self.u.get('expense_labels', {}).get(row['item'])
        text = f"{row['section']}: {row['item']}" + (f' - {label}' if label else '')
        return text + (' (drawings)' if drawings else '')

    def _expense_accounts(self):
        """Equity accounts for drawings lines, one per person: {normalised item: account}."""
        out = {}
        equity = ChartOfAccount.get(ChartOfAccount.OWNER_EQUITY)
        for spec in self.u.get('expense_accounts', []):
            account, _ = ChartOfAccount.objects.get_or_create(
                code=spec['code'],
                defaults={'name': spec['name'], 'account_type': equity.account_type, 'group': equity.group},
            )
            for item in spec['items']:
                out[norm(item)] = account
        return out

    def _reclassify(self, reference, special):
        """Move already-posted lines of a mapped item to its own account (append-only)."""
        moved = 0
        for entry in JournalEntry.objects.filter(reference=reference).prefetch_related('lines__account'):
            item = norm(entry.narration.split(': ', 1)[-1].split(' - ')[0].replace(' (drawings)', '').replace(
                ' (owner drawings)', ''))
            target = special.get(item)
            debit = next((line for line in entry.lines.all() if line.debit), None)
            if target is None or debit is None or debit.account_id == target.id:
                continue
            marker = f'Reclass of entry #{entry.id}'
            if JournalEntry.objects.filter(reference=f'{reference}-RECLASS', narration__startswith=marker).exists():
                continue
            JournalEntry.create_posted(
                source=JournalEntry.SOURCE_VOUCHER, date=entry.date, reference=f'{reference}-RECLASS',
                narration=f'{marker}: {entry.narration} -> {target.name}', created_by=self.owner,
                lines=[{'account': target, 'debit': debit.debit}, {'account': debit.account, 'credit': debit.debit}],
            )
            moved += 1
        if moved:
            self.log(f'Reclassified {moved} expense lines to their own accounts')
