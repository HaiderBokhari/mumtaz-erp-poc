from django.conf import settings
from django.db import models, transaction
from django.utils import timezone

from accounting.models import ChartOfAccount, JournalEntry


class Warehouse(models.Model):
    """
    A branch/warehouse. Seeded from Mumtaz & Co's real branch structure:
    Sargodha (HQ), Bhalwal and Bhera (out-stations — questionnaire answer
    #12 notes these need extra internal PO approval, #28 notes users are
    restricted per branch).
    """

    name = models.CharField(max_length=100, unique=True)
    code = models.CharField(max_length=20, unique=True)
    location = models.CharField(max_length=200, blank=True)
    is_head_office = models.BooleanField(default=False)
    requires_po_approval = models.BooleanField(
        default=False,
        help_text='Out-station branches (e.g. Bhera, Bhalwal) require internal PO approval before submission to PTC.',
    )
    is_active = models.BooleanField(default=True)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ['name']

    def __str__(self):
        return self.name

    def stock_on_hand(self, sku_id):
        level = self.stock_levels.filter(sku_id=sku_id).first()
        return level.quantity if level else 0


class StockLedgerEntry(models.Model):
    """
    Append-only movement log — the single source of truth for stock. Every
    other view (stock-on-hand report, inventory analytics, distribution
    out/in summaries) is derived from this table.
    """

    PURCHASE_IN = 'PURCHASE_IN'
    PURCHASE_RETURN_OUT = 'PURCHASE_RETURN_OUT'
    SALE_OUT = 'SALE_OUT'
    SALE_RETURN_IN = 'SALE_RETURN_IN'
    TRANSFER_OUT = 'TRANSFER_OUT'
    TRANSFER_IN = 'TRANSFER_IN'
    ADJUSTMENT = 'ADJUSTMENT'
    OPENING_BALANCE = 'OPENING_BALANCE'

    ENTRY_TYPE_CHOICES = [
        (PURCHASE_IN, 'Purchase received'),
        (PURCHASE_RETURN_OUT, 'Purchase return claimed back to PTC'),
        (SALE_OUT, 'Sale dispatched'),
        (SALE_RETURN_IN, 'Sale return received'),
        (TRANSFER_OUT, 'Transferred out to another warehouse'),
        (TRANSFER_IN, 'Transferred in from another warehouse'),
        (ADJUSTMENT, 'Adjustment (damage / loss / stolen / stock count)'),
        (OPENING_BALANCE, 'Opening balance (data migration)'),
    ]

    warehouse = models.ForeignKey(Warehouse, on_delete=models.PROTECT, related_name='ledger_entries')
    sku = models.ForeignKey('catalog.SKU', on_delete=models.PROTECT, related_name='ledger_entries')
    entry_type = models.CharField(max_length=20, choices=ENTRY_TYPE_CHOICES)
    quantity_change = models.DecimalField(
        max_digits=14, decimal_places=3,
        help_text='Signed quantity in sticks... or whatever base unit the SKU is tracked in. Positive = stock increase.',
    )
    reference = models.CharField(max_length=100, blank=True, help_text='PO/SO/Transfer/Claim number')
    notes = models.CharField(max_length=255, blank=True)
    batch_number = models.CharField(
        max_length=50, blank=True,
        help_text='Batch/lot number, e.g. moisture-sensitive stock — mandatory tracking for VELO (questionnaire #18).',
    )
    expiry_date = models.DateField(
        null=True, blank=True,
        help_text='Batch expiry date, e.g. for VELO (questionnaire #18). Optional for SKUs that do not need it.',
    )
    created_by = models.ForeignKey(
        settings.AUTH_USER_MODEL, null=True, blank=True, on_delete=models.SET_NULL
    )
    created_at = models.DateTimeField(default=timezone.now)

    class Meta:
        ordering = ['-created_at']
        indexes = [
            models.Index(fields=['warehouse', 'sku']),
            models.Index(fields=['entry_type']),
        ]

    def __str__(self):
        return f'{self.warehouse} / {self.sku} {self.quantity_change:+} ({self.entry_type})'

    def save(self, *args, **kwargs):
        is_new = self._state.adding
        with transaction.atomic():
            super().save(*args, **kwargs)
            if is_new:
                StockLevel.apply(self.warehouse_id, self.sku_id, self.quantity_change)


