"""
New product and rate setup (Hamza, 28 Dec 2026: "Company launched a new variant of Velo 8 mg,
I will send everything like rates and commission when I receive stock").

Requirement doc, Inventory #1 (create an SKU with channel-wise prices) and Distribution #1
("Each channel will have its own price for each SKU which can be modified by an authorized
user only"). One form: a new Velo product, or new rates / commission for any product, from a
date. Allowed for the owner and anyone given ``catalog.manage_products`` on the Users screen.

A new Velo SKU shows up by itself as a Sale File / Closing DSR / godown sheet column
(``distribution.actual_entry.entry_columns`` lists every NC SKU). Rates go on each channel's
price list (``ChannelPrice``, append-only by date); the Sale File prices from the non-filer list.
"""
import datetime
import re
from decimal import Decimal, InvalidOperation

from django.db import transaction

from hr.models import CommissionRate

from .models import SKU, Brand, Channel, ChannelPrice, CostPriceHistory

CHANNEL_TYPES = [
    (Channel.TYPE_DD, 'DD (urban retail)'),
    (Channel.TYPE_VDD, 'VDD (rural retail)'),
    (Channel.TYPE_WS, 'UWS (urban wholesale / scattered)'),
    (Channel.TYPE_VWS, 'RWS (rural wholesale / scattered)'),
    (Channel.TYPE_MANDI, 'Mandi'),
]


def can_manage(user):
    return bool(user and user.is_authenticated and (user.is_superuser or user.has_perm('catalog.manage_products')))


def velo_names(flavour, mg, nano):
    """BIZOM-style name and a code for a new Velo, the same shape as the ones BIZOM exports."""
    flavour = ' '.join(flavour.split())
    name = f'VELO {flavour} {mg}MG' + (' - Nano - 15s' if nano else '')
    initials = ''.join(w[0] for w in re.findall(r'[A-Za-z]+', flavour)).upper() or 'X'
    code = f'VELO-{initials}{mg}M' + ('N15S' if nano else '')
    return name, code


def _money(value, field):
    if value in (None, ''):
        return None
    try:
        out = Decimal(str(value).replace(',', '')).quantize(Decimal('0.01'))
    except InvalidOperation:
        raise ValueError(f'{field}: not a number')
    if out < 0:
        raise ValueError(f'{field}: cannot be negative')
    return out


def _price_on(channel, sku, day):
    row = (ChannelPrice.objects.filter(channel=channel, sku=sku, effective_from__lte=day)
           .order_by('-effective_from').first())
    return row.price if row else None


def product_detail(sku, day=None):
    """Current cost, rate per channel type (non-filer / filer) and commission, to prefill the form."""
    day = day or datetime.date.today()
    rates = {}
    for ch in Channel.objects.filter(status=Channel.STATUS_ACTIVE):
        price = _price_on(ch, sku, day)
        if price is not None:
            side = 'filer' if ch.filer_status == Channel.FILER else 'non_filer'
            rates.setdefault(ch.channel_type, {})[side] = str(price)
    rate = CommissionRate.objects.filter(sku=sku).first()
    return {
        'id': sku.id, 'code': sku.code, 'name': sku.name, 'bizom_name': sku.bizom_name,
        'category': sku.category, 'status': sku.status, 'cost_price': str(sku.current_cost_price),
        'rates': rates,
        'commission': {'retail': str(rate.retail_per_m) if rate else '0',
                       'scattered': str(rate.scattered_per_m) if rate else '0'},
    }


def form_data():
    return {
        'channel_types': [{'key': k, 'label': lbl} for k, lbl in CHANNEL_TYPES],
        'brands': list(Brand.objects.exclude(name__startswith='Unconfirmed').exclude(name__iexact='VELO')
                       .order_by('name').values_list('name', flat=True)),
        'products': [{'id': s.id, 'code': s.code, 'name': s.bizom_name or s.name, 'category': s.category}
                     for s in SKU.objects.filter(status=SKU.STATUS_ACTIVE).order_by('category', 'name')],
    }


def _new_checks(data, rates_in):
    missing = [lbl for k, lbl in CHANNEL_TYPES if _money((rates_in.get(k) or {}).get('non_filer'), lbl) is None]
    if missing:
        raise ValueError('Rate needed for: ' + ', '.join(missing))
    cost = _money(data.get('cost_price'), 'Cost price')
    if cost is None:
        raise ValueError('Cost price (PTC invoice rate per M) is needed')
    return cost


def _new_cigarette(new, data, rates_in, user):
    """A new cigarette (FMC) SKU (Hamza, 30 Dec 2026): brand, its BIZOM name, a short Sale File column name."""
    brand_name = ' '.join((new.get('brand') or '').split())
    name = ' '.join((new.get('bizom_name') or '').split())
    label = ' '.join((new.get('column') or '').split()) or name
    if not brand_name or not name:
        raise ValueError('Give the brand and the name exactly as BIZOM shows it')
    if SKU.objects.filter(bizom_name__iexact=name).exists() or SKU.objects.filter(name__iexact=name).exists():
        raise ValueError(f'{name} is already in the system: use "Change rates" for it')
    code = (new.get('code') or '').strip().upper()
    if not code:
        code = re.sub(r'[^A-Z0-9]+', '-', name.upper()).strip('-')[:30]
    if SKU.objects.filter(code__iexact=code).exists():
        raise ValueError(f'Code {code} is already used: change the code')
    cost = _new_checks(data, rates_in)
    brand = Brand.objects.filter(name__iexact=brand_name).first()
    if brand is None:
        brand_code = re.sub(r'[^A-Z0-9]', '', brand_name.upper())[:10] or 'BRAND'
        while Brand.objects.filter(code=brand_code).exists():
            brand_code = brand_code[:8] + str(Brand.objects.count())
        brand = Brand.objects.create(name=brand_name, code=brand_code)
    sku = SKU.objects.create(
        code=code, name=name, bizom_name=name, brand=brand, category=SKU.CATEGORY_FMC, variant=label[:100],
        pack_size='20 HL', sticks_per_pack=20, current_cost_price=cost,
    )
    CostPriceHistory.objects.create(sku=sku, cost_price=cost, changed_by=user, note='New product')
    return sku


