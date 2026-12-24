import { Fragment, useEffect, useMemo, useState, type KeyboardEvent } from 'react'
import api from '../api/client'
import ExcelButton from '../components/ExcelButton'
import MonthPicker, { monthLabel } from '../components/MonthPicker'
import { formatMoney, formatNumber } from '../utils/format'

interface Column { key: string; label: string; section: 'FMC' | 'NC'; group: string }
interface DayCell { bizom?: string; actual?: string; rate?: string; last_rate?: string }
interface MonthCell { bizom?: string; actual?: string; wholesale_amount?: string; given_amount?: string; cut?: string; priced_m?: string }
interface Outlet<C> { id: number; name: string; bizom_id: string; mandi: boolean; cells: Record<string, C> }
interface DayResponse {
  date: string
  columns: Column[]
  wholesale_rates: Record<string, string>
  outlets: Outlet<DayCell>[]
  spare_rows: number
  sale_file: Record<string, string>
  mandi_dr: { id: number; name: string; code: string } | null
  saved?: { columns: number; shops_added: number }
}
interface MonthResponse {
  month: string
  months: string[]
  days_entered: number
  columns: Column[]
  wholesale_rates: Record<string, string>
  outlets: Outlet<MonthCell>[]
  sale_file: Record<string, string>
}

type Field = 'actual' | 'rate'
type Grid = Record<string, Record<string, Partial<Record<Field, string>>>>

const today = () => new Date().toISOString().slice(0, 10)
const num = (v: string | number | undefined | null) => Number(v || 0)
const fmtM = (v: number) => (Math.abs(v) < 0.0005 ? '' : formatNumber(v.toFixed(2)))
const fmtRs = (v: number) => (Math.abs(v) < 0.5 ? '' : formatMoney(v))
const SECTIONS = [
  { key: 'FMC', title: 'Cigarettes (FMC)' },
  { key: 'NC', title: 'Velo (NC)' },
] as const

const inputClass = (changed: boolean) =>
  `w-20 rounded border px-2 py-1 text-right text-sm focus:outline-none focus:ring-2 focus:ring-brand-500 ${
    changed ? 'border-amber-400 bg-amber-50' : 'border-slate-200'
  }`

function groupsOf(cols: Column[]) {
  const groups: { label: string; span: number }[] = []
  for (const c of cols) {
    const last = groups[groups.length - 1]
    if (last && last.label === c.group) last.span += 1
    else groups.push({ label: c.group, span: 1 })
  }
  return groups
}

/**
 * Arrow keys move between the entry boxes (Kamran, 17 Dec 2026): up / down between the
 * actual and rate-given rows of every wholesaler, left / right between SKUs; Enter goes to
 * the next SKU. Arrows never change the number.
 */
function moveFocus(e: KeyboardEvent<HTMLInputElement>) {
  const [sec, row, col] = (e.currentTarget.dataset.wcell ?? '').split('|')
  let [r, c] = [Number(row), Number(col)]
  if (e.key === 'ArrowRight' || e.key === 'Enter') c += 1
  else if (e.key === 'ArrowLeft') c -= 1
  else if (e.key === 'ArrowDown') r += 1
  else if (e.key === 'ArrowUp') r -= 1
  else return
  e.preventDefault()
  document.querySelector<HTMLInputElement>(`input[data-wcell="${sec}|${r}|${c}"]`)?.focus()
}

/** Mandi wholesale sheet (Awais, 16 Dec 2026): BIZOM vs actual sale per wholesale outlet, at wholesale rate, with the cut. */
export default function WholesalePage() {
  const [view, setView] = useState<'day' | 'month'>('day')
  const [date, setDate] = useState(today())
  const [month, setMonth] = useState(today().slice(0, 7))
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold">
            Mandi Wholesale{view === 'month' ? ` — ${monthLabel(month)}` : ` — ${date}`}
          </h1>
          <p className="text-sm text-slate-500 max-w-3xl">
            Per wholesale outlet and SKU: BIZOM sale from the invoices, the actual sale and the rate the stock was given
            at (Rs per M), typed daily. Wholesale amount = actual &times; BIZOM wholesale rate; cut = wholesale amount
            &minus; actual &times; rate given.
          </p>
        </div>
        <div className="flex rounded-lg border border-slate-300 overflow-hidden text-sm no-print">
          {(['day', 'month'] as const).map((v) => (
            <button key={v} onClick={() => setView(v)}
              className={`px-3 py-1.5 ${view === v ? 'bg-brand-600 text-white' : 'bg-white text-slate-600 hover:bg-slate-50'}`}>
              {v === 'day' ? 'Daily entry' : 'Monthly'}
            </button>
          ))}
        </div>
      </div>
      {view === 'day'
        ? <DailySheet date={date} setDate={setDate} />
        : <MonthlySheet month={month} setMonth={setMonth} />}
    </div>
  )
}

