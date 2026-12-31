"""Move the 23 Dec 2026 stock cut-over (RESET-) off the income statement into an equity account
(owner, 31 Dec 2026): it corrects stock that left in earlier months, not a December loss."""
from django.db import migrations


def forward(apps, schema_editor):
    ChartOfAccount = apps.get_model('accounting', 'ChartOfAccount')
    AccountGroup = apps.get_model('accounting', 'AccountGroup')
    JournalLine = apps.get_model('accounting', 'JournalLine')
    lines = JournalLine.objects.filter(entry__reference__startswith='RESET-', account__code='5100')
    if not lines.exists():
        return
    group = AccountGroup.objects.filter(accounts__account_type='EQUITY').first()
    acc, _ = ChartOfAccount.objects.get_or_create(code='3900', defaults={
        'name': 'Stock cut-over (earlier months)', 'account_type': 'EQUITY', 'group': group})
    lines.update(account=acc)


def backward(apps, schema_editor):
    JournalLine = apps.get_model('accounting', 'JournalLine')
    ChartOfAccount = apps.get_model('accounting', 'ChartOfAccount')
    acc = ChartOfAccount.objects.filter(code='5100').first()
    if acc:
        JournalLine.objects.filter(entry__reference__startswith='RESET-', account__code='3900').update(account=acc)


class Migration(migrations.Migration):
    dependencies = [('accounting', '0004_voucher_branch')]
    operations = [migrations.RunPython(forward, backward)]