class StockLevel(models.Model):
    """Cached current on-hand quantity per warehouse/SKU, kept in sync by StockLedgerEntry.save()."""

    warehouse = models.ForeignKey(Warehouse, on_delete=models.CASCADE, related_name='stock_levels')
    sku = models.ForeignKey('catalog.SKU', on_delete=models.CASCADE, related_name='stock_levels')
    quantity = models.DecimalField(max_digits=14, decimal_places=3, default=0)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        unique_together = ['warehouse', 'sku']

    def __str__(self):
        return f'{self.warehouse} / {self.sku}: {self.quantity}'

    @classmethod
    def apply(cls, warehouse_id, sku_id, delta):
        level, _ = cls.objects.get_or_create(warehouse_id=warehouse_id, sku_id=sku_id)
        level.quantity = models.F('quantity') + delta
        level.save(update_fields=['quantity', 'updated_at'])

    @classmethod
    @transaction.atomic
    def rebuild_from_ledger(cls):
        """
        Recompute every cached level from the ledger. Needed after ledger rows
        are bulk-inserted (bulk_create skips StockLedgerEntry.save()), e.g. by
        the client data loader; the ledger stays the source of truth.
        """
        totals = (
            StockLedgerEntry.objects.values('warehouse_id', 'sku_id')
            .annotate(total=models.Sum('quantity_change'))
        )
        cls.objects.all().delete()
        cls.objects.bulk_create(
            [cls(warehouse_id=t['warehouse_id'], sku_id=t['sku_id'], quantity=t['total']) for t in totals],
            batch_size=1000,
        )


class SafetyStockLevel(models.Model):
    """
    Minimum safety stock per warehouse/SKU (requirement doc, "Unique to
    Tobacco Distribution" #2: distributors must maintain a minimum safety
    stock under the PTC contract; questionnaire #17: "system should
    generate auto alert to maintain safe levels of stock").
    """

    warehouse = models.ForeignKey(Warehouse, on_delete=models.CASCADE, related_name='safety_stock_levels')
    sku = models.ForeignKey('catalog.SKU', on_delete=models.CASCADE, related_name='safety_stock_levels')
    minimum_quantity = models.DecimalField(max_digits=14, decimal_places=3)

    class Meta:
        unique_together = ['warehouse', 'sku']

    def __str__(self):
        return f'{self.warehouse} / {self.sku}: min {self.minimum_quantity}'

    @property
    def current_quantity(self):
        return self.warehouse.stock_on_hand(self.sku_id)

    @property
    def is_below_minimum(self):
        return self.current_quantity < self.minimum_quantity


