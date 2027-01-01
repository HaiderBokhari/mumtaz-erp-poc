import { useEffect, useState } from 'react'
import {
  Bar, BarChart, CartesianGrid, Legend, Line, LineChart, ResponsiveContainer,
  Tooltip, XAxis, YAxis,
} from 'recharts'
import { Link } from 'react-router-dom'
import api from '../api/client'
import MonthPicker, { monthLabel } from '../components/MonthPicker'
import StatCard from '../components/StatCard'
import OwnerTabView, { OWNER_TABS, type OwnerTab } from '../components/OwnerTabs'
import { useAuth } from '../context/AuthContext'
import type { DashboardData } from '../types'
import { formatM, formatMoney, formatNumber, formatRsShort } from '../utils/format'

const ACTUAL_COLOR = '#1d4ed8'
const COMPANY_COLOR = '#94a3b8'

export default function DashboardPage() {
  const [data, setData] = useState<DashboardData | null>(null)
  const [month, setMonth] = useState('')
  // Mueed (29 Dec 2026): a daily view beside the month, and quantity (M) first instead of rupees.
  const [view, setView] = useState<'month' | 'day'>('month')
  const [day, setDay] = useState('')
  const [showLow, setShowLow] = useState(false)
  // Owner tabs (Mueed, 29 Dec 2026): Sales, DRs, Outlets, Money, Stock beside the overview.
  const { me } = useAuth()
  const [tab, setTab] = useState<'overview' | OwnerTab>('overview')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  useEffect(() => {
    setLoading(true)
    api
      .get<DashboardData>('reports/dashboard/', { params: view === 'day' && day ? { date: day } : month ? { month } : {} })
      .then((res) => {
        setData(res.data)
        setMonth(res.data.month)
        setError('')
      })
      .catch(() => setError('Could not load dashboard data.'))
      .finally(() => setLoading(false))
  }, [month, view, day])

  function showDay() {
    setDay((d) => d || data?.latest_day || new Date().toLocaleDateString('en-CA'))
    setView('day')
  }

  if (loading && !data) return <div className="text-slate-500">Loading dashboard...</div>
  if (error) return <div className="text-red-600">{error}</div>
  if (!data) return null

  const daily = data.daily.map((row) => ({
    day: row.day.slice(8),
    Actual: Number(row.actual_m),
    'Company (BIZOM)': Number(row.company_m),
  }))
  const brands = data.brands.map((row) => ({
    brand: row.brand,
    Actual: Math.round(row.actual_m),
    'Company (BIZOM)': Math.round(row.company_m),
  }))
  const s = data.settlements
  const gapPct = Number(data.company_sales_m) ? (Number(data.gap_m) / Number(data.company_sales_m)) * 100 : 0
  const split = (fmc: number, nc: number) => `Cigarettes ${formatM(fmc)} · Velo ${formatM(nc)}`
  const isDay = view === 'day' && !!data.date
  const period = isDay
    ? new Date(data.date + 'T00:00').toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })
    : monthLabel(data.month)
  const periodWord = isDay ? 'this day' : 'this month'

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold">Owner Dashboard &mdash; {period}</h1>
          <p className="text-sm text-slate-500">
            Actual sales (what DRs physically sold, from the Sale File) beside the company version in BIZOM, in M.
          </p>
        </div>
        <div className="flex items-center gap-2 no-print">
          <div className="inline-flex rounded-lg border border-slate-200 overflow-hidden text-sm">
            <button type="button" className={`px-3 py-1.5 ${view === 'month' ? 'bg-brand-600 text-white' : 'bg-white'}`} onClick={() => setView('month')}>Month</button>
            <button type="button" className={`px-3 py-1.5 ${view === 'day' ? 'bg-brand-600 text-white' : 'bg-white'}`} onClick={showDay}>Day</button>
          </div>
          {view === 'day'
            ? <input type="date" className="input w-auto" value={day} onChange={(e) => e.target.value && setDay(e.target.value)} />
            : data.months.length > 0 && <MonthPicker months={data.months} value={data.month} onChange={setMonth} />}
        </div>
      </div>

      {me?.is_superuser && (
        <div className="flex gap-1 border-b border-slate-200 no-print overflow-x-auto">
          {[{ key: 'overview' as const, label: 'Overview' }, ...OWNER_TABS].map((t) => (
            <button key={t.key} type="button" onClick={() => setTab(t.key)}
              className={`px-4 py-2 text-sm -mb-px border-b-2 ${tab === t.key ? 'border-brand-600 text-brand-700 font-medium' : 'border-transparent text-slate-500 hover:text-slate-800'}`}>
              {t.label}
            </button>
          ))}
        </div>
      )}

      {tab !== 'overview' ? <OwnerTabView tab={tab} params={isDay ? { date: data.date } : { month: data.month }} /> : <>
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <StatCard label="Actual sales" value={formatM(data.actual_sales_m)}
          hint={`${split(data.actual_fmc_m, data.actual_nc_m)} · ${formatRsShort(data.actual_sales_value)}`} />
        <StatCard label="Company sales (BIZOM)" value={formatM(data.company_sales_m)}
          hint={`${split(data.company_fmc_m, data.company_nc_m)} · ${formatRsShort(data.company_sales_value)}`} />
        <StatCard
          label="Madam gap (BIZOM − actual)"
          value={formatM(data.gap_m)}
          hint={`${gapPct.toFixed(1)}% of BIZOM · ${formatRsShort(data.gap_value)}`}
          tone="warning"
        />
        <StatCard
          label="Net profit (actual book)"
          value={formatRsShort(data.net_profit)}
          hint={`Gross margin ${data.gross_margin_pct}% · gross ${formatRsShort(data.gross_profit)}`}
          tone="good"
        />
        <StatCard label="Stock on hand now" value={formatM(Number(data.stock_fmc_m) + Number(data.stock_nc_m))}
          hint={`${split(data.stock_fmc_m, data.stock_nc_m)} · ${formatRsShort(data.stock_value - data.adjusted_stock_value)}`} />
        <StatCard
          label="Held in adjusted godown"
          value={formatM(data.stock_by_warehouse.find((w) => w.code === 'SGD-ADJ')?.m ?? 0)}
          hint={`Madam Banam stock, kept apart · ${formatRsShort(data.adjusted_stock_value)}`}
          tone="warning"
        />
        <StatCard
          label="DR collections"
          value={formatRsShort((s.cash ?? 0) + (s.bank ?? 0))}
          hint={`Cash ${formatRsShort(s.cash)} · Bank ${formatRsShort(s.bank)}`}
          tone="good"
        />
        <StatCard
          label="Low stock alerts"
          value={formatNumber(data.low_stock_alerts)}
          tone={data.low_stock_alerts > 0 ? 'warning' : 'good'}
          hint={data.low_stock_alerts > 0 ? 'Below 5 days of sale · click to see which' : 'Below 5 days of actual sales'}
          onClick={data.low_stock_alerts > 0 ? () => setShowLow((v) => !v) : undefined}
          active={showLow}
        />
      </div>

      {showLow && data.low_stock.length > 0 && (
        <div className="card p-4">
          <div className="flex items-center justify-between mb-2">
            <div className="text-sm font-medium text-slate-600">Low stock: below about 3 days of actual sale</div>
            <button type="button" className="text-sm text-slate-500 hover:underline no-print" onClick={() => setShowLow(false)}>Close</button>
          </div>
          <table className="data-table">
            <thead><tr><th>Product</th><th>Godown</th><th className="text-right">On hand (M)</th><th className="text-right">Minimum (M)</th>
              <th className="text-right">Short by (M)</th><th className="text-right">Days left</th></tr></thead>
            <tbody>
              {data.low_stock.map((r) => (
                <tr key={r.code + r.warehouse}>
                  <td>{r.sku}</td><td>{r.warehouse}</td>
                  <td className="text-right">{formatNumber(Number(r.on_hand))}</td>
                  <td className="text-right">{formatNumber(Number(r.minimum))}</td>
                  <td className="text-right text-amber-600 font-medium">{formatNumber(Number(r.short))}</td>
                  <td className="text-right">{r.days_left ?? '-'}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="mt-2 text-xs text-slate-500">Days left = on hand ÷ a normal day's sale of that product. Stock is as of now.</p>
        </div>
      )}

      {!isDay && <div className="card p-4">
        <div className="flex items-center justify-between mb-3">
          <div className="text-sm font-medium text-slate-600">Daily sales (M): actual vs company</div>
          <Link to="/company-vs-actual" className="text-sm text-brand-600 hover:underline no-print">Full comparison &rarr;</Link>
        </div>
        <ResponsiveContainer width="100%" height={280}>
          <LineChart data={daily}>
            <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
            <XAxis dataKey="day" tick={{ fontSize: 12 }} />
            <YAxis tick={{ fontSize: 12 }} width={70} tickFormatter={(v) => formatNumber(v)} />
            <Tooltip formatter={(v: number) => formatM(v)} labelFormatter={(d) => `Day ${d}`} />
            <Legend />
            <Line type="monotone" dataKey="Company (BIZOM)" stroke={COMPANY_COLOR} strokeWidth={2} dot={false} />
            <Line type="monotone" dataKey="Actual" stroke={ACTUAL_COLOR} strokeWidth={2} dot={false} />
          </LineChart>
        </ResponsiveContainer>
      </div>}

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        <div className="card p-4 lg:col-span-2">
          <div className="text-sm font-medium text-slate-600 mb-3">Volume by brand (M): actual vs company</div>
          <ResponsiveContainer width="100%" height={320}>
            <BarChart data={brands} layout="vertical" margin={{ left: 40 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
              <XAxis type="number" tick={{ fontSize: 11 }} tickFormatter={(v) => formatNumber(v)} />
              <YAxis type="category" dataKey="brand" tick={{ fontSize: 11 }} width={130} />
              <Tooltip formatter={(v: number) => formatM(v)} />
              <Legend />
              <Bar dataKey="Company (BIZOM)" fill={COMPANY_COLOR} radius={[0, 3, 3, 0]} />
              <Bar dataKey="Actual" fill={ACTUAL_COLOR} radius={[0, 3, 3, 0]} />
            </BarChart>
          </ResponsiveContainer>
        </div>

        <div className="space-y-4">
          <div className="card p-4">
            <div className="text-sm font-medium text-slate-600 mb-2">DR settlements {periodWord}</div>
            <dl className="text-sm space-y-1.5">
              <Row label="Slips settled" value={formatNumber(s.count)} />
              <Row label="Cash received" value={`Rs ${formatMoney(s.cash)}`} />
              <Row label="Bank transfers" value={`Rs ${formatMoney(s.bank)}`} />
              <Row label="Market credit" value={`Rs ${formatMoney(s.market_credit)}`} />
              <Row label="FBR" value={`Rs ${formatMoney(s.fbr)}`} />
              <Row label="Madam Banam" value={`Rs ${formatMoney(s.banam)}`} />
              <Row label="Madam Wasooli" value={`Rs ${formatMoney(s.wasooli)}`} />
              <Row label="DR shortages" value={`Rs ${formatMoney(s.short)}`} warn />
            </dl>
            <Link to="/settlements" className="mt-3 inline-block text-sm text-brand-600 hover:underline no-print">Open cash settlements &rarr;</Link>
          </div>
          <div className="card p-4">
            <div className="text-sm font-medium text-slate-600 mb-2">Stock by godown</div>
            <dl className="text-sm space-y-1.5">
              {data.stock_by_warehouse.map((w) => (
                <Row key={w.code} label={w.warehouse} value={`${formatM(w.m)} · ${formatRsShort(w.value)}`} />
              ))}
            </dl>
          </div>
        </div>
      </div>
      </>}
    </div>
  )
}

function Row({ label, value, warn }: { label: string; value: string; warn?: boolean }) {
  return (
    <div className="flex justify-between gap-3">
      <dt className="text-slate-500">{label}</dt>
      <dd className={`font-medium text-right ${warn ? 'text-amber-600' : ''}`}>{value}</dd>
    </div>
  )
}
