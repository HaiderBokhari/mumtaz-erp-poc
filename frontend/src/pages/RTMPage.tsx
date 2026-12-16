import { useEffect, useState } from 'react'
import api from '../api/client'
import MonthPicker, { monthLabel } from '../components/MonthPicker'
import ExcelButton from '../components/ExcelButton'
import type { Sheet } from '../utils/excel'

interface Column { key: string; label: string; section: string; group: string }
interface Cell { unique: number; active: number }
interface Row { dr_id: number; code: string; name: string; cells: Record<string, Cell>; outlets: number; active_outlets: number }
interface RTMResponse {
  month: string
  months: string[]
  through: string
  active_min: number
  scope: 'mtd' | 'day'
  columns: Column[]
  rows: Row[]
  column_totals: Record<string, Cell>
  outlets: number
}

type View = 'both' | 'unique' | 'active'
type Section = 'FMC' | 'NC'

/** RTM: Unique and Active Handlers, DR-wise and SKU-wise (team request 11 Dec 2026). */
export default function RTMPage() {
  const [month, setMonth] = useState('')
  const [date, setDate] = useState('')
  const [view, setView] = useState<View>('both')
  const [section, setSection] = useState<Section>('FMC')
  const [scope, setScope] = useState<'mtd' | 'day'>('mtd')
  const [data, setData] = useState<RTMResponse | null>(null)
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    setLoading(true)
    const params: Record<string, string> = {}
    if (date) params.month = date.slice(0, 7)
    else if (month) params.month = month
    if (date) params.date = date
    if (date && scope === 'day') params.scope = 'day'
    api.get<RTMResponse>('reports/rtm/', { params })
      .then((res) => { setData(res.data); setMonth(res.data.month) })
      .finally(() => setLoading(false))
  }, [month, date, scope])

  const cols = (data?.columns ?? []).filter((c) => c.section === section)
  const groups: { label: string; span: number }[] = []
  for (const c of cols) {
    const last = groups[groups.length - 1]
    if (last && last.label === c.group) last.span += 1
    else groups.push({ label: c.group, span: 1 })
  }
  const show = (c?: Cell) => {
    if (!c || (!c.unique && !c.active)) return <span className="text-slate-300">–</span>
    if (view === 'unique') return <span>{c.unique}</span>
    if (view === 'active') return <span>{c.active}</span>
    return <span><span className="font-medium">{c.unique}</span><span className="text-slate-400"> / </span><span className="text-emerald-700">{c.active}</span></span>
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold">RTM: Unique &amp; Active Handlers{month && ` — ${monthLabel(month)}`}</h1>
          <p className="text-sm text-slate-500 max-w-3xl">
            An outlet that buys a SKU from a DR once is a <b>Unique Handler</b> of that SKU; one that buys it on
            {' '}{data?.active_min ?? 4} or more days is an <b>Active Handler</b> (several invoices on one day count once).
            {data?.scope === 'day' ? ` Outlets billed on ${data.through} only, active status month to date.` : ` Month to date${data ? `, through ${data.through}` : ''}.`}
            {' '}From BIZOM invoices.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 no-print">
          <div className="flex rounded-lg border border-slate-300 overflow-hidden text-sm">
            {(['both', 'unique', 'active'] as View[]).map((v) => (
              <button key={v} onClick={() => setView(v)}
                className={`px-3 py-1.5 ${view === v ? 'bg-brand-600 text-white' : 'bg-white text-slate-600 hover:bg-slate-50'}`}>
                {v === 'both' ? 'Unique / Active' : v === 'unique' ? 'Unique' : 'Active'}
              </button>
            ))}
          </div>
          <div className="flex rounded-lg border border-slate-300 overflow-hidden text-sm">
            {(['FMC', 'NC'] as Section[]).map((s) => (
              <button key={s} onClick={() => setSection(s)}
                className={`px-3 py-1.5 ${section === s ? 'bg-brand-600 text-white' : 'bg-white text-slate-600 hover:bg-slate-50'}`}>
                {s === 'FMC' ? 'Cigarettes (FMC)' : 'Velo (NC)'}
              </button>
            ))}
          </div>
          {data && data.months.length > 0 && <MonthPicker months={data.months} value={month} onChange={(m) => { setDate(''); setMonth(m) }} />}
          <label className="flex items-center gap-1 text-sm text-slate-500">
            up to
            <input type="date" className="input w-auto py-1" value={date} onChange={(e) => setDate(e.target.value)} />
          </label>
          {date && (
            <div className="flex rounded-lg border border-slate-300 overflow-hidden text-sm">
              {(['mtd', 'day'] as const).map((v) => (
                <button key={v} onClick={() => setScope(v)}
                  className={`px-3 py-1.5 ${scope === v ? 'bg-brand-600 text-white' : 'bg-white text-slate-600 hover:bg-slate-50'}`}>
                  {v === 'mtd' ? 'MTD' : 'This day only'}
                </button>
              ))}
            </div>
          )}
          {date && <button className="text-xs text-brand-600" onClick={() => { setDate(''); setScope('mtd') }}>whole month</button>}
          {data && <ExcelButton filename={`RTM ${monthLabel(data.month)}${data.scope === 'day' ? ` ${data.through}` : ''}`} sheets={() => rtmSheets(data)} />}
          <button className="btn-secondary" onClick={() => window.print()}>Print</button>
        </div>
      </div>

      {loading && !data && <div className="text-slate-500 text-sm">Loading...</div>}
      {data && (
        <div className={`card overflow-auto max-h-[calc(100vh-13rem)] ${loading ? 'opacity-60' : ''}`}>
          <table className="data-table text-sm">
            <thead className="sticky top-0 z-20 bg-white shadow-[0_1px_0_0_rgb(226,232,240)]">
              <tr>
                <th className="sticky left-0 z-30 bg-white" colSpan={1} />
                <th className="bg-white" colSpan={2} />
                {groups.map((g, i) => <th key={i} colSpan={g.span} className="text-center border-l border-slate-200 bg-slate-50">{g.label}</th>)}
              </tr>
              <tr>
                <th className="sticky left-0 z-30 bg-white">DR</th>
                <th className="text-right">Outlets</th>
                <th className="text-right">Active outlets</th>
                {cols.map((c) => <th key={c.key} className="text-right">{c.label}</th>)}
              </tr>
            </thead>
            <tbody>
              {data.rows.map((r) => (
                <tr key={r.dr_id}>
                  <td className="sticky left-0 z-10 bg-white whitespace-nowrap">
                    <div className="font-medium">{r.name}</div>
                    <div className="text-xs text-slate-400">{r.code.replace('SGD_SGD_', '')}</div>
                  </td>
                  <td className="text-right">{r.outlets}</td>
                  <td className="text-right text-emerald-700">{r.active_outlets}</td>
                  {cols.map((c) => <td key={c.key} className="text-right whitespace-nowrap">{show(r.cells[c.key])}</td>)}
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr className="bg-slate-50 font-semibold">
                <td className="sticky left-0 z-10 bg-slate-50 py-2 px-3">Total</td>
                <td className="text-right px-3">{data.outlets}</td>
                <td />
                {cols.map((c) => <td key={c.key} className="text-right px-3 whitespace-nowrap">{show(data.column_totals[c.key])}</td>)}
              </tr>
            </tfoot>
          </table>
        </div>
      )}
      <p className="text-xs text-slate-500">
        Each cell shows Unique / <span className="text-emerald-700">Active</span> handlers of that brand for the DR. A purchase is a day
        with a BIZOM invoice for that outlet, DR and SKU. Pick a date to see the position up to that day. Totals add up each
        DR&rsquo;s handlers, so an outlet served by two DRs counts for both.
      </p>
    </div>
  )
}

/** Unique and Active handlers on separate sheets, cigarettes and Velo side by side, as numbers. */
function rtmSheets(data: RTMResponse): Sheet[] {
  const cols = data.columns
  const note = data.scope === 'day' ? `Outlets billed on ${data.through}` : `Month to date, through ${data.through}`
  return (['unique', 'active'] as const).map((kind) => {
    const title = `RTM ${kind === 'unique' ? 'Unique' : 'Active'} Handlers — ${monthLabel(data.month)} (${note})`
    const groupRow: (string | null)[] = ['', '', '', '']
    const merges: Sheet['merges'] = []
    cols.forEach((c, i) => {
      const prev = cols[i - 1]
      const groupOf = (x: Column) => x.group || (x.section === 'NC' ? 'Velo' : 'Cigarettes')
      const label = groupOf(c)
      const prevLabel = prev ? groupOf(prev) : ''
      if (label !== prevLabel) { groupRow.push(label); merges.push({ r: 2, c: 4 + i, rows: 1, cols: 1 }) }
      else { groupRow.push(null); merges[merges.length - 1].cols += 1 }
    })
    const rows: Sheet['rows'] = [
      [title], [],
      groupRow,
      ['DR', 'Code', 'Outlets', 'Active outlets', ...cols.map((c) => c.label)],
      ...data.rows.map((r) => [r.name, r.code.replace('SGD_SGD_', ''), r.outlets, r.active_outlets,
        ...cols.map((c) => r.cells[c.key]?.[kind] ?? 0)]),
      ['Total', '', data.outlets, null, ...cols.map((c) => data.column_totals[c.key]?.[kind] ?? 0)],
    ]
    return {
      name: kind === 'unique' ? 'Unique handlers' : 'Active handlers',
      rows, merges,
      boldRows: [0, 2, 3, rows.length - 1],
      freeze: { rows: 4, cols: 1 },
    }
  })
}
