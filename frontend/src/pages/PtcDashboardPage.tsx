import { useEffect, useState } from 'react'
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import api from '../api/client'
import ExcelButton from '../components/ExcelButton'
import MonthPicker, { monthLabel } from '../components/MonthPicker'
import StatCard from '../components/StatCard'
import { formatM, formatMoney, formatNumber, formatRsShort } from '../utils/format'

interface Row { key: string; m: string; value: string }
interface DrRow {
  code: string; name: string; fso: string; m: string; value: string; outlets: number
  target: string; achievement_pct: number | null
}
interface PtcDashboard {
  month: string; months: string[]
  bizom_m: string; bizom_value: string; invoices: number; outlets_billed: number; drs_selling: number
  ptc_received_m: string; ptc_received_value: string
  daily: { day: string; m: string; value: string }[]
  brands: Row[]; channels: Row[]; drs: DrRow[]
  top_outlets: { name: string; channel: string; m: string; value: string }[]
}

const CHANNEL_LABELS: Record<string, string> = {
  DD: 'DD (urban)', VDD: 'VDD (rural)', WS: 'Urban wholesale', VWS: 'Rural wholesale', MANDI: 'Mandi', SHOP: 'Shop sale',
}
const BAR = '#1d4ed8'

/**
 * Dashboard of the read-only "PTC View" login (owner, 21 Dec 2026): the month exactly as
 * BIZOM has it, from BIZOM invoices only, with PTC deliveries, channels, brands, DR
 * achievement against target and the top outlets.
 */
export default function PtcDashboardPage() {
  const [month, setMonth] = useState('')
  const [data, setData] = useState<PtcDashboard | null>(null)

  useEffect(() => {
    api.get<PtcDashboard>('reports/ptc-dashboard/', { params: month ? { month } : {} }).then((r) => {
      setData(r.data)
      setMonth(r.data.month)
    })
  }, [month])

  if (!data) return <div className="text-slate-500 text-sm">Loading...</div>
  const share = (v: string) => (Number(data.bizom_value) ? Math.round((Number(v) / Number(data.bizom_value)) * 1000) / 10 : 0)
  const daily = data.daily.map((d) => ({ day: Number(d.day.slice(8, 10)), M: Number(d.m) }))
  const hasData = Number(data.bizom_m) > 0

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold">Distribution dashboard{month && ` — ${monthLabel(month)}`}</h1>
          <p className="text-sm text-slate-500">Mumtaz &amp; Co, Sargodha · secondary sales from BIZOM invoices, in M (1,000 sticks).</p>
        </div>
        <div className="flex items-center gap-2 no-print">
          {data.months.length > 0 && <MonthPicker months={data.months} value={month} onChange={setMonth} />}
          <ExcelButton filename={`Distribution dashboard ${monthLabel(month)}`} />
          <button className="btn-secondary" onClick={() => window.print()}>Print</button>
        </div>
      </div>

      {!hasData && <div className="card p-6 text-sm text-slate-500">No BIZOM invoices uploaded for this month yet.</div>}

      <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
        <StatCard label="Secondary sales" value={formatM(data.bizom_m)} hint={formatRsShort(data.bizom_value)} />
        <StatCard label="Primary from PTC" value={formatM(data.ptc_received_m)} hint={formatRsShort(data.ptc_received_value)} />
        <StatCard label="Invoices" value={formatNumber(data.invoices)} />
        <StatCard label="Outlets billed" value={formatNumber(data.outlets_billed)} />
        <StatCard label="DRs selling" value={formatNumber(data.drs_selling)} />
      </div>

      {hasData && (
        <>
          <div className="card p-4">
            <div className="text-sm font-medium text-slate-600 mb-3">Secondary sales by day (M)</div>
            <ResponsiveContainer width="100%" height={240}>
              <BarChart data={daily}>
                <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" vertical={false} />
                <XAxis dataKey="day" tick={{ fontSize: 12 }} />
                <YAxis tick={{ fontSize: 12 }} width={60} />
                <Tooltip formatter={(v: number) => formatM(v)} labelFormatter={(d) => `Day ${d}`} />
                <Bar dataKey="M" fill={BAR} radius={[3, 3, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div className="card overflow-auto">
              <h2 className="px-4 pt-3 font-medium">By channel</h2>
              <table className="data-table text-sm">
                <thead><tr><th>Channel</th><th className="text-right">M</th><th className="text-right">Value (Rs)</th><th className="text-right">Share</th></tr></thead>
                <tbody>
                  {data.channels.map((c) => (
                    <tr key={c.key}><td>{CHANNEL_LABELS[c.key] ?? c.key}</td><td className="text-right">{formatM(c.m)}</td>
                      <td className="text-right">{formatMoney(c.value)}</td><td className="text-right">{share(c.value)}%</td></tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="card overflow-auto">
              <h2 className="px-4 pt-3 font-medium">By brand</h2>
              <table className="data-table text-sm">
                <thead><tr><th>Brand</th><th className="text-right">M</th><th className="text-right">Value (Rs)</th><th className="text-right">Share</th></tr></thead>
                <tbody>
                  {data.brands.map((b) => (
                    <tr key={b.key}><td>{b.key}</td><td className="text-right">{formatM(b.m)}</td>
                      <td className="text-right">{formatMoney(b.value)}</td><td className="text-right">{share(b.value)}%</td></tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          <div className="card overflow-auto">
            <h2 className="px-4 pt-3 font-medium">DR performance against target</h2>
            <table className="data-table text-sm">
              <thead>
                <tr><th>Device</th><th>DR</th><th>FSO</th><th className="text-right">Outlets billed</th><th className="text-right">Sales M</th>
                  <th className="text-right">Value (Rs)</th><th className="text-right">Target M</th><th className="text-right">Achievement</th></tr>
              </thead>
              <tbody>
                {data.drs.map((d) => (
                  <tr key={d.code || d.name}>
                    <td className="font-mono text-xs">{d.code.replace('SGD_SGD_', '')}</td>
                    <td className="whitespace-nowrap">{d.name}</td>
                    <td>{d.fso}</td>
                    <td className="text-right">{formatNumber(d.outlets)}</td>
                    <td className="text-right">{formatM(d.m)}</td>
                    <td className="text-right">{formatMoney(d.value)}</td>
                    <td className="text-right">{Number(d.target) ? formatM(d.target) : ''}</td>
                    <td className={`text-right font-medium ${d.achievement_pct === null ? '' : d.achievement_pct >= 100 ? 'text-emerald-700' : 'text-amber-700'}`}>
                      {d.achievement_pct === null ? '' : `${d.achievement_pct}%`}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="card overflow-auto">
            <h2 className="px-4 pt-3 font-medium">Top 10 outlets</h2>
            <table className="data-table text-sm">
              <thead><tr><th>Outlet</th><th>Channel</th><th className="text-right">M</th><th className="text-right">Value (Rs)</th></tr></thead>
              <tbody>
                {data.top_outlets.map((o) => (
                  <tr key={o.name}><td>{o.name}</td><td>{CHANNEL_LABELS[o.channel] ?? o.channel}</td>
                    <td className="text-right">{formatM(o.m)}</td><td className="text-right">{formatMoney(o.value)}</td></tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  )
}
