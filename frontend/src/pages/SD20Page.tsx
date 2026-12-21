import { Fragment, useEffect, useState } from 'react'
import api from '../api/client'
import { useAuth } from '../context/AuthContext'
import MonthPicker, { monthLabel } from '../components/MonthPicker'
import ExcelButton from '../components/ExcelButton'

type Num = string | number
type Book = 'actual' | 'company'

interface SD20Row {
  date: string
  weekday: string
  [key: string]: Num
}

interface SD20Response {
  month: string
  months: string[]
  book: Book
  sku: string
  skus: { id: number; name: string; brand: string }[]
  sale_columns: { key: string; label: string }[]
  rows: SD20Row[]
  totals: Record<string, Num>
}

const fmt = (v: Num | undefined) => {
  const n = Number(v ?? 0)
  return n ? n.toLocaleString('en-PK', { minimumFractionDigits: 1, maximumFractionDigits: 1 }) : '–'
}

/**
 * SD-20: PTC's Daily Sales Register, in the distributor's own layout
 * (team request 30 Nov 2026). One row per day, subtotals every 10 days.
 */
export default function SD20Page() {
  const [month, setMonth] = useState('')
  const { isPtc } = useAuth()
  const [book, setBook] = useState<Book>(isPtc ? 'company' : 'actual')
  const [sku, setSku] = useState('fmc')
  const [data, setData] = useState<SD20Response | null>(null)
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    setLoading(true)
    api.get<SD20Response>('reports/sd20/', { params: { ...(month ? { month } : {}), book, sku } })
      .then((res) => {
        setData(res.data)
        setMonth(res.data.month)
      })
      .finally(() => setLoading(false))
  }, [month, book, sku])

  const saleCols = data?.sale_columns ?? []
  const skuLabel = sku === 'all' ? 'All brands' : sku === 'fmc' ? 'Cigarettes (FMC)' : sku === 'nc' ? 'Velo (NC)'
    : data?.skus.find((s) => String(s.id) === sku)?.name ?? ''

  // 10-day blocks as on their sheet: 1-10, 11-20, 21-end.
  const blocks: SD20Row[][] = [[], [], []]
  for (const r of data?.rows ?? []) {
    const d = Number(r.date.slice(8, 10))
    blocks[d <= 10 ? 0 : d <= 20 ? 1 : 2].push(r)
  }
  const sumKeys = ['received', 'transfers', ...saleCols.map((c) => c.key), 'total_sales', 'free_stock', 'adjustments']
  const subtotal = (rows: SD20Row[]) => Object.fromEntries(sumKeys.map((k) => [k, rows.reduce((s, r) => s + Number(r[k] ?? 0), 0)]))

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold">SD-20 Daily Sales Register{month && ` — ${monthLabel(month)}`}</h1>
          <p className="text-sm text-slate-500 max-w-3xl">
            {isPtc ? <>Sargodha depot, in M: BIZOM sales by channel, day by day, with PTC deliveries.</> : <>
            Sargodha depot, in M. <b>Actual</b> is built from the Sale File and the godown stock;{' '}
            <b>Company (BIZOM)</b> uses BIZOM invoices, the version PTC sees, to match the company DSR.
            Closing = Balance + Received + Transfers &minus; Sales &plusmn; Adjustments.</>}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 no-print">
          {!isPtc && <div className="flex rounded-lg border border-slate-300 overflow-hidden text-sm">
            {(['actual', 'company'] as Book[]).map((b) => (
              <button
                key={b}
                onClick={() => setBook(b)}
                className={`px-3 py-1.5 ${book === b ? 'bg-brand-600 text-white' : 'bg-white text-slate-600 hover:bg-slate-50'}`}
              >
                {b === 'actual' ? 'Actual (Sale File)' : 'Company (BIZOM)'}
              </button>
            ))}
          </div>}
          <select className="input w-auto" value={sku} onChange={(e) => setSku(e.target.value)}>
            <option value="fmc">Cigarettes (FMC) total</option>
            <option value="nc">Velo (NC) total</option>
            <option value="all">All brands total</option>
            {data && Object.entries(
              data.skus.reduce<Record<string, typeof data.skus>>((acc, s) => ({ ...acc, [s.brand]: [...(acc[s.brand] ?? []), s] }), {}),
            ).map(([brand, list]) => (
              <optgroup key={brand} label={brand}>
                {list.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </optgroup>
            ))}
          </select>
          {data && data.months.length > 0 && <MonthPicker months={data.months} value={month} onChange={setMonth} />}
          <ExcelButton filename="SD-20 Sales Register" className="btn-secondary" />
          <button className="btn-secondary" onClick={() => window.print()}>Print</button>
        </div>
      </div>

      {loading && !data && <div className="text-slate-500 text-sm">Loading...</div>}
      {data && (
        <div className={`card overflow-auto max-h-[calc(100vh-13rem)] ${loading ? 'opacity-60' : ''}`}>
          <div className="px-4 pt-3 text-sm font-medium text-slate-600">
            Pakistan Tobacco Company Limited (Daily Sales Register) · Brand: {skuLabel} · Distributor: Mumtaz &amp; Co. Sargodha
          </div>
          <table className="data-table text-sm">
            <thead className="sticky top-0 z-20 bg-white shadow-[0_1px_0_0_rgb(226,232,240)]">
              <tr className="align-bottom">
                <th className="sticky left-0 z-30 bg-white">Date</th>
                {!isPtc && <th className="text-right">Balance</th>}
                <th className="text-right">Received</th>
                <th className="text-right">Transfers</th>
                {saleCols.map((c) => <th key={c.key} className="text-right whitespace-normal min-w-[5.5rem]">{c.label}</th>)}
                <th className="text-right">Total Sales</th>
                <th className="text-right">To-date Sales</th>
                <th className="text-right whitespace-normal min-w-[5.5rem]">Free / Scheme Stock</th>
                {!isPtc && <th className="text-right">D&amp;D / Adj.</th>}
                {!isPtc && <th className="text-right">Closing Balance</th>}
              </tr>
            </thead>
            <tbody>
              {blocks.map((rows, bi) => rows.length > 0 && (
                <Fragment key={bi}>
                  {rows.map((r) => {
                    const idle = !Number(r.total_sales) && !Number(r.received)
                    return (
                      <tr key={r.date} className={idle ? 'text-slate-400' : ''}>
                        <td className="sticky left-0 z-10 bg-white whitespace-nowrap">
                          <span className="font-medium">{Number(r.date.slice(8, 10))}</span>
                          <span className="ml-2 text-xs text-slate-400">{r.weekday.slice(0, 3)}</span>
                        </td>
                        {!isPtc && <td className="text-right">{fmt(r.balance)}</td>}
                        <td className="text-right">{fmt(r.received)}</td>
                        <td className="text-right">{fmt(r.transfers)}</td>
                        {saleCols.map((c) => <td key={c.key} className="text-right">{fmt(r[c.key])}</td>)}
                        <td className="text-right font-medium">{fmt(r.total_sales)}</td>
                        <td className="text-right text-slate-500">{fmt(r.todate_sales)}</td>
                        <td className="text-right">{fmt(r.free_stock)}</td>
                        {!isPtc && <td className="text-right">{fmt(r.adjustments)}</td>}
                        {!isPtc && <td className="text-right font-medium">{fmt(r.closing)}</td>}
                      </tr>
                    )
                  })}
                  {(() => {
                    const t = subtotal(rows)
                    const last = rows[rows.length - 1]
                    return (
                      <tr className="bg-slate-50 font-semibold">
                        <td className="sticky left-0 z-10 bg-slate-50">Total</td>
                        {!isPtc && <td className="text-right">{fmt(rows[0].balance)}</td>}
                        <td className="text-right">{fmt(t.received)}</td>
                        <td className="text-right">{fmt(t.transfers)}</td>
                        {saleCols.map((c) => <td key={c.key} className="text-right">{fmt(t[c.key])}</td>)}
                        <td className="text-right">{fmt(t.total_sales)}</td>
                        <td className="text-right">{fmt(last.todate_sales)}</td>
                        <td className="text-right">{fmt(t.free_stock)}</td>
                        {!isPtc && <td className="text-right">{fmt(t.adjustments)}</td>}
                        {!isPtc && <td className="text-right">{fmt(last.closing)}</td>}
                      </tr>
                    )
                  })()}
                </Fragment>
              ))}
            </tbody>
            <tfoot>
              <tr className="bg-slate-100 font-semibold border-t-2 border-slate-300">
                <td className="sticky left-0 z-10 bg-slate-100 py-2">Month</td>
                {!isPtc && <td className="text-right">{fmt(data.totals.balance)}</td>}
                <td className="text-right">{fmt(data.totals.received)}</td>
                <td className="text-right">{fmt(data.totals.transfers)}</td>
                {saleCols.map((c) => <td key={c.key} className="text-right">{fmt(data.totals[c.key])}</td>)}
                <td className="text-right">{fmt(data.totals.total_sales)}</td>
                <td className="text-right">{fmt(data.totals.todate_sales)}</td>
                <td className="text-right">{fmt(data.totals.free_stock)}</td>
                {!isPtc && <td className="text-right">{fmt(data.totals.adjustments)}</td>}
                {!isPtc && <td className="text-right">{fmt(data.totals.closing)}</td>}
              </tr>
            </tfoot>
          </table>
        </div>
      )}
      {!isPtc && <p className="text-xs text-slate-500">
        Army / Outstation stays empty (distributor, 2 Dec 2026). Free / Scheme Stock is free stock PTC gives with new
        stock; it fills in once those receipts are entered. Transfers are depot transfers in or out (e.g. from Pindi);
        stock moved into the Madam godown stays in this register because it is in the same building.
      </p>}
    </div>
  )
}
