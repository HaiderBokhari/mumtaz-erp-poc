"""
Hamza's Velo 8 mg SKUs (added 29 Dec 2026 as "POLAR MINT 8 MG" and "VELO BERRY FROEST 8 MG"): named as
BIZOM writes them, so BIZOM invoices match by themselves and they sit with the other Velos in lists
(Awais, 30 Dec: "no option for PM 8mg in drop down list"). Matched by PTC code; no-op where absent.
"""
from django.db import migrations

NAMES = {'10264981': 'VELO Polar Mint 8MG', '10264917': 'VELO Berry Frost 8MG'}


def rename(apps, schema_editor):
    SKU = apps.get_model('catalog', 'SKU')
    for code, name in NAMES.items():
        for sku in SKU.objects.filter(code=code):
            old = sku.bizom_name or sku.name
            aliases = [n for n in (sku.bizom_aliases or '').splitlines() if n.strip()]
            if old and old != name and old not in aliases:
                aliases.append(old)
            sku.name = sku.bizom_name = name
            sku.bizom_aliases = '\n'.join(aliases)
            sku.save(update_fields=['name', 'bizom_name', 'bizom_aliases'])


class Migration(migrations.Migration):
    dependencies = [('catalog', '0004_sku_manage_products')]
    operations = [migrations.RunPython(rename, migrations.RunPython.noop)]
