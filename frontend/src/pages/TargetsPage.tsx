import { useEffect, useState } from 'react'
import api from '../api/client'
import ExcelButton from '../components/ExcelButton'

/**
 * DR targets (Haider / Mueed, 30 Dec 2026): each DR's monthly target in M, typed here or uploaded from the
 * team's own target sheet. Every row of the sheet is matched to a DR and shown before saving; names someone
 * picks are remembered for the next sheet. Backend: distribution/targets.py. Achievement is on the owner
 * dashboard's DRs tab and the Scorecard.
 */

interface Dr { id: number; name: string; code: string; fso: string; target_m: number | null }
interface Row {
  row: number; name: string; fso: string; target_m: number | null; dr: number | null; dr_name: string
  how: 'name' | 'remembered' | 'picked' | 'zero' | 'choose' | 'not found' | 'twice'; candidates: number[]
}
interface Check { rows: Row[]; drs: Dr[]; months: string[]; replaces: string[]; open: number; total_m: number; saved?: { saved: number; skipped: string[] } }

const thisMonth = () => new Date().toISOString().slice(0, 7)
const nextMonths = (from: string, n: number) => Array.from({ length: n }, (_, i) => {
  const [y, m] = from.split('-').map(Number)
  const d = new Date(y, m - 1 + i, 1)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
})
const monthName = (m: string) => new Date(`${m}-01T00:00`).toLocaleDateString('en-GB', { month: 'short', year: 'numeric' })
const code = (c: string) => c.replace('SGD_SGD_', '')

const HOW: Record<Row['how'], string> = {
  name: 'matched by name', remembered: 'matched (remembered)', picked: 'picked', zero: '0 target: skipped',
  choose: 'more than one DR fits: pick one', 'not found': 'no DR with this name: pick one', twice: 'two rows on one DR: pick',
}

