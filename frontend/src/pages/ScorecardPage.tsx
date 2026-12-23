import { useEffect, useState } from 'react'
import api from '../api/client'
import { useAuth } from '../context/AuthContext'
import MonthPicker, { monthLabel } from '../components/MonthPicker'
import ExcelButton from '../components/ExcelButton'

type Num = number | string
interface Row {
  key: string; label: string; section: string; group: string
  current: Num; last_month: Num; last_month_pct: number | null
  last_quarter: Num; last_quarter_pct: number | null
  last_year: Num; last_year_pct: number | null
  last_month_full: Num; to_match_last_month: Num
}
interface Period { label: string; has_data: boolean; months_with_data?: number }
interface Target {
  drs: number; target: Num; sales: Num; achievement_pct: number | null
  gap: Num; per_day_needed: number | null; projected: number | null
}
interface ScorecardResponse {
  month: string; months: string[]; by: 'sku' | 'channel'; book: 'company' | 'actual'
  through: string; days: number; days_left: number
  periods: { last_month: Period; last_quarter: Period; last_year: Period }
  rows: Row[]; sections: Record<string, Row>; total: Row; target: Target | null
}

const n = (v: Num | null | undefined) => Number(v || 0)
const fmt = (v: Num | null | undefined) => {
  const x = n(v)
  return Math.abs(x) < 0.0005 ? '–' : x.toLocaleString('en-PK', { maximumFractionDigits: 1 })
}

function Pct({ v }: { v: number | null }) {
  if (v === null || v === undefined) return <span className="text-slate-300">–</span>
  const cls = v > 0 ? 'text-emerald-700' : v < 0 ? 'text-red-600' : 'text-slate-500'
  return <span className={cls}>{v > 0 ? '+' : ''}{v.toFixed(1)}%</span>
}

function Toggle<T extends string>({ value, options, onChange }: { value: T; options: [T, string][]; onChange: (v: T) => void }) {
  return (
    <div className="flex rounded-lg border border-slate-300 overflow-hidden text-sm">
      {options.map(([v, label]) => (
        <button key={v} onClick={() => onChange(v)}
          className={`px-3 py-1.5 ${value === v ? 'bg-brand-600 text-white' : 'bg-white text-slate-600 hover:bg-slate-50'}`}>
          {label}
        </button>
      ))}
    </div>
  )
}