class StockTransfer(models.Model):
    """
    Movement of inventory between warehouses (requirement doc, Inventory #5).
    Between dispatch and receipt the stock is "in transit": it has already
    left the source warehouse's on-hand but is not yet in the
    destination's — matching the doc's call to reconcile stock in transit.
    """

    STATUS_DRAFT = 'DRAFT'
    STATUS_IN_TRANSIT = 'IN_TRANSIT'
    STATUS_RECEIVED = 'RECEIVED'
    STATUS_CANCELLED = 'CANCELLED'
    STATUS_CHOICES = [
        (STATUS_DRAFT, 'Draft'),
        (STATUS_IN_TRANSIT, 'In transit'),
        (STATUS_RECEIVED, 'Received'),
        (STATUS_CANCELLED, 'Cancelled'),
    ]

    transfer_number = models.CharField(max_length=30, unique=True)
    from_warehouse = models.ForeignKey(Warehouse, on_delete=models.PROTECT, related_name='transfers_out')
    to_warehouse = models.ForeignKey(Warehouse, on_delete=models.PROTECT, related_name='transfers_in')
    status = models.CharField(max_length=20, choices=STATUS_CHOICES, default=STATUS_DRAFT)
    dispatched_at = models.DateTimeField(null=True, blank=True)
    received_at = models.DateTimeField(null=True, blank=True)
    created_by = models.ForeignKey(
        settings.AUTH_USER_MODEL, null=True, blank=True, on_delete=models.SET_NULL
    )
    created_at = models.DateTimeField(auto_now_add=True)

    def __str__(self):
        return self.transfer_number

    @transaction.atomic
    def dispatch(self, user=None):
        if self.status != self.STATUS_DRAFT:
            raise ValueError('Only a draft transfer can be dispatched.')
        for line in self.lines.select_related('sku'):
            StockLedgerEntry.objects.create(
                warehouse=self.from_warehouse, sku=line.sku,
                entry_type=StockLedgerEntry.TRANSFER_OUT,
                quantity_change=-line.quantity, reference=self.transfer_number,
                created_by=user,
            )
        self.status = self.STATUS_IN_TRANSIT
        self.dispatched_at = timezone.now()
        self.save(update_fields=['status', 'dispatched_at'])

    @transaction.atomic
    def receive(self, user=None):
        if self.status != self.STATUS_IN_TRANSIT:
            raise ValueError('Only an in-transit transfer can be received.')
        for line in self.lines.select_related('sku'):
            StockLedgerEntry.objects.create(
                warehouse=self.to_warehouse, sku=line.sku,
                entry_type=StockLedgerEntry.TRANSFER_IN,
                quantity_change=line.quantity, reference=self.transfer_number,
                created_by=user,
            )
        self.status = self.STATUS_RECEIVED
        self.received_at = timezone.now()
        self.save(update_fields=['status', 'received_at'])


class StockTransferLine(models.Model):
    transfer = models.ForeignKey(StockTransfer, on_delete=models.CASCADE, related_name='lines')
    sku = models.ForeignKey('catalog.SKU', on_delete=models.PROTECT)
    quantity = models.DecimalField(max_digits=14, decimal_places=3)

    def __str__(self):
        return f'{self.transfer.transfer_number}: {self.sku} x {self.quantity}'


class StockAdjustment(models.Model):
    """
    Damaged / lost / stolen stock, and periodic physical-count corrections
    (requirement doc, Inventory #7; questionnaire answer #19: "Periodic
    physical stock count to track discrepancies is mandatory"). Optionally
    linked to a PTC claim reference for reimbursement tracking.
    """

    REASON_DAMAGE = 'DAMAGE'
    REASON_LOST = 'LOST'
    REASON_STOLEN = 'STOLEN'
    REASON_COUNT_CORRECTION = 'COUNT_CORRECTION'
    REASON_CHOICES = [
        (REASON_DAMAGE, 'Damaged'),
        (REASON_LOST, 'Lost'),
        (REASON_STOLEN, 'Stolen'),
        (REASON_COUNT_CORRECTION, 'Physical count correction'),
    ]

    warehouse = models.ForeignKey(Warehouse, on_delete=models.PROTECT, related_name='adjustments')
    sku = models.ForeignKey('catalog.SKU', on_delete=models.PROTECT, related_name='adjustments')
    reason = models.CharField(max_length=20, choices=REASON_CHOICES)
    quantity = models.DecimalField(
        max_digits=14, decimal_places=3,
        help_text='Enter as a positive number; it is applied as a stock decrease unless it is a positive count correction.',
    )
    is_increase = models.BooleanField(default=False, help_text='Tick only for a physical count correction that found MORE stock than recorded.')
    ptc_claim_reference = models.CharField(max_length=50, blank=True)
    notes = models.CharField(max_length=255, blank=True)
    created_by = models.ForeignKey(
        settings.AUTH_USER_MODEL, null=True, blank=True, on_delete=models.SET_NULL
    )
    created_at = models.DateTimeField(auto_now_add=True)
    ledger_entry = models.OneToOneField(
        StockLedgerEntry, null=True, blank=True, on_delete=models.SET_NULL, related_name='adjustment'
    )

    class Meta:
        ordering = ['-created_at']

    def __str__(self):
        return f'{self.get_reason_display()}: {self.sku} x {self.quantity} @ {self.warehouse}'

    @transaction.atomic
    def apply(self, user=None):
        signed_qty = self.quantity if self.is_increase else -self.quantity
        entry = StockLedgerEntry.objects.create(
            warehouse=self.warehouse, sku=self.sku,
            entry_type=StockLedgerEntry.ADJUSTMENT,
            quantity_change=signed_qty,
            reference=self.ptc_claim_reference,
            notes=f'{self.get_reason_display()}: {self.notes}',
            created_by=user,
        )
        self.ledger_entry = entry
        self.created_by = user
        self.save(update_fields=['ledger_entry', 'created_by'])

        value = self.quantity * self.sku.current_cost_price
        if value > 0:
            # A decrease (damage/loss/stolen, or a count correction that found
            # less stock) is an inventory write-off expense. An increase count
            # correction is the reverse — inventory found that wasn't on the
            # books, offset against the same adjustments account.
            if self.is_increase:
                lines = [
                    {'account': ChartOfAccount.INVENTORY, 'debit': value},
                    {'account': ChartOfAccount.INVENTORY_ADJUSTMENTS, 'credit': value},
                ]
            else:
                lines = [
                    {'account': ChartOfAccount.INVENTORY_ADJUSTMENTS, 'debit': value},
                    {'account': ChartOfAccount.INVENTORY, 'credit': value},
                ]
            JournalEntry.create_posted(
                source=JournalEntry.SOURCE_STOCK_ADJUSTMENT, lines=lines,
                narration=f'{self.get_reason_display()}: {self.sku.code} @ {self.warehouse.name}',
                reference=self.ptc_claim_reference, created_by=user,
            )


