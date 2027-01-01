"""
Read the distributor's follow-up files and answers into a git-ignored
updates file (see core/client_updates.py for what gets applied).

Usage:
    python manage.py build_client_updates \
        --source "../artifacts/mumtaz and co response " \
        --manual ../client_data/manual_inputs.json \
        --out ../client_data/updates.json.gz
"""
import gzip
import json
import os

from django.core.management.base import BaseCommand

from core.client_updates import modal_prices, read_expenses, read_targets, refine_modal_prices


class Command(BaseCommand):
    help = "Build a client updates file (inactive DRs, renames, targets, expenses)."

    def add_arguments(self, parser):
        parser.add_argument('--source', required=True)
        parser.add_argument('--manual', required=True)
        parser.add_argument('--out', required=True)
        parser.add_argument('--bundle', help='bundle.json.gz, to correct price-list rates from its BIZOM invoices.')

    def handle(self, *args, **opts):
        with open(opts['manual'], encoding='utf-8') as fh:
            full_manual = json.load(fh)
        manual = full_manual.get('updates', {})
        updates = {
            'kind': 'updates',
            'inactive_drs': manual.get('inactive_drs', []),
            'dr_renames': manual.get('dr_renames', {}),
            'target_aliases': manual.get('target_aliases', {}),
            'dr_channels': manual.get('dr_channels', {}),
            'expense_accounts': manual.get('expense_accounts', []),
            'expense_labels': manual.get('expense_labels', {}),
            'new_skus': manual.get('new_skus', []),
            'depot_transfers_in': manual.get('depot_transfers_in', []),
            'sku_aliases': full_manual.get('sku_merge', {}),
            'retail_rates': manual.get('retail_rates', {}),
            'dsr_targets': manual.get('dsr_targets', []),
            'dsr_on_hand': manual.get('dsr_on_hand', []),
            'godown_memo': manual.get('godown_memo', []),
            'stock_reset': manual.get('stock_reset'),
        }
        for spec in manual.get('targets', []):
            rows = read_targets(os.path.join(opts['source'], spec['file']))
            updates['targets'] = {'months': spec['months'], 'rows': rows}
        updates['expenses'] = [
            {'month': spec['month'], 'rows': read_expenses(os.path.join(opts['source'], spec['file']), spec.get('sheet'))}
            for spec in manual.get('expenses', [])
        ]
        # PTC invoices typed from the scans, record only (owner, 1 Jan 2027); files sit next to the manual.
        updates['ptc_invoice_register'] = []
        for spec in manual.get('ptc_invoice_register', []):
            with open(os.path.join(os.path.dirname(os.path.abspath(opts['manual'])), spec['file']), encoding='utf-8') as fh:
                data = json.load(fh)
            updates['ptc_invoice_register'] += [{**inv, 'source': data.get('_source', '')} for inv in data['invoices']]
        if opts.get('bundle'):
            with gzip.open(opts['bundle'], 'rt', encoding='utf-8') as fh:
                bundle = json.load(fh)
            updates['prices'] = refine_modal_prices(bundle, modal_prices(bundle))
        with gzip.open(opts['out'], 'wt', encoding='utf-8') as fh:
            json.dump(updates, fh)
        self.stdout.write(self.style.SUCCESS(
            f"Wrote {opts['out']}: {len(updates.get('targets', {}).get('rows', []))} target rows, "
            f"{sum(len(m['rows']) for m in updates['expenses'])} expense lines."
        ))