/** Sales scorecard: this month to date against last month, last quarter and last year (Awais, 11 Dec 2026). */
export default function ScorecardPage() {
  const [month, setMonth] = useState('')
  const [date, setDate] = useState('')
  const [by, setBy] = useState<'sku' | 'channel'>('sku')
  const { isPtc } = useAuth()
  const [book, setBook] = useState<'company' | 'actual'>('company')
  const [data, setData] = useState<ScorecardResponse | null>(null)
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    setLoading(true)
    const params: Record<string, string> = { by, book }
    if (date) params.month = date.slice(0, 7)
    else if (month) params.month = month
    if (date) params.date = date
    api.get<ScorecardResponse>('reports/scorecard/', { params })
      .then((res) => { setData(res.data); setMonth(res.data.month) })
      .finally(() => setLoading(false))
  }, [month, date, by, book])

  const p = data?.periods
  const head = (label: string, period?: Period) => (
    <span>
      {label}
      {period && <span className="block text-[11px] font-normal text-slate-400">{period.label}{!period.has_data && ' · no data yet'}</span>}
    </span>
  )
  const line = (r: Row, strong = false) => (
    <tr key={r.key} className={strong ? 'bg-slate-50 font-semibold' : ''}>
      <td className={`sticky left-0 z-10 whitespace-nowrap ${strong ? 'bg-slate-50' : 'bg-white'}`}>{r.label}</td>
      <td className="text-right font-medium">{fmt(r.current)}</td>
      <td className="text-right">{fmt(r.last_month)}</td>
      <td className="text-right"><Pct v={r.last_month_pct} /></td>
      <td className="text-right">{fmt(r.last_quarter)}</td>
      <td className="text-right"><Pct v={r.last_quarter_pct} /></td>
      <td className="text-right">{fmt(r.last_year)}</td>
      <td className="text-right"><Pct v={r.last_year_pct} /></td>
      <td className="text-right text-slate-500">{fmt(r.last_month_full)}</td>
      <td className="text-right text-amber-700">{fmt(r.to_match_last_month)}</td>
    </tr>
  )

  const body: JSX.Element[] = []
  if (data) {
    if (data.by === 'sku') {
      for (const [sec, title] of [['FMC', 'Cigarettes (FMC)'], ['NC', 'Velo (NC)']] as const) {
        const rows = data.rows.filter((r) => r.section === sec)
        if (!rows.length) continue
        body.push(
          <tr key={`h-${sec}`} className="bg-slate-50">
            <td className="sticky left-0 z-10 bg-slate-50 text-xs font-semibold uppercase text-slate-500">{title}</td>
            <td colSpan={9} />
          </tr>,
        )
        rows.forEach((r) => body.push(line(r)))
        if (data.sections[sec]) body.push(line({ ...data.sections[sec], label: `${title} total` }, true))
      }
    } else {
      data.rows.forEach((r) => body.push(line(r)))
    }
  }

  const t = data?.target
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold">Scorecard{month && ` — ${monthLabel(month)}`}</h1>
          <p className="text-sm text-slate-500 max-w-3xl">
            This month to date{data ? ` (1–${data.days}, through ${data.through})` : ''} against the same days of last
            month, the last quarter (monthly average) and the same month last year, in M. Use it to see which brands and
            channels are behind while there is still time in the month.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 no-print">
          <Toggle value={by} onChange={setBy} options={[['sku', 'SKU-wise'], ['channel', 'Channel-wise']]} />
          {!isPtc && <Toggle value={book} onChange={setBook} options={[['company', 'BIZOM'], ['actual', 'Actual']]} />}
          {data && data.months.length > 0 && <MonthPicker months={data.months} value={month} onChange={(m) => { setDate(''); setMonth(m) }} />}
          <label className="flex items-center gap-1 text-sm text-slate-500">
            up to
            <input type="date" className="input w-auto py-1" value={date} onChange={(e) => setDate(e.target.value)} />
          </label>
          {date && <button className="text-xs text-brand-600" onClick={() => setDate('')}>latest</button>}
          <ExcelButton filename="Scorecard" className="btn-secondary" />
          <button className="btn-secondary" onClick={() => window.print()}>Print</button>
        </div>
      </div>

      {t && (
        <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
          <div className="card p-3"><div className="text-xs text-slate-500">DR targets ({t.drs} DRs)</div><div className="text-lg font-semibold">{fmt(t.target)} M</div></div>
          <div className="card p-3"><div className="text-xs text-slate-500">Sold by those DRs</div><div className="text-lg font-semibold">{fmt(t.sales)} M</div>
            <div className="text-xs text-slate-500">{t.achievement_pct ?? 0}% achieved</div></div>
          <div className="card p-3"><div className="text-xs text-slate-500">Gap to target</div><div className={`text-lg font-semibold ${n(t.gap) > 0 ? 'text-red-600' : 'text-emerald-700'}`}>{n(t.gap) > 0 ? `${fmt(t.gap)} M` : 'Achieved'}</div></div>
          <div className="card p-3"><div className="text-xs text-slate-500">Needed per day ({data?.days_left} days left)</div><div className="text-lg font-semibold">{t.per_day_needed ? `${fmt(t.per_day_needed)} M` : '–'}</div></div>
          <div className="card p-3"><div className="text-xs text-slate-500">Month end at this pace</div><div className="text-lg font-semibold">{fmt(t.projected)} M</div></div>
        </div>
      )}

      {loading && !data && <div className="text-slate-500 text-sm">Loading...</div>}
      {data && (
        <div className={`card overflow-auto max-h-[calc(100vh-17rem)] ${loading ? 'opacity-60' : ''}`}>
          <table className="data-table text-sm">
            <thead className="sticky top-0 z-20 bg-white shadow-[0_1px_0_0_rgb(226,232,240)]">
              <tr>
                <th className="sticky left-0 z-30 bg-white">{data.by === 'sku' ? 'Brand / SKU' : 'Channel'}</th>
                <th className="text-right">{head('This month', { label: `1–${data.days}`, has_data: true })}</th>
                <th className="text-right">{head('Last month', p?.last_month)}</th>
                <th className="text-right">±</th>
                <th className="text-right">{head('Last quarter avg', p?.last_quarter)}</th>
                <th className="text-right">±</th>
                <th className="text-right">{head('Last year', p?.last_year)}</th>
                <th className="text-right">±</th>
                <th className="text-right">{head('Last month full')}</th>
                <th className="text-right">{head('Still to match last month')}</th>
              </tr>
            </thead>
            <tbody>{body}</tbody>
            <tfoot>{line({ ...data.total, label: 'Total' }, true)}</tfoot>
          </table>
        </div>
      )}
      <p className="text-xs text-slate-500">
        Every column compares the same days of the month (1–{data?.days ?? 'N'}). Last quarter is the previous calendar quarter
        (Q1 Jan–Mar … Q4 Oct–Dec), averaged over its months that have sales.{isPtc ? ' Figures are BIZOM invoices.' : ' BIZOM is the company book (invoices); Actual is the daily sale sheet.'}
        {' '}The DR targets are one total per DR, so they are compared with the sales of the DRs that have a target.
      </p>
    </div>
  )
}