class GodownMovement(models.Model):
    """
    A line on the distributor's daily godown sheet that the sales entry doesn't
    already give (team requests 3 and 11 Dec 2026): PTC receipts, free/scheme
    stock, depot transfers, D&D, missing stock from CBC, swap, and the reasons
    for a physical-count difference (issued to TSM, stolen, count correction,
    other). One running total per date, SKU and kind; a change posts only the
    difference to the stock ledger (append-only) and, valued at cost, to the
    accounts. See warehouses.godown.
    """

    KIND_PTC = 'PTC_RECEIVED'
    KIND_FREE = 'FREE_STOCK'
    KIND_DEPOT_IN = 'DEPOT_IN'
    KIND_DEPOT_OUT = 'DEPOT_OUT'
    KIND_DND = 'DND'
    KIND_MISSING_CBC = 'MISSING_CBC'
    KIND_SWAP = 'SWAP'
    KIND_TSM = 'TSM_ISSUE'
    KIND_STOLEN = 'STOLEN'
    KIND_COUNT = 'COUNT_CORRECTION'
    KIND_OTHER = 'OTHER'
    # Kamran, 21 Dec 2026: the wholesale stock adjusted on a day, typed after confirming.
    # A memo like the Madam adjustment: no stock ledger entry, not in the closing.
    KIND_MANDI_PENDING = 'MANDI_PENDING'
    # Hamza / Kamran, 23 Dec 2026: Madam adjusted stock kept in the godown (memo), and RTFs /
    # shop sale typed by Kamran (counted in his closing, no ledger entry: see godown.BOOK_KINDS).
    KIND_MADAM_PENDING = 'MADAM_PENDING'
    KIND_RTF = 'RTF'
    KIND_SHOP = 'SHOP_SALE'
    # Kamran, 24 Dec 2026: five blank lines like RTF's whose name he types (e.g. stock an FSO takes).
    CUSTOM_KINDS = [f'CUSTOM{i}' for i in range(1, 6)]
    MEMO_KINDS = [KIND_MANDI_PENDING, KIND_MADAM_PENDING]
    KIND_CHOICES = [
        (KIND_PTC, 'Received from PTC'), (KIND_FREE, 'Free / scheme stock'),
        (KIND_DEPOT_IN, 'Depot transfer in'), (KIND_DEPOT_OUT, 'Depot transfer out'),
        (KIND_DND, 'D&D (damaged)'), (KIND_MISSING_CBC, 'Missing stock from CBC'), (KIND_SWAP, 'Swap'),
        (KIND_TSM, 'Issued to TSM'), (KIND_STOLEN, 'Stolen'), (KIND_COUNT, 'Count correction'),
        (KIND_OTHER, 'Other'), (KIND_MANDI_PENDING, 'Mandi pending'),
        (KIND_MADAM_PENDING, 'Madam pending'), (KIND_RTF, "RTF's"), (KIND_SHOP, 'Shop sale'),
        *[(k, f'Own line {k[-1]}') for k in CUSTOM_KINDS],
    ]

    date = models.DateField(db_index=True)
    warehouse = models.ForeignKey(Warehouse, on_delete=models.PROTECT, related_name='godown_movements')
    sku = models.ForeignKey('catalog.SKU', on_delete=models.PROTECT, related_name='godown_movements')
    kind = models.CharField(max_length=20, choices=KIND_CHOICES)
    quantity = models.DecimalField(max_digits=14, decimal_places=3, help_text='Signed, in M: + into the godown, - out.')
    note = models.CharField(max_length=255, blank=True)
    updated_by = models.ForeignKey(settings.AUTH_USER_MODEL, null=True, blank=True, on_delete=models.SET_NULL,
                                   related_name='+')
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        unique_together = ['date', 'warehouse', 'sku', 'kind']
        ordering = ['-date', 'sku', 'kind']

    def __str__(self):
        return f'{self.date} {self.sku} {self.kind} {self.quantity}'


