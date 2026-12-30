"""
Monthly DR targets, entered by the team (Haider / Mueed, 30 Dec 2026), instead of being loaded for them.

Their target sheet (TARGET OF OCT NOV DEC.xlsx) is one row per DR: DR | FSO | TARGET (M per month), the same
figure for every month the sheet covers. DR names there are written their own way and change ("javeed" then
"NAVEED 1", "LIAQAT" then "NAEEM" when the beat changes hands), so every row is matched to a DR and shown
before anything is saved:
  1. a name confirmed before (DRNameAlias),
  2. the DR's name, or the one DR whose name starts with it ("FAKHAR" -> Fakhar Hayat),
  3. more than one DR fits ("MURTAZA"): the row's FSO decides, else someone picks.
A 0 target is skipped (a DR with no target; its name may match a DR who has one). Two rows on one DR are both
held for a pick. Matches someone picks are remembered for the next sheet.

Targets are stored per DR per month (requirement doc / questionnaire #24), on the DD non-filer channel as
before: PTC sets them per DR, not per channel.
"""
import re
from decimal import Decimal, InvalidOperation

from django.contrib.auth.models import User
from django.db import transaction

from catalog.models import Channel

from .models import DRNameAlias, SalesTarget

DR_GROUP = 'Distribution Representative'


def norm(name):
    return re.sub(r'[^a-z]', '', str(name or '').lower())


def read_sheet(file):
    """Rows of their sheet: [{row, name, fso, target_m}] from the first sheet with DR and TARGET headings."""
    import openpyxl

    wb = openpyxl.load_workbook(file, data_only=True, read_only=True)
    for ws in wb.worksheets:
        rows, header = [], None
        for n, values in enumerate(ws.iter_rows(values_only=True), start=1):
            cells = [str(v).strip().upper() if v is not None else '' for v in values]
            if header is None:
                if 'DR' in cells and 'TARGET' in cells:
                    header = {name: i for i, name in enumerate(cells) if name}
                continue
            name = str(values[header['DR']] or '').strip()
            if not name:
                continue
            if name.upper() == 'TOTAL':
                break
            raw = values[header['TARGET']]
            try:
                target = Decimal(str(raw)) if raw not in (None, '') else None
            except InvalidOperation:
                target = None
            fso_i = header.get('FSO')
            rows.append({'row': n, 'name': name, 'fso': str(values[fso_i] or '').strip() if fso_i is not None else '',
                         'target_m': target})
        if header is not None:
            return rows
    raise ValueError('No sheet with "DR" and "TARGET" headings found.')


def dr_list():
    drs = (User.objects.filter(groups__name=DR_GROUP, is_active=True)
           .select_related('profile__supervisor__user').order_by('profile__dr_code'))
    out = []
    for u in drs:
        code = getattr(u.profile, 'dr_code', '') or u.username
        if 'DR' not in code.replace('SGD_SGD_', '')[:2]:
            continue  # RTF / shop sale accounts have no target
        sup = u.profile.supervisor
        out.append({'id': u.id, 'name': u.first_name or u.username, 'code': code,
                    'fso': (sup.user.first_name if sup else '') or ''})
    return out


def match_rows(rows, picks=None):
    """Each row with the DR it goes to and why. picks: {row number: dr id} chosen on screen."""
    picks = {int(k): int(v) for k, v in (picks or {}).items() if v}
    drs = dr_list()
    by_id = {d['id']: d for d in drs}
    aliases = dict(DRNameAlias.objects.filter(dr_id__in=by_id).values_list('name', 'dr_id'))
    out = []
    for r in rows:
        key = norm(r['name'])
        row = {**r, 'target_m': float(r['target_m']) if r['target_m'] is not None else None, 'dr': None,
               'how': '', 'candidates': []}
        if r['target_m'] is None or r['target_m'] == 0:
            row['how'] = 'zero'
        if r['row'] in picks and picks[r['row']] in by_id:
            row['dr'], row['how'] = picks[r['row']], row['how'] or 'picked'
        elif key in aliases:
            row['dr'], row['how'] = aliases[key], row['how'] or 'remembered'
        else:
            exact = [d for d in drs if norm(d['name']) == key]
            starts = exact or [d for d in drs if norm(d['name']).startswith(key) or key.startswith(norm(d['name']))]
            words = starts or [d for d in drs if key in [norm(w) for w in d['name'].split()]]
            cands = words
            if len(cands) > 1 and r['fso']:
                by_fso = [d for d in cands if norm(d['fso'])[:3] and norm(d['fso'])[:3] == norm(r['fso'])[:3]]
                cands = by_fso or cands
            if len(cands) == 1:
                row['dr'], row['how'] = cands[0]['id'], row['how'] or 'name'
            else:
                row['candidates'] = [d['id'] for d in (words or [])]
                row['how'] = row['how'] or ('choose' if words else 'not found')
        out.append(row)
    # Two rows with targets on one DR: hold both for a pick (unless both were picked so on purpose).
    seen = {}
    for row in out:
        if row['dr'] and row['how'] != 'zero':
            seen.setdefault(row['dr'], []).append(row)
    for dr_id, same in seen.items():
        if len(same) > 1:
            for row in same:
                if row['how'] != 'picked':
                    row['how'], row['candidates'], row['dr'] = 'twice', [dr_id], None
    for row in out:
        d = by_id.get(row['dr'])
        row['dr_name'] = f"{d['name']} ({d['code'].replace('SGD_SGD_', '')})" if d else ''
        if row['how'] == 'zero':
            row['dr'], row['dr_name'] = None, ''
    return out, drs


def target_channel():
    return Channel.objects.filter(channel_type=Channel.TYPE_DD, filer_status=Channel.NON_FILER).order_by('id').first()


@transaction.atomic
def save_targets(rows, months, user):
    """Set each matched row's target for every month; remember picked names. Returns counts."""
    channel = target_channel()
    saved, skipped = 0, []
    for row in rows:
        if row['how'] == 'zero' or not row['dr']:
            skipped.append(row['name'])
            continue
        for year, month in months:
            SalesTarget.objects.update_or_create(
                dr_id=row['dr'], channel=channel, year=year, month=month,
                defaults={'target_volume_m': Decimal(str(row['target_m']))})
        saved += 1
        if row['how'] in ('picked', 'name') and norm(row['name']):
            DRNameAlias.objects.update_or_create(name=norm(row['name']), defaults={'dr_id': row['dr']})
    return {'saved': saved, 'skipped': skipped}


def month_targets(year, month):
    """{dr id: target M} for one month, all channels together."""
    out = {}
    for t in SalesTarget.objects.filter(year=year, month=month):
        out[t.dr_id] = out.get(t.dr_id, 0) + float(t.target_volume_m)
    return out


@transaction.atomic
def set_one(dr_id, year, month, target, user):
    """One DR's target for one month, typed on the screen (replaces what that month had)."""
    SalesTarget.objects.filter(dr_id=dr_id, year=year, month=month).delete()
    if target:
        SalesTarget.objects.create(dr_id=dr_id, channel=target_channel(), year=year, month=month,
                                   target_volume_m=Decimal(str(target)))
