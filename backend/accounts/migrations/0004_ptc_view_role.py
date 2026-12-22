"""The read-only "PTC View" role (owner, 21 Dec 2026); see accounts.ptc_view."""
from django.db import migrations

PERMS = [
    ('catalog', 'brand'), ('catalog', 'sku'), ('catalog', 'channel'), ('catalog', 'channelprice'),
    ('distribution', 'shop'), ('distribution', 'salesorder'), ('distribution', 'salestarget'),
    ('purchasing', 'purchaseorder'), ('warehouses', 'warehouse'),
]


def create_role(apps, schema_editor):
    Group = apps.get_model('auth', 'Group')
    Permission = apps.get_model('auth', 'Permission')
    group, _ = Group.objects.get_or_create(name='PTC View')
    for app_label, model in PERMS:
        perm = Permission.objects.filter(content_type__app_label=app_label, codename=f'view_{model}').first()
        if perm:
            group.permissions.add(perm)


class Migration(migrations.Migration):
    dependencies = [
        ('accounts', '0003_password_management'),
        ('auth', '0012_alter_user_first_name_max_length'),
        ('catalog', '0003_sku_bizom_aliases'), ('distribution', '0008_wholesale_sale'),
        ('purchasing', '0004_ptc_trade_discount'), ('warehouses', '0004_dsr_correction'),
    ]
    operations = [migrations.RunPython(create_role, migrations.RunPython.noop)]