class GodownLineName(models.Model):
    """
    The name Kamran types on one of his blank godown lines (24 Dec 2026), from this date on:
    the latest name on or before a day is the line's name that day.
    """
    date = models.DateField()
    kind = models.CharField(max_length=20)
    name = models.CharField(max_length=60, blank=True)
    updated_by = models.ForeignKey(settings.AUTH_USER_MODEL, null=True, blank=True, on_delete=models.SET_NULL,
                                   related_name='+')
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        unique_together = ['date', 'kind']
        ordering = ['kind', '-date']

    def __str__(self):
        return f'{self.date} {self.kind} {self.name}'


class GodownCount(models.Model):
    """Physical count of the godown at day end, per SKU, in M (Kamran's reconciliation)."""

    date = models.DateField(db_index=True)
    warehouse = models.ForeignKey(Warehouse, on_delete=models.PROTECT, related_name='godown_counts')
    sku = models.ForeignKey('catalog.SKU', on_delete=models.PROTECT, related_name='godown_counts')
    counted = models.DecimalField(max_digits=14, decimal_places=3)
    updated_by = models.ForeignKey(settings.AUTH_USER_MODEL, null=True, blank=True, on_delete=models.SET_NULL,
                                   related_name='+')
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        unique_together = ['date', 'warehouse', 'sku']


class DSROnHand(models.Model):
    """
    Hamza's closing on hand for a day (22 Dec 2026: "This is our 22 Dec closing on hand,
    please add this on hand in ERP"). The Closing DSR's running book restarts from it: the
    next day's opening is this figure, and earlier days' entries no longer move it.
    One row per Closing DSR column (Sale File column, 'ME<sku id>' Music Edition, CBPMLEP).
    DSR only: no stock or accounts.
    """
    date = models.DateField(db_index=True)
    column = models.CharField(max_length=12)
    quantity_m = models.DecimalField(max_digits=14, decimal_places=3)
    updated_by = models.ForeignKey(settings.AUTH_USER_MODEL, null=True, blank=True, on_delete=models.SET_NULL,
                                   related_name='+')
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        unique_together = ['date', 'column']
        ordering = ['date', 'column']

    def __str__(self):
        return f'{self.date} {self.column} {self.quantity_m}'


