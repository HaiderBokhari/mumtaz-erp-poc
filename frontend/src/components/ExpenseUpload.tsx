import { useState } from 'react'
import api from '../api/client'

/**
 * Expense register → "Upload month from Excel" (Haider / Mueed, 30 Dec 2026): their expense workbook, one
 * month's tab, checked first and then posted. Backend: accounting/expense_upload.py.
 */

interface Check {
  sheets: string[]; sheet: string; month: string; already_loaded: boolean; vouchers_entered: number
  lines: number; running: number; drawings: number | null; payroll: number; days: number[]
  heads: { head: string; amount: number }[]; posted?: boolean
}

const rs = (v: number) => `Rs ${Math.round(v).toLocaleString('en-PK')}`

export default function ExpenseUpload({ month, onPosted }: { month: string; onPosted: (month: string) => void }) {
  const [file, setFile] = useState<File | null>(null)
  const [forMonth, setForMonth] = useState(month)
  const [sheet, setSheet] = useState('')
  const [check, setCheck] = useState<Check | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function send(confirm: boolean, tab = sheet) {
    if (!file) return
    setBusy(true); setError('')
    const body = new FormData()
    body.append('file', file)
    body.append('month', forMonth)
    if (tab) body.append('sheet', tab)
    body.append('confirm', confirm ? '1' : '0')
    try {
      const r = await api.post<Check>('accounting/expense-upload/', body)
      setCheck(r.data)
      setSheet(r.data.sheet)
      if (r.data.posted) onPosted(r.data.month)
    } catch (err: any) {
      setError(err?.response?.data?.detail ?? 'Could not read the file.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="card p-4 space-y-3 no-print">
      <div className="text-sm font-medium text-slate-700">Upload a month from your expense sheet</div>
      <p className="text-xs text-slate-500 max-w-3xl">
        Choose your expense workbook (e.g. EXPNESS 2026), the month, and its tab. The system shows the totals first;
        nothing is saved until you press Post. Each line becomes an expense voucher on its day, under its own head.
        Staff salary is left out (it comes from payroll). A month can be loaded once; for days after that, use
        Vouchers → + New Voucher.
      </p>
      <div className="flex flex-wrap items-end gap-3">
        <label className="text-sm">Expense sheet (.xlsx)
          <input className="input" type="file" accept=".xlsx" onChange={(e) => { setFile(e.target.files?.[0] ?? null); setCheck(null); setSheet('') }} />
        </label>
        <label className="text-sm">Month
          <input className="input w-44" type="month" value={forMonth} onChange={(e) => { setForMonth(e.target.value); setCheck(null); setSheet('') }} />
        </label>
        {check && check.sheets.length > 1 && (
          <label className="text-sm">Tab
            <select className="input" value={sheet} onChange={(e) => { setSheet(e.target.value); send(false, e.target.value) }}>
              <option value="">Pick the month's tab…</option>
              {check.sheets.map((s) => <option key={s} value={s}>{s}</option>)}
            </select>
          </label>
        )}
        <button type="button" className="btn-secondary" disabled={!file || busy} onClick={() => send(false)}>{busy ? 'Reading…' : 'Check'}</button>
      </div>

      {error && <div className="rounded-lg bg-red-50 text-red-700 text-sm px-3 py-2">{error}</div>}

      {check && check.sheet && (
        <div className="space-y-2 text-sm">
          {check.posted && <div className="rounded-lg bg-emerald-50 text-emerald-700 px-3 py-2">Posted: {check.month} is now in the expense register.</div>}
          {!check.posted && check.already_loaded && <div className="rounded-lg bg-amber-50 text-amber-800 px-3 py-2">{check.month} is already loaded from the sheet. Enter any later expenses as vouchers.</div>}
          {!check.already_loaded && check.vouchers_entered > 0 && (
            <div className="rounded-lg bg-amber-50 text-amber-800 px-3 py-2">
              {check.vouchers_entered} voucher(s) were already entered by hand for {check.month}. If the sheet has them too, they will be counted twice.
            </div>
          )}
          {check.lines === 0 ? <div className="text-slate-500">The "{check.sheet}" tab has no expenses.</div> : (
            <>
              <div className="flex flex-wrap gap-x-6 gap-y-1">
                <span>Tab <b>{check.sheet}</b>: {check.lines} lines, days {check.days[0]}–{check.days[check.days.length - 1]}</span>
                <span>Running expenses <b>{rs(check.running)}</b></span>
                {check.drawings !== null && <span>Owner drawings <b>{rs(check.drawings)}</b></span>}
                <span className="text-slate-500">Staff salary left to payroll {rs(check.payroll)}</span>
              </div>
              <table className="data-table max-w-xl">
                <thead><tr><th>Head</th><th className="text-right">Amount</th></tr></thead>
                <tbody>{check.heads.map((h) => <tr key={h.head}><td>{h.head}</td><td className="text-right">{rs(h.amount)}</td></tr>)}</tbody>
              </table>
              {!check.already_loaded && (
                <button type="button" className="btn-primary" disabled={busy} onClick={() => send(true)}>
                  {busy ? 'Posting…' : `Post ${check.month} (${check.lines} lines)`}
                </button>
              )}
            </>
          )}
        </div>
      )}
    </div>
  )
}
