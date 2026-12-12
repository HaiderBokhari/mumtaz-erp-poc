import { KeyboardEvent, useEffect, useState } from 'react'
import api from '../api/client'

interface Row { date: string; online: string; other: string; invoice: string; balance: string; seeded: boolean }
interface Sheet {
  month: string; opening: string; rows: Row[]
  totals: { online: string; other: string; invoice: string }; closing: string
  saved?: { days_changed: number }
}

const n = (v: string | number | undefined) => Number(v || 0)
const money = (v: number) => (Math.abs(v) < 0.005 ? '' : v.toLocaleString('en-PK', { minimumFractionDigits: 2, maximumFractionDigits: 2 }))
const thisMonth = () => new Date().toISOString().slice(0, 7)

/** SAP balance with PTC, in Kamran's "SAP BALANCE SARGODHA" format (12 Dec 2026). */
export default function SapBalancePage() {
  const [month, setMonth] = useState(thisMonth())
  const [sheet, setSheet] = useState<Sheet | null>(null)
  const [edits, setEdits] = useState<Record<string, string>>({})
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')

  useEffect(() => {
    setMessage('')
    setError('')
    setEdits({})
    api.get<Sheet>('sap-balance/', { params: { month } }).then((r) => setSheet(r.data))
      .catch((e) => setError(e?.response?.data?.detail ?? 'Could not load the SAP balance.'))
  }, [month])

  if (error && !sheet) return <div className="text-red-600 text-sm">{error}</div>
  if (!sheet) return <div className="text-slate-500 text-sm">Loading...</div>

  const stored = (r: Row) => (n(r.online) ? String(n(r.online)) : '')
  const changed = Object.entries(edits).filter(([d, v]) => n(v) !== n(sheet.rows.find((r) => r.date === d)?.online))
  const showOther = n(sheet.totals.other) !== 0

  // Live running balance including unsaved entries, like the Excel formula.
  let running = n(sheet.opening)
  const live = sheet.rows.map((r) => {
    const online = edits[r.date] !== undefined ? n(edits[r.date]) : n(r.online)
    running += online + n(r.other) - n(r.invoice)
    return { ...r, onlineNow: online, balanceNow: running }
  })
  const totalOnline = live.reduce((s, r) => s + r.onlineNow, 0)

  async function save() {
    setSaving(true)
    setError('')
    try {
      const values = Object.fromEntries(changed)
      const r = await api.post<Sheet>('sap-balance/', { month, values })
      setSheet(r.data)
      setEdits({})
      setMessage(`Saved ${r.data.saved?.days_changed ?? 0} day(s). Each change is posted as a bank payment to PTC.`)
    } catch (e: any) {
      setError(e?.response?.data?.detail ?? 'Could not save.')
    } finally {
      setSaving(false)
    }
  }

  function move(e: KeyboardEvent<HTMLInputElement>, i: number) {
    const next = e.key === 'ArrowDown' || e.key === 'Enter' ? i + 1 : e.key === 'ArrowUp' ? i - 1 : null
    if (next === null) return
    e.preventDefault()
    document.querySelector<HTMLInputElement>(`input[data-sap="${next}"]`)?.focus()
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold">SAP Balance Sargodha</h1>
          <p className="text-sm text-slate-500 max-w-3xl">
            What was paid online to PTC (SAP online), less that day&rsquo;s PTC invoice amount, and the remaining SAP
            balance. Type the day&rsquo;s online payment; the invoice amount comes from the PTC invoices / PTC receiving.
            Positive balance = money with PTC; negative = owed to PTC.
          </p>
        </div>
        <div className="flex items-center gap-2 no-print">
          <input type="month" className="input w-auto" value={month} max={thisMonth()} onChange={(e) => e.target.value && setMonth(e.target.value)} />
          <button className="btn-secondary" onClick={() => window.print()}>Print</button>
          <button className="btn-primary" disabled={!changed.length || saving} onClick={save}>
            {saving ? 'Saving...' : changed.length ? `Save ${changed.length} change${changed.length > 1 ? 's' : ''}` : 'Saved'}
          </button>
        </div>
      </div>
      {message && <div className="rounded-lg bg-emerald-50 text-emerald-800 text-sm px-3 py-2">{message}</div>}
      {error && <div className="rounded-lg bg-red-50 text-red-700 text-sm px-3 py-2">{error}</div>}

      <div className="card overflow-auto max-h-[calc(100vh-14rem)]">
        <table className="data-table text-sm">
          <thead className="sticky top-0 z-20 bg-white shadow-[0_1px_0_0_rgb(226,232,240)]">
            <tr>
              <th>Date</th>
              <th className="text-right">SAP online</th>
              <th className="text-right">Invoice amount</th>
              {showOther && <th className="text-right">Incentive / returns</th>}
              <th className="text-right">Remaining SAP balance</th>
            </tr>
          </thead>
          <tbody>
            <tr className="bg-slate-50 text-slate-600">
              <td colSpan={showOther ? 4 : 3}>Balance brought forward</td>
              <td className="text-right font-medium">{money(n(sheet.opening)) || '0.00'}</td>
            </tr>
            {live.map((r, i) => {
              const value = edits[r.date] ?? stored(r)
              const dirty = edits[r.date] !== undefined && n(edits[r.date]) !== n(r.online)
              return (
                <tr key={r.date}>
                  <td className="whitespace-nowrap">{Number(r.date.slice(8))}</td>
                  <td className="text-right py-0.5">
                    <div className="flex items-center justify-end gap-2">
                      {r.seeded && !dirty && <span className="text-[10px] text-amber-700" title="No payment data for this day: the payment was assumed equal to the invoice. Type the real amount.">assumed</span>}
                      <input type="number" step="0.01" inputMode="decimal" data-sap={i} value={value}
                        onFocus={(e) => e.currentTarget.select()} onKeyDown={(e) => move(e, i)}
                        onChange={(e) => setEdits((x) => ({ ...x, [r.date]: e.target.value }))}
                        className={`w-40 rounded border px-2 py-1 text-right text-sm focus:outline-none focus:ring-2 focus:ring-brand-500 ${dirty ? 'border-amber-400 bg-amber-50' : 'border-slate-200'}`} />
                    </div>
                  </td>
                  <td className="text-right">{money(n(r.invoice))}</td>
                  {showOther && <td className="text-right text-slate-500">{money(n(r.other))}</td>}
                  <td className={`text-right font-medium ${r.balanceNow < -0.005 ? 'text-red-600' : ''}`}>{money(r.balanceNow) || '0.00'}</td>
                </tr>
              )
            })}
          </tbody>
          <tfoot>
            <tr className="bg-slate-50 font-semibold">
              <td className="py-2 px-3">Total</td>
              <td className="text-right px-3">{money(totalOnline)}</td>
              <td className="text-right px-3">{money(n(sheet.totals.invoice))}</td>
              {showOther && <td className="text-right px-3">{money(n(sheet.totals.other))}</td>}
              <td className={`text-right px-3 ${live.length && live[live.length - 1].balanceNow < -0.005 ? 'text-red-600' : ''}`}>
                {money(live.length ? live[live.length - 1].balanceNow : n(sheet.opening)) || '0.00'}
              </td>
            </tr>
          </tfoot>
        </table>
      </div>
      <p className="text-xs text-slate-500">
        Remaining = yesterday&rsquo;s balance + SAP online − invoice amount (+ any trade incentive or return from PTC). The
        balance carries into the next month. Days marked &ldquo;assumed&rdquo; had no payment data (September load), so the
        payment was taken as equal to the invoice; typing the real amount corrects it. Saving posts the change as a bank
        payment to PTC in the accounts.
      </p>
    </div>
  )
}