export default function TargetsPage() {
  const [month, setMonth] = useState(thisMonth())
  const [data, setData] = useState<{ drs: Dr[]; total: number; can_edit: boolean; months_with_targets: string[] } | null>(null)
  const [edits, setEdits] = useState<Record<number, string>>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')
  const [showUpload, setShowUpload] = useState(false)

  const load = () => api.get('targets/', { params: { month } }).then((r) => { setData(r.data); setEdits({}) })
    .catch(() => setError('Could not load targets.'))
  useEffect(() => { setError(''); setMessage(''); load() }, [month]) // eslint-disable-line react-hooks/exhaustive-deps

  async function saveEdits() {
    setBusy(true); setError('')
    try {
      for (const [dr, v] of Object.entries(edits)) await api.put('targets/', { dr: Number(dr), month, target_m: v })
      setMessage(`Saved ${Object.keys(edits).length} target(s) for ${monthName(month)}.`)
      await load()
    } catch (err: any) {
      setError(err?.response?.data?.detail ?? 'Could not save.')
    } finally { setBusy(false) }
  }

  const changed = Object.keys(edits).length
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold">DR Targets</h1>
          <p className="text-sm text-slate-500">Each DR's monthly target in M. Achievement shows on the dashboard (DRs tab) and the Scorecard.</p>
        </div>
        <div className="flex items-center gap-2 no-print">
          <input className="input w-44" type="month" value={month} onChange={(e) => e.target.value && setMonth(e.target.value)} />
          <ExcelButton filename={`Targets ${month}`} />
          {data?.can_edit && <button type="button" className="btn-primary" onClick={() => setShowUpload((v) => !v)}>{showUpload ? 'Close upload' : 'Upload target sheet'}</button>}
        </div>
      </div>

      {showUpload && <TargetUpload month={month} onSaved={(m) => { setShowUpload(false); setMessage('Target sheet saved.'); if (m === month) load(); else setMonth(m) }} />}
      {error && <div className="rounded-lg bg-red-50 text-red-700 text-sm px-3 py-2">{error}</div>}
      {message && <div className="rounded-lg bg-emerald-50 text-emerald-700 text-sm px-3 py-2">{message}</div>}

      {data && (
        <div className="card p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-sm font-medium text-slate-600">{monthName(month)}: total {data.total.toLocaleString('en-PK')} M</div>
            {data.months_with_targets.length > 0 && (
              <div className="text-xs text-slate-500">Months with targets: {data.months_with_targets.slice(0, 8).map(monthName).join(', ')}</div>
            )}
          </div>
          <table className="data-table max-w-3xl">
            <thead><tr><th>DR</th><th>Code</th><th>FSO</th><th className="text-right">Target (M)</th></tr></thead>
            <tbody>
              {data.drs.map((d) => (
                <tr key={d.id}>
                  <td>{d.name}</td><td>{code(d.code)}</td><td>{d.fso}</td>
                  <td className="text-right">
                    {data.can_edit ? (
                      <input className="input w-28 text-right" type="number" min="0" step="1"
                        value={edits[d.id] ?? (d.target_m ?? '')} placeholder="–"
                        onChange={(e) => setEdits((x) => ({ ...x, [d.id]: e.target.value }))} />
                    ) : (d.target_m ?? '–')}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {data.can_edit && (
            <button type="button" className="btn-primary no-print" disabled={!changed || busy} onClick={saveEdits}>
              {busy ? 'Saving…' : changed ? `Save ${changed} change(s) for ${monthName(month)}` : 'Type a target to change it'}
            </button>
          )}
        </div>
      )}
    </div>
  )
}

function TargetUpload({ month, onSaved }: { month: string; onSaved: (firstMonth: string) => void }) {
  const [file, setFile] = useState<File | null>(null)
  const [months, setMonths] = useState<string[]>([month])
  const [picks, setPicks] = useState<Record<number, number>>({})
  const [check, setCheck] = useState<Check | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  // This year's months and the next three (the sheet usually covers the coming months).
  const choices = nextMonths(`${month.slice(0, 4)}-01`, Math.max(12, Number(month.slice(5)) + 3))

  async function send(confirm: boolean, withPicks = picks) {
    if (!file) return
    setBusy(true); setError('')
    const body = new FormData()
    body.append('file', file)
    body.append('months', [...months].sort().join(','))
    body.append('picks', JSON.stringify(withPicks))
    body.append('confirm', confirm ? '1' : '0')
    try {
      const r = await api.post<Check>('targets/', body)
      setCheck(r.data)
      if (r.data.saved) onSaved([...months].sort()[0])
    } catch (err: any) {
      setError(err?.response?.data?.detail ?? 'Could not read the file.')
    } finally { setBusy(false) }
  }
  const toggle = (m: string) => { setMonths((x) => (x.includes(m) ? x.filter((y) => y !== m) : [...x, m])); setCheck(null) }
  const pick = (row: number, dr: string) => { const p = { ...picks, [row]: Number(dr) }; setPicks(p); send(false, p) }

  return (
    <div className="card p-4 space-y-3 no-print">
      <div className="text-sm font-medium text-slate-700">Upload your target sheet</div>
      <p className="text-xs text-slate-500 max-w-3xl">
        The same Excel you use (DR | FSO | TARGET). Tick the month(s) it is for: the same target is set for each.
        Every row is matched to a DR and shown first; nothing is saved until you press Save. If a name can't be
        matched, pick the DR once and the system remembers it next time. Rows with a 0 target are skipped.
      </p>
      <div className="flex flex-wrap items-end gap-3">
        <label className="text-sm">Target sheet (.xlsx)
          <input className="input" type="file" accept=".xlsx" onChange={(e) => { setFile(e.target.files?.[0] ?? null); setCheck(null); setPicks({}) }} />
        </label>
        <button type="button" className="btn-secondary" disabled={!file || !months.length || busy} onClick={() => send(false)}>{busy ? 'Reading…' : 'Check'}</button>
      </div>
      <div className="flex flex-wrap gap-2 text-sm">
        {choices.map((m) => (
          <label key={m} className={`px-2 py-1 rounded border cursor-pointer ${months.includes(m) ? 'bg-brand-600 text-white border-brand-600' : 'border-slate-200'}`}>
            <input type="checkbox" className="hidden" checked={months.includes(m)} onChange={() => toggle(m)} />{monthName(m)}
          </label>
        ))}
      </div>
      {error && <div className="rounded-lg bg-red-50 text-red-700 text-sm px-3 py-2">{error}</div>}
      {check && (
        <div className="space-y-2">
          <div className="text-sm">
            {check.rows.length} rows · {check.total_m.toLocaleString('en-PK')} M a month for {check.months.map(monthName).join(', ')}
            {check.replaces.length > 0 && <span className="text-amber-700"> · replaces the targets already set for {check.replaces.map(monthName).join(', ')}</span>}
          </div>
          <table className="data-table text-sm">
            <thead><tr><th>Sheet row</th><th>Name in sheet</th><th>FSO</th><th className="text-right">Target</th><th>DR in system</th><th>Match</th></tr></thead>
            <tbody>
              {check.rows.map((r) => {
                const open = ['choose', 'not found', 'twice'].includes(r.how)
                return (
                  <tr key={r.row} className={open ? 'bg-amber-50' : r.how === 'zero' ? 'text-slate-400' : ''}>
                    <td>{r.row}</td><td>{r.name}</td><td>{r.fso}</td><td className="text-right">{r.target_m ?? '–'}</td>
                    <td>
                      {r.how === 'zero' ? '–' : (
                        <select className="input py-1" value={r.dr ?? ''} onChange={(e) => pick(r.row, e.target.value)}>
                          <option value="">Pick the DR…</option>
                          {check.drs.map((d) => <option key={d.id} value={d.id}>{d.name} ({code(d.code)}){d.fso ? ` · ${d.fso}` : ''}</option>)}
                        </select>
                      )}
                    </td>
                    <td className={open ? 'text-amber-700 font-medium' : 'text-slate-500'}>{HOW[r.how]}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
          <button type="button" className="btn-primary" disabled={busy || check.open > 0 || !months.length} onClick={() => send(true)}>
            {check.open > 0 ? `Pick the DR for ${check.open} row(s) first` : busy ? 'Saving…' : `Save targets for ${check.months.map(monthName).join(', ')}`}
          </button>
        </div>
      )}
    </div>
  )
}