function DailySheet({ date, setDate }: { date: string; setDate: (d: string) => void }) {
  const [data, setData] = useState<DayResponse | null>(null)
  const [grid, setGrid] = useState<Grid>({})
  const [original, setOriginal] = useState<Grid>({})
  const [spareNames, setSpareNames] = useState<string[]>([])
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')

  function apply(res: DayResponse) {
    setData(res)
    const g: Grid = {}
    for (const o of res.outlets) {
      g[o.id] = {}
      for (const [k, c] of Object.entries(o.cells)) {
        if (c.actual !== undefined || c.rate !== undefined) {
          g[o.id][k] = {
            actual: c.actual !== undefined ? String(Number(c.actual)) : '',
            rate: c.rate !== undefined ? String(Number(c.rate)) : '',
          }
        }
      }
    }
    for (let i = 0; i < res.spare_rows; i++) g[`new:${i}`] = {}
    setGrid(g)
    setOriginal(JSON.parse(JSON.stringify(g)))
    setSpareNames(Array.from({ length: res.spare_rows }, () => ''))
  }

  useEffect(() => {
    setMessage('')
    setError('')
    api.get<DayResponse>('actual-sales/wholesale/', { params: { date } }).then((r) => apply(r.data))
  }, [date])

  const changes = useMemo(() => {
    const out: Record<string, Record<string, Partial<Record<Field, string>>>> = {}
    for (const [ref, cols] of Object.entries(grid)) {
      const spare = ref.startsWith('new:')
      const name = spare ? spareNames[Number(ref.slice(4))]?.trim() : ''
      if (spare && !name) continue
      for (const [k, f] of Object.entries(cols)) {
        for (const field of ['actual', 'rate'] as Field[]) {
          const now = f[field] ?? ''
          const was = original[ref]?.[k]?.[field] ?? ''
          if (spare ? now !== '' : now !== was) {
            const key = spare ? `new:${name}` : ref
            out[key] = out[key] ?? {}
            out[key][k] = { ...(out[key][k] ?? {}), [field]: now }
          }
        }
      }
    }
    return out
  }, [grid, original, spareNames])
  const changeCount = Object.values(changes).reduce((n, cols) => n + Object.values(cols).reduce((m, f) => m + Object.keys(f).length, 0), 0)

  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => { if (changeCount) e.preventDefault() }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [changeCount])

  async function save() {
    setSaving(true)
    setMessage('')
    setError('')
    try {
      const res = (await api.post<DayResponse>('actual-sales/wholesale/', { date, rows: changes })).data
      apply(res)
      setMessage(`Saved ${changeCount} cell${changeCount > 1 ? 's' : ''}${res.saved?.shops_added ? `, ${res.saved.shops_added} wholesaler(s) added` : ''}.`)
    } catch (err: any) {
      setError(err?.response?.data?.detail ?? 'Could not save.')
    } finally {
      setSaving(false)
    }
  }

  if (!data) return <div className="text-slate-500 text-sm">Loading...</div>

  const set = (ref: string, k: string, field: Field, v: string) =>
    setGrid((g) => ({ ...g, [ref]: { ...g[ref], [k]: { ...(g[ref]?.[k] ?? {}), [field]: v } } }))
  const rows: { ref: string; outlet?: Outlet<DayCell>; spare?: number }[] = [
    ...data.outlets.map((o) => ({ ref: String(o.id), outlet: o })),
    ...Array.from({ length: data.spare_rows }, (_, i) => ({ ref: `new:${i}`, spare: i })),
  ]

  return (
    <>
      <div className="flex flex-wrap items-center justify-end gap-2 no-print">
        <input type="date" className="input w-auto" value={date} onChange={(e) => setDate(e.target.value)} />
        <ExcelButton filename={`Mandi Wholesale ${date}`} />
        <button className="btn-secondary" onClick={() => window.print()}>Print</button>
        <button className="btn-primary" disabled={!changeCount || saving} onClick={save}>
          {saving ? 'Saving...' : changeCount ? `Save ${changeCount} change${changeCount > 1 ? 's' : ''}` : 'Saved'}
        </button>
      </div>
      {message && <div className="rounded-lg bg-emerald-50 text-emerald-800 text-sm px-3 py-2">{message}</div>}
      {error && <div className="rounded-lg bg-red-50 text-red-700 text-sm px-3 py-2">{error}</div>}

      {SECTIONS.map((sec) => {
        const cols = data.columns.filter((c) => c.section === sec.key)
        const rate = (k: string) => num(data.wholesale_rates[k])
        const tot = { bizom: {} as Record<string, number>, actual: {} as Record<string, number>, amount: {} as Record<string, number>, given: {} as Record<string, number>, cut: {} as Record<string, number> }
        const add = (t: Record<string, number>, k: string, v: number) => { t[k] = (t[k] ?? 0) + v }
        for (const r of rows) {
          for (const c of cols) {
            const actual = num(grid[r.ref]?.[c.key]?.actual)
            const given = grid[r.ref]?.[c.key]?.rate
            add(tot.bizom, c.key, num(r.outlet?.cells[c.key]?.bizom))
            add(tot.actual, c.key, actual)
            add(tot.amount, c.key, actual * rate(c.key))
            if (given !== undefined && given !== '' && actual) {
              add(tot.given, c.key, actual * num(given))
              add(tot.cut, c.key, actual * (rate(c.key) - num(given)))
            }
          }
        }
        const sum = (t: Record<string, number>) => cols.reduce((s, c) => s + (t[c.key] ?? 0), 0)
        return (
          <div key={sec.key} className="card overflow-auto max-h-[calc(100vh-12rem)]">
            <h2 className="px-3 pt-3 font-medium">{sec.title}</h2>
            <table className="data-table text-sm">
              <thead className="sticky top-0 z-20 bg-white shadow-[0_1px_0_0_rgb(226,232,240)]">
                <tr>
                  <th colSpan={2} className="sticky left-0 z-30 bg-white" />
                  {groupsOf(cols).map((g, i) => <th key={i} colSpan={g.span} className="text-center border-l border-slate-200 bg-slate-50">{g.label}</th>)}
                  <th />
                </tr>
                <tr>
                  <th className="sticky left-0 z-30 bg-white">Wholesaler</th>
                  <th />
                  {cols.map((c) => <th key={c.key} className="text-right">{c.label}</th>)}
                  <th className="text-right">Total</th>
                </tr>
                <tr className="text-xs text-slate-500">
                  <th className="sticky left-0 z-30 bg-white font-normal" colSpan={2}>BIZOM wholesale rate (Rs per M)</th>
                  {cols.map((c) => <th key={c.key} className="text-right font-normal">{fmtRs(rate(c.key))}</th>)}
                  <th />
                </tr>
              </thead>
              <tbody>
                {rows.map((r, ri) => {
                  const cell = (k: string) => grid[r.ref]?.[k] ?? {}
                  const changed = (k: string, f: Field) => (cell(k)[f] ?? '') !== (original[r.ref]?.[k]?.[f] ?? '')
                  const actual = (k: string) => num(cell(k).actual)
                  const given = (k: string) => cell(k).rate
                  const cut = (k: string) => (given(k) !== undefined && given(k) !== '' && actual(k) ? actual(k) * (rate(k) - num(given(k))) : 0)
                  const rowTotal = (f: (k: string) => number) => cols.reduce((s, c) => s + f(c.key), 0)
                  const lines: { label: string; render: (k: string, ci: number) => React.ReactNode; total: number; money?: boolean; tone?: string }[] = [
                    { label: 'BIZOM sale M', render: (k) => fmtM(num(r.outlet?.cells[k]?.bizom)), total: rowTotal((k) => num(r.outlet?.cells[k]?.bizom)), tone: 'text-slate-500' },
                    {
                      label: 'Actual sale M', total: rowTotal(actual),
                      render: (k, ci) => (
                        <input type="number" step="0.01" min="0" inputMode="decimal" placeholder="0"
                          data-wcell={`${sec.key}|${ri * 2}|${ci}`} onKeyDown={moveFocus}
                          className={inputClass(changed(k, 'actual'))} value={cell(k).actual ?? ''}
                          onFocus={(e) => e.currentTarget.select()}
                          onChange={(e) => set(r.ref, k, 'actual', e.target.value)} />
                      ),
                    },
                    {
                      label: 'Rate given Rs/M', total: 0,
                      render: (k, ci) => (
                        <input type="number" step="1" min="0" inputMode="decimal"
                          data-wcell={`${sec.key}|${ri * 2 + 1}|${ci}`} onKeyDown={moveFocus}
                          placeholder={r.outlet?.cells[k]?.last_rate ? String(Number(r.outlet.cells[k].last_rate)) : '—'}
                          title={r.outlet?.cells[k]?.last_rate ? 'Last rate given to this wholesaler' : undefined}
                          className={`${inputClass(changed(k, 'rate'))} w-24`} value={cell(k).rate ?? ''}
                          onFocus={(e) => e.currentTarget.select()}
                          onChange={(e) => set(r.ref, k, 'rate', e.target.value)} />
                      ),
                    },
                    { label: 'Wholesale amount Rs', render: (k) => fmtRs(actual(k) * rate(k)), total: rowTotal((k) => actual(k) * rate(k)), money: true },
                    { label: 'Cut Rs', render: (k) => fmtRs(cut(k)), total: rowTotal(cut), money: true, tone: 'text-amber-800' },
                  ]
                  return (
                    <Fragment key={r.ref}>
                      {lines.map((line, li) => (
                        <tr key={line.label} className={`${li === 0 ? 'border-t-2 border-slate-200' : ''} ${line.tone ?? ''}`}>
                          <td className="sticky left-0 z-10 bg-white whitespace-nowrap py-0.5">
                            {li === 0 && r.outlet && <span className="font-medium text-slate-900">{r.outlet.name}</span>}
                            {li === 1 && r.outlet && (
                              <span className="text-xs text-slate-400">{r.outlet.bizom_id ? `BIZOM ${r.outlet.bizom_id}` : 'added here'}</span>
                            )}
                            {li === 0 && r.spare !== undefined && (
                              <input className="input py-1 w-48" placeholder="New wholesaler name"
                                value={spareNames[r.spare] ?? ''}
                                onChange={(e) => setSpareNames((n) => n.map((x, i) => (i === r.spare ? e.target.value : x)))} />
                            )}
                          </td>
                          <td className="text-xs text-slate-500 whitespace-nowrap">{line.label}</td>
                          {cols.map((c, ci) => <td key={c.key} className="text-right px-1 py-0.5">{line.render(c.key, ci)}</td>)}
                          <td className="text-right font-medium">{line.total ? (line.money ? fmtRs(line.total) : fmtM(line.total)) : ''}</td>
                        </tr>
                      ))}
                    </Fragment>
                  )
                })}
              </tbody>
              <tfoot>
                {([
                  ['Total BIZOM sale M', tot.bizom, false],
                  ['Total actual sale M', tot.actual, false],
                  ['Total wholesale amount Rs', tot.amount, true],
                  ['Total amount at rate given Rs', tot.given, true],
                  ['Total cut Rs', tot.cut, true],
                ] as [string, Record<string, number>, boolean][]).map(([label, t, money], i) => (
                  <tr key={label} className={`bg-slate-50 font-semibold ${i === 0 ? 'border-t-2 border-slate-300' : ''}`}>
                    <td className="sticky left-0 z-10 bg-slate-50 py-1.5 px-3 whitespace-nowrap" colSpan={2}>{label}</td>
                    {cols.map((c) => <td key={c.key} className="text-right px-3">{money ? fmtRs(t[c.key] ?? 0) : fmtM(t[c.key] ?? 0)}</td>)}
                    <td className="text-right px-3">{money ? fmtRs(sum(t)) : fmtM(sum(t))}</td>
                  </tr>
                ))}
              </tfoot>
            </table>
            {/* Hamza, 23 Dec 2026: at the end, each wholesaler's total brand-wise. */}
            <h3 className="px-3 pt-4 font-medium">{sec.title}: total by wholesaler, brand-wise (actual sale M)</h3>
            <table className="data-table text-sm">
              <thead>
                <tr>
                  <th>Wholesaler</th>
                  {cols.map((c) => <th key={c.key} className="text-right">{c.label}</th>)}
                  <th className="text-right">Total M</th>
                  <th className="text-right">Amount Rs</th>
                </tr>
              </thead>
              <tbody>
                {rows.filter((r) => r.outlet || cols.some((c) => num(grid[r.ref]?.[c.key]?.actual))).map((r) => {
                  const m = (k: string) => num(grid[r.ref]?.[k]?.actual)
                  const total = cols.reduce((t, c) => t + m(c.key), 0)
                  const amount = cols.reduce((t, c) => t + m(c.key) * rate(c.key), 0)
                  return (
                    <tr key={r.ref}>
                      <td className="whitespace-nowrap font-medium">{r.outlet?.name ?? (spareNames[r.spare ?? 0] || 'New wholesaler')}</td>
                      {cols.map((c) => <td key={c.key} className="text-right">{fmtM(m(c.key))}</td>)}
                      <td className="text-right font-semibold">{fmtM(total)}</td>
                      <td className="text-right">{fmtRs(amount)}</td>
                    </tr>
                  )
                })}
              </tbody>
              <tfoot>
                <tr className="bg-slate-50 font-semibold">
                  <td>Total</td>
                  {cols.map((c) => <td key={c.key} className="text-right">{fmtM(tot.actual[c.key] ?? 0)}</td>)}
                  <td className="text-right">{fmtM(sum(tot.actual))}</td>
                  <td className="text-right">{fmtRs(sum(tot.amount))}</td>
                </tr>
              </tfoot>
            </table>
          </div>
        )
      })}
      <p className="text-xs text-slate-500">
        The six MANDI outlets from BIZOM are always listed; type a name in a spare row to add a new wholesaler (it stays
        on the sheet from then on). The grey figure in &ldquo;Rate given&rdquo; is the last rate given to that wholesaler for
        that SKU. Arrow keys move between boxes. This sheet is your own record: it
        does not change the Daily Sales Entry, stock or accounts.
      </p>
    </>
  )
}

