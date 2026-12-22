"""The "Accountant" role (Abdul Mueed, 22 Dec 2026): expenses for every branch; see accounting.views.branch_scope."""
from django.db import migrations

PERMS = {
    ('accounting', 'party'): ['add', 'change', 'delete', 'view'],
    ('accounting', 'voucher'): ['add', 'change', 'delete', 'view'],
    ('accounting', 'chartofaccount'): ['add', 'change', 'view'],
    ('accounting', 'accountgroup'): ['view'],
    ('accounting', 'journalentry'): ['view'],
    ('distribution', 'drsettlement'): ['view'],
    ('warehouses', 'warehouse'): ['view'],
}


def create_role(apps, schema_editor):
    Group = apps.get_model('auth', 'Group')
    Permission = apps.get_model('auth', 'Permission')
    group, _ = Group.objects.get_or_create(name='Accountant')
    for (app_label, model), actions in PERMS.items():
        for perm in Permission.objects.filter(content_type__app_label=app_label,
                                              codename__in=[f'{a}_{model}' for a in actions]):
            group.permissions.add(perm)


class Migration(migrations.Migration):
    dependencies = [
        ('accounts', '0004_ptc_view_role'),
        ('accounting', '0004_voucher_branch'),
        ('distribution', '0008_wholesale_sale'), ('warehouses', '0005_godown_issue_targets'),
    ]
    operations = [migrations.RunPython(create_role, migrations.RunPython.noop)]