def _take_over_alias(sku):
    """
    A BIZOM name that was set to "count as" another product (BIZOM Invoices upload) now belongs to the new
    product (Hamza / Awais, 30 Dec 2026: John Player 20HL had been counted as JP Poly Pack until it got its own SKU).
    """
    from distribution.bizom_upload import _norm

    mine = {_norm(sku.bizom_name), _norm(sku.name)}
    out = []
    for other in SKU.objects.exclude(pk=sku.pk).exclude(bizom_aliases=''):
        names = [n for n in other.bizom_aliases.splitlines() if n.strip()]
        keep = [n for n in names if _norm(n) not in mine]
        if keep != names:
            other.bizom_aliases = '\n'.join(keep)
            other.save(update_fields=['bizom_aliases'])
            out.append(f'BIZOM invoices for {sku.bizom_name} now go to it, no longer to {other.name}')
    return out


@transaction.atomic
def save_product(data, user):
    """
    ``data``: {sku: id} to change an existing product, or {new: {flavour, mg, nano, bizom_name?, code?}}
    for a new Velo; plus effective_from (date), cost_price, rates {channel_type: {non_filer, filer}}
    (filer blank = same as non-filer) and commission {retail, scattered}. Returns (sku, changes).
    """
    try:
        day = datetime.date.fromisoformat(str(data.get('effective_from') or ''))
    except ValueError:
        raise ValueError('Effective from: pick a date')
    rates_in = data.get('rates') or {}
    changes = []

    if data.get('new') and data['new'].get('kind') == 'fmc':
        sku = _new_cigarette(data['new'], data, rates_in, user)
        changes.append(f'new product {sku.bizom_name}')
    elif data.get('new'):
        new = data['new']
        flavour = (new.get('flavour') or '').strip()
        try:
            mg = int(new.get('mg'))
        except (TypeError, ValueError):
            mg = 0
        if not flavour or mg <= 0:
            raise ValueError('Give the flavour and the strength in mg')
        nano = bool(new.get('nano'))
        name, code = velo_names(flavour, mg, nano)
        name = (new.get('bizom_name') or '').strip() or name
        code = (new.get('code') or '').strip().upper() or code
        if SKU.objects.filter(code__iexact=code).exists():
            raise ValueError(f'Code {code} is already used: change the code')
        if SKU.objects.filter(bizom_name__iexact=name).exists():
            raise ValueError(f'{name} is already in the system: use "Change rates" for it')
        cost = _new_checks(data, rates_in)
        brand = Brand.objects.filter(name__iexact='VELO').first() or Brand.objects.create(name='VELO', code='VELO')
        variant = f'{flavour} {mg}MG' + (' - Nano - 15s' if nano else '')
        sku = SKU.objects.create(
            code=code, name=name, bizom_name=name, brand=brand, category=SKU.CATEGORY_NC, variant=variant,
            pack_size=f'Pouch can {mg}mg', sticks_per_pack=15 if nano else 20, current_cost_price=cost,
        )
        CostPriceHistory.objects.create(sku=sku, cost_price=cost, changed_by=user, note='New product')
        changes.append(f'new product {name}')
    else:
        sku = SKU.objects.filter(pk=data.get('sku')).first()
        if not sku:
            raise ValueError('Pick the product')
        cost = _money(data.get('cost_price'), 'Cost price')
        if cost is not None and cost != sku.current_cost_price:
            sku.set_cost_price(cost, changed_by=user, note=f'Rate change from {day}')
            changes.append(f'cost {cost}')

    for ch in Channel.objects.filter(status=Channel.STATUS_ACTIVE):
        given = rates_in.get(ch.channel_type) or {}
        label = dict(CHANNEL_TYPES).get(ch.channel_type, ch.channel_type)
        price = _money(given.get('non_filer'), label)
        if ch.filer_status == Channel.FILER:
            price = _money(given.get('filer'), f'{label} filer') or price
        if price is None or price == _price_on(ch, sku, day):
            continue
        ChannelPrice.objects.update_or_create(channel=ch, sku=sku, effective_from=day,
                                              defaults={'price': price, 'changed_by': user})
        changes.append(f'{ch.name} {price}')

    if data.get('new'):
        changes += _take_over_alias(sku)

    comm = data.get('commission') or {}
    retail = _money(comm.get('retail'), 'Commission (retail)')
    scattered = _money(comm.get('scattered'), 'Commission (scattered)')
    rate, created = CommissionRate.objects.get_or_create(sku=sku)
    if (retail is not None and retail != rate.retail_per_m) or (scattered is not None and scattered != rate.scattered_per_m):
        rate.retail_per_m = retail if retail is not None else rate.retail_per_m
        rate.scattered_per_m = scattered if scattered is not None else rate.scattered_per_m
        rate.save()
        changes.append(f'commission {rate.retail_per_m} / {rate.scattered_per_m} per M')
    return sku, changes