function MonthlySheet({ month, setMonth }: { month: string; setMonth: (m: string) => void }) {
  const [data, setData] = useState<MonthResponse | null>(null)
  useEffect(() => {
    api.get<MonthResponse>('actual-sales/wholesale/', { params: { month } }).then((r) => setData(r.data))
  }, [month])
  if (!data) return <div className="text-slate-500 text-sm">Loading...</div>
  return (
    <>
      <div className="flex flex-wrap items-center justify-end gap-2 no-print">
        <span className="text-sm text-slate-500">{data.days_entered} day{data.days_entered === 1 ? '' : 's'} entered</span>
        <MonthPicker months={data.months} value={month} onChange={setMonth} />
        <ExcelButton filename={`Mandi Wholesale ${monthLabel(month)}`} />
        <button className="btn-secondary" onClick={() => window.print()}>Print</button>
      </div>
      {SECTIONS.map((sec) => {
        const cols = data.columns.filter((c) => c.section === sec.key)
        const fields: { key: keyof MonthCell | 'avg_rate'; label: string; money?: boolean; tone?: string }[] = [
          { key: 'bizom', label: 'BIZOM sale M', tone: 'text-slate-500' },
          { key: 'actual', label: 'Actual sale M' },
          { key: 'wholesale_amount', label: 'Wholesale amount Rs', money: true },
          { key: 'given_amount', label: 'Amount at rate given Rs', money: true },
          { key: 'avg_rate', label: 'Average rate given Rs/M', money: true, tone: 'text-slate-500' },
          { key: 'cut', label: 'Cut Rs', money: true, tone: 'text-amber-800' },
        ]
        const val = (c: MonthCell | undefined, f: keyof MonthCell | 'avg_rate') =>
          f === 'avg_rate' ? (num(c?.priced_m) ? num(c?.given_amount) / num(c?.priced_m) : 0) : num(c?.[f])
        const colTotal = (k: string, f: keyof MonthCell | 'avg_rate') => {
          if (f === 'avg_rate') {
            const m = data.outlets.reduce((s, o) => s + num(o.cells[k]?.priced_m), 0)
            return m ? data.outlets.reduce((s, o) => s + num(o.cells[k]?.given_amount), 0) / m : 0
          }
          return data.outlets.reduce((s, o) => s + num(o.cells[k]?.[f]), 0)
        }
        const show = (v: number, money?: boolean) => (money ? fmtRs(v) : fmtM(v))
        return (
          <div key={sec.key} className="card overflow-auto max-h-[calc(100vh-12rem)]">
            <h2 className="px-3 pt-3 font-medium">{sec.title}</h2>
            <table className="data-table text-sm">
              <thead className="sticky top-0 z-20 bg-white shadow-[0_1px_0_0_rgb(226,232,240)]">
                <tr>
                  <th colSpan={2} className="sticky left-0 z-30 bg-white" />
                  {groupsOf(cols).map((g, i) => <th key={i} colSpan={g.span} className="text-center border-l border-slate-200 bg-slate-50">{g.label}</th>)}
                  <th />
                </tr>
                <tr>
                  <th className="sticky left-0 z-30 bg-white">Wholesaler</th>
                  <th />
                  {cols.map((c) => <th key={c.key} className="text-right">{c.label}</th>)}
                  <th className="text-right">Total</th>
                </tr>
              </thead>
              <tbody>
                {data.outlets.map((o) => fields.map((f, fi) => {
                  const total = f.key === 'avg_rate'
                    ? (() => { const m = cols.reduce((s, c) => s + num(o.cells[c.key]?.priced_m), 0); return m ? cols.reduce((s, c) => s + num(o.cells[c.key]?.given_amount), 0) / m : 0 })()
                    : cols.reduce((s, c) => s + val(o.cells[c.key], f.key), 0)
                  return (
                    <tr key={`${o.id}-${f.key}`} className={`${fi === 0 ? 'border-t-2 border-slate-200' : ''} ${f.tone ?? ''}`}>
                      <td className="sticky left-0 z-10 bg-white whitespace-nowrap py-0.5">
                        {fi === 0 && <span className="font-medium text-slate-900">{o.name}</span>}
                      </td>
                      <td className="text-xs text-slate-500 whitespace-nowrap">{f.label}</td>
                      {cols.map((c) => <td key={c.key} className="text-right">{show(val(o.cells[c.key], f.key), f.money)}</td>)}
                      <td className="text-right font-medium">{show(total, f.money)}</td>
                    </tr>
                  )
                }))}
              </tbody>
              <tfoot>
                {fields.map((f, i) => {
                  const total = f.key === 'avg_rate'
                    ? (() => {
                      const m = cols.reduce((s, c) => s + data.outlets.reduce((t, o) => t + num(o.cells[c.key]?.priced_m), 0), 0)
                      return m ? cols.reduce((s, c) => s + colTotal(c.key, 'given_amount'), 0) / m : 0
                    })()
                    : cols.reduce((s, c) => s + colTotal(c.key, f.key), 0)
                  return (
                    <tr key={f.key} className={`bg-slate-50 font-semibold ${i === 0 ? 'border-t-2 border-slate-300' : ''}`}>
                      <td className="sticky left-0 z-10 bg-slate-50 py-1.5 px-3 whitespace-nowrap" colSpan={2}>{f.key === 'avg_rate' ? f.label : `Total ${f.label}`}</td>
                      {cols.map((c) => <td key={c.key} className="text-right px-3">{show(colTotal(c.key, f.key), f.money)}</td>)}
                      <td className="text-right px-3">{show(total, f.money)}</td>
                    </tr>
                  )
                })}
              </tfoot>
            </table>
          </div>
        )
      })}
      <p className="text-xs text-slate-500">
        Month totals. Wholesale amount uses each day&rsquo;s BIZOM wholesale rate; the cut and the average rate given count
        only days where a rate was entered.
      </p>
    </>
  )
}