class DSRCorrection(models.Model):
    """
    Hamza's corrections on the Closing DSR (17 Dec 2026). The Closing DSR is the
    file given to PTC and must match BIZOM exactly, but salesmen sometimes enter
    a sale under the wrong SKU (e.g. BF 10 as PM 10, same rate), and Music
    Edition packs are counted under their normal flavour in the Sale File while
    PTC wants them separately. A correction is the change (signed, in M) to one
    Closing DSR figure for a day; it carries into the DSR's running balance only.
    It does not touch the Sale File, stock or accounts.

    column: a Sale File column key (e.g. 'JP', 'V630') or a Music Edition column
    'ME<sku id>' (that flavour's Music Edition pack). row: OPENING, RECEIVED or a
    sale channel (DD, VDD, WS, MANDI, VWS, SHOP).
    """
    # MANUAL_IN (Hamza, 30 Dec 2026): manual receiving he types on his DSR (Akhtar types his own on the
    # godown sheet); not a correction of another figure, it adds to the DSR closing and carries forward.
    ROWS = ['OPENING', 'RECEIVED', 'MANUAL_IN', 'DD', 'VDD', 'WS', 'MANDI', 'VWS', 'SHOP']
    SALE_ROWS = ['DD', 'VDD', 'WS', 'MANDI', 'VWS', 'SHOP']

    date = models.DateField(db_index=True)
    column = models.CharField(max_length=12)
    row = models.CharField(max_length=10)
    quantity_m = models.DecimalField(max_digits=14, decimal_places=3)
    updated_by = models.ForeignKey(settings.AUTH_USER_MODEL, null=True, blank=True, on_delete=models.SET_NULL,
                                   related_name='+')
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        unique_together = ['date', 'column', 'row']
        ordering = ['date', 'column', 'row']

    def __str__(self):
        return f'{self.date} {self.column} {self.row} {self.quantity_m:+}'


class GodownIssue(models.Model):
    """
    Kamran's own DR-wise, brand-wise issuance and return from the godown (his
    "issuance & Return" format; requests 21 Dec 2026). The godown sheet's
    "Issued to DRs" line is the total of this issuance, no longer Hamza's Sale
    File issuance. Returns are recorded here as his check; the godown line still
    takes Hamza's returns, as asked. A record only: the stock ledger still follows
    the Sale File, and the godown sheet shows any gap between the two.
    """
    date = models.DateField(db_index=True)
    dr = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT, related_name='godown_issues')
    column = models.CharField(max_length=12, help_text='Sale File column key, e.g. JP or V630.')
    issued_m = models.DecimalField(max_digits=14, decimal_places=3, default=0)
    returned_m = models.DecimalField(max_digits=14, decimal_places=3, default=0)
    updated_by = models.ForeignKey(settings.AUTH_USER_MODEL, null=True, blank=True, on_delete=models.SET_NULL,
                                   related_name='+')
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        unique_together = ['date', 'dr', 'column']
        ordering = ['date', 'dr', 'column']

    def __str__(self):
        return f'{self.date} {self.dr} {self.column} {self.issued_m}/{self.returned_m}'


class DSRChannelTarget(models.Model):
    """
    The month's channel target and ECD per day for Hamza's Daily Sales Review on
    the Closing DSR (16-17 Dec 2026): ECD per day is a fixed figure per channel
    that Zubair sahib gives each month. In M.
    """
    SECTIONS = ['FMC', 'NC']
    CHANNELS = ['DD', 'VDD', 'WS', 'VWS', 'MANDI']

    year = models.PositiveIntegerField()
    month = models.PositiveSmallIntegerField()
    section = models.CharField(max_length=3)
    channel = models.CharField(max_length=10)
    target_m = models.DecimalField(max_digits=14, decimal_places=3, default=0)
    ecd_per_day = models.DecimalField(max_digits=14, decimal_places=3, default=0)
    updated_by = models.ForeignKey(settings.AUTH_USER_MODEL, null=True, blank=True, on_delete=models.SET_NULL,
                                   related_name='+')
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        unique_together = ['year', 'month', 'section', 'channel']
        ordering = ['year', 'month', 'section', 'channel']

    def __str__(self):
        return f'{self.year}-{self.month:02d} {self.section} {self.channel}: {self.target_m}'
