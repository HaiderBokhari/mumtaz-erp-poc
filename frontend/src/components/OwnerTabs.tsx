import { Fragment, useEffect, useState, type ReactNode } from 'react'
import api from '../api/client'
import { formatMoney, formatRsShort } from '../utils/format'
import ExcelButton from './ExcelButton'
import StatCard from './StatCard'

/**
 * Owner dashboard tabs (Mueed, 29 Dec 2026): Sales, DRs, Outlets, Money, Stock. Same period as the
 * overview (month or day); each compares with a like period. Backend: reports/owner.py.
 */

export type OwnerTab = 'sales' | 'drs' | 'outlets' | 'money' | 'stock'
export const OWNER_TABS: { key: OwnerTab; label: string }[] = [
  { key: 'sales', label: 'Sales' }, { key: 'drs', label: 'DRs' }, { key: 'outlets', label: 'Outlets' },
  { key: 'money', label: 'Money' }, { key: 'stock', label: 'Stock' },
]

/* eslint-disable @typescript-eslint/no-explicit-any */
type Data = Record<string, any>

const m = (v: number | null | undefined, places = 2) =>
  v == null ? '–' : Number(v).toLocaleString('en-PK', { maximumFractionDigits: places })
const pct = (v: number | null | undefined) => (v == null ? '–' : `${Number(v).toFixed(1)}%`)
function change(now: number, before: number) {
  if (!before) return <span className="text-slate-400">–</span>
  const c = ((now - before) / before) * 100
  return <span className={c < 0 ? 'text-red-600' : 'text-emerald-600'}>{c > 0 ? '+' : ''}{c.toFixed(1)}%</span>
}

export default function OwnerTabView({ tab, params }: { tab: OwnerTab; params: Record<string, string> }) {
  const [data, setData] = useState<Data | null>(null)
  const [error, setError] = useState('')
  const key = JSON.stringify(params)
  useEffect(() => {
    setData(null); setError('')
    api.get<Data>(`reports/owner/${tab}/`, { params })
      .then((r) => setData(r.data))
      .catch(() => setError('Could not load this tab.'))
  }, [tab, key]) // eslint-disable-line react-hooks/exhaustive-deps

  if (error) return <div className="text-red-600">{error}</div>
  // Data still from the tab before (the effect hasn't run yet): wait, don't draw it with the wrong layout.
  if (!data || data.tab !== tab) return <div className="text-slate-500">Loading…</div>
  const compare = `vs ${data.compare_label}`
  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-3">
        <Notes notes={data.notes} />
        <ExcelButton filename={`owner-${tab}-${data.date || data.month}`} className="btn-secondary no-print shrink-0" />
      </div>
      {tab === 'sales' && <Sales d={data} compare={compare} />}
      {tab === 'drs' && <Drs d={data} compare={compare} />}
      {tab === 'outlets' && <Outlets d={data} compare={compare} />}
      {tab === 'money' && <Money d={data} />}
      {tab === 'stock' && <Stock d={data} />}
    </div>
  )
}

function Notes({ notes }: { notes: string[] }) {
  if (!notes?.length) return <div />
  return (
    <ul className="rounded-lg bg-amber-50 text-amber-800 text-sm px-4 py-2 space-y-0.5 list-disc list-inside">
      {notes.map((n) => <li key={n}>{n}</li>)}
    </ul>
  )
}

function Card({ title, children, hint }: { title: string; children: ReactNode; hint?: string }) {
  return (
    <div className="card p-4 overflow-x-auto">
      <div className="text-sm font-medium text-slate-600">{title}</div>
      {hint && <div className="text-xs text-slate-500 mb-2">{hint}</div>}
      <div className={hint ? '' : 'mt-2'}>{children}</div>
    </div>
  )
}

const GROUPS = [{ key: 'FMC', label: 'Cigarettes' }, { key: 'NC', label: 'Velo' }]

/* ------------------------------------------------------------------ Sales */

function Toggle<T extends string>({ value, options, onChange }: { value: T; options: [T, string][]; onChange: (v: T) => void }) {
  return (
    <div className="inline-flex rounded-lg border border-slate-200 overflow-hidden text-sm no-print">
      {options.map(([k, label]) => (
        <button key={k} type="button" className={`px-3 py-1 ${value === k ? 'bg-brand-600 text-white' : 'bg-white'}`} onClick={() => onChange(k)}>{label}</button>
      ))}
    </div>
  )
}

function Sales({ d, compare }: { d: Data; compare: string }) {
  // Show all outlets, or only non-filer / only filer ones; "split" puts both side by side in every channel.
  const [who, setWho] = useState<'all' | 'non_filer' | 'filer' | 'split'>('all')
  const split = who === 'split'
  const channels: { key: string; label: string }[] = d.channels
  const cell = (r: Data, c: string) => (who === 'non_filer' || who === 'filer' ? r.channels[c][who] : r.channels[c].non_filer + r.channels[c].filer)
  const side = (r: Data, k: 'non_filer' | 'filer') => channels.reduce((t, c) => t + r.channels[c.key][k], 0)
  const bizom = (r: Data) => channels.reduce((t, c) => t + cell(r, c.key), 0)
  const cols = 1 + channels.length * (split ? 2 : 1) + (split ? 3 : 0) + 3
  const whoLabel = who === 'non_filer' ? ' (non-filer outlets only)' : who === 'filer' ? ' (filer outlets only)' : ''
  return (
    <>
      <Card title={`Sales by product and channel (M)${whoLabel}`}
        hint="Channel and filer columns are from BIZOM invoices; the Sale File column is what was physically sold (it has no filer split).">
        <div className="mb-3">
          <Toggle value={who} onChange={setWho}
            options={[['all', 'All outlets'], ['non_filer', 'Non-filer only'], ['filer', 'Filer only'], ['split', 'Non-filer and filer side by side']]} />
        </div>
        <table className="data-table text-sm">
          <thead>
            <tr>
              <th rowSpan={split ? 2 : 1}>Product</th>
              {channels.map((c) => <th key={c.key} colSpan={split ? 2 : 1} className="text-right" title={c.label}>{c.label.split(' (')[0]}</th>)}
              {split && <><th rowSpan={2} className="text-right">Non-filer total</th><th rowSpan={2} className="text-right">Filer total</th><th rowSpan={2} className="text-right">Filer share</th></>}
              <th rowSpan={split ? 2 : 1} className="text-right">BIZOM total{whoLabel ? ` ${who === 'filer' ? 'filer' : 'non-filer'}` : ''}</th>
              <th rowSpan={split ? 2 : 1} className="text-right">Sale File</th>
              <th rowSpan={split ? 2 : 1} className="text-right">Sale File {compare}</th>
            </tr>
            {split && <tr>{channels.map((c) => <Fragment key={c.key}><th className="text-right">Non-filer</th><th className="text-right">Filer</th></Fragment>)}</tr>}
          </thead>
          <tbody>
            {GROUPS.map((g) => {
              const rows = d.skus.filter((r: Data) => r.category === g.key)
              if (!rows.length) return null
              const tot = (f: (r: Data) => number) => rows.reduce((s: number, r: Data) => s + f(r), 0)
              const row = (label: ReactNode, f: (fn: (r: Data) => number) => number, bold = false) => {
                const nf = f((r) => side(r, 'non_filer'))
                const fl = f((r) => side(r, 'filer'))
                return (
                  <tr className={bold ? 'font-semibold' : ''}>
                    <td className="whitespace-nowrap">{label}</td>
                    {channels.map((c) => split
                      ? <Fragment key={c.key}><td className="text-right">{m(f((r) => r.channels[c.key].non_filer))}</td><td className="text-right">{m(f((r) => r.channels[c.key].filer))}</td></Fragment>
                      : <td key={c.key} className="text-right">{m(f((r) => cell(r, c.key)))}</td>)}
                    {split && <><td className="text-right">{m(nf)}</td><td className="text-right">{m(fl)}</td><td className="text-right">{nf + fl ? pct((fl / (nf + fl)) * 100) : '–'}</td></>}
                    <td className="text-right font-medium">{m(f(bizom))}</td>
                    <td className="text-right font-medium">{m(f((r) => r.actual_m))}</td>
                    <td className="text-right">{change(f((r) => r.actual_m), f((r) => r.prev_actual_m))}</td>
                  </tr>
                )
              }
              return (
                <Fragment key={g.key}>
                  <tr><td colSpan={cols} className="bg-slate-50 font-semibold">{g.label}</td></tr>
                  {rows.map((r: Data) => <Fragment key={r.id}>{row(r.name, (fn) => fn(r))}</Fragment>)}
                  {row(`Total ${g.label.toLowerCase()}`, tot, true)}
                </Fragment>
              )
            })}
          </tbody>
        </table>
      </Card>

      <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
        <Card title="Filer vs non-filer by channel (BIZOM)">
          <table className="data-table text-sm">
            <thead><tr><th>Channel</th><th className="text-right">Non-filer M</th><th className="text-right">Filer M</th><th className="text-right">Filer share</th>
              <th className="text-right">Non-filer value</th><th className="text-right">Filer value</th></tr></thead>
            <tbody>
              {d.filer.map((r: Data) => {
                const total = r.non_filer_m + r.filer_m
                return (
                  <tr key={r.key}>
                    <td>{r.label}</td><td className="text-right">{m(r.non_filer_m)}</td><td className="text-right">{m(r.filer_m)}</td>
                    <td className="text-right">{total ? pct((r.filer_m / total) * 100) : '–'}</td>
                    <td className="text-right">{formatRsShort(r.non_filer_value)}</td><td className="text-right">{formatRsShort(r.filer_value)}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </Card>
        <Card title="Brand mix (Sale File)">
          <table className="data-table text-sm">
            <thead><tr><th>Brand</th><th className="text-right">M</th><th className="text-right">Share</th><th className="text-right">{compare}</th><th className="text-right">BIZOM M</th></tr></thead>
            <tbody>
              {d.brands.map((r: Data) => (
                <tr key={r.category + r.brand}>
                  <td>{r.brand}</td><td className="text-right">{m(r.actual_m)}</td><td className="text-right">{pct(r.share_pct)}</td>
                  <td className="text-right">{change(r.actual_m, r.prev_actual_m)}</td><td className="text-right">{m(r.company_m)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      </div>
    </>
  )
}

/* -------------------------------------------------------------------- DRs */

function Drs({ d, compare }: { d: Data; compare: string }) {
  return (
    <Card title="DR performance"
      hint={`Targets are for ${d.target_month} and measured on BIZOM month to date (as PTC does); ${d.working_days_left} working day(s) left in the month.`}>
      <table className="data-table text-sm">
        <thead>
          <tr>
            <th>DR</th><th className="text-right">Sale File M</th><th className="text-right">{compare}</th><th className="text-right">BIZOM M</th>
            <th className="text-right">Madam gap M</th><th className="text-right">Month target</th><th className="text-right">BIZOM MTD</th>
            <th className="text-right">Achieved</th><th className="text-right">Needed / day</th><th className="text-right">Short</th>
            <th className="text-right">Excess</th><th className="text-right">Market credit</th>
          </tr>
        </thead>
        <tbody>
          {d.drs.map((r: Data) => (
            <tr key={r.dr_id}>
              <td className="whitespace-nowrap">{r.name} <span className="text-xs text-slate-400">{r.code.replace('SGD_SGD_', '')}</span></td>
              <td className="text-right font-medium">{m(r.actual_m)}</td><td className="text-right">{change(r.actual_m, r.prev_actual_m)}</td>
              <td className="text-right">{m(r.company_m)}</td>
              <td className={`text-right ${Math.abs(r.gap_m) >= 1 ? 'text-amber-600' : ''}`}>{m(r.gap_m)}</td>
              <td className="text-right">{r.target_m ? m(r.target_m) : '–'}</td><td className="text-right">{m(r.mtd_company_m)}</td>
              <td className="text-right">{pct(r.achieved_pct)}</td><td className="text-right">{m(r.needed_per_day)}</td>
              <td className="text-right text-red-600">{r.short ? formatMoney(r.short) : '–'}</td>
              <td className="text-right">{r.excess ? formatMoney(r.excess) : '–'}</td>
              <td className="text-right">{r.market_credit ? formatMoney(r.market_credit) : '–'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Card>
  )
}

/* ---------------------------------------------------------------- Outlets */

function Outlets({ d, compare }: { d: Data; compare: string }) {
  const [list, setList] = useState<'lost' | 'new'>('lost')
  const head = (
    <><th className="text-right">Outlets</th><th className="text-right">Active</th><th className="text-right">Coverage</th>
      <th className="text-right">Active {compare}</th><th className="text-right">Lost</th><th className="text-right">New</th></>
  )
  const cells = (r: Data) => (
    <>
      <td className="text-right">{m(r.total, 0)}</td><td className="text-right font-medium">{m(r.active, 0)}</td>
      <td className="text-right">{r.total ? pct((r.active / r.total) * 100) : '–'}</td><td className="text-right">{m(r.prev_active, 0)}</td>
      <td className="text-right text-red-600">{m(r.lost, 0)}</td><td className="text-right text-emerald-600">{m(r.new, 0)}</td>
    </>
  )
  return (
    <>
      <div className="grid grid-cols-2 lg:grid-cols-5 gap-4">
        <StatCard label="Outlets on BIZOM" value={m(d.total, 0)} />
        <StatCard label="Active (billed)" value={m(d.active, 0)} hint={d.total ? `${pct((d.active / d.total) * 100)} coverage` : ''} />
        <StatCard label={`Active ${compare}`} value={m(d.prev_active, 0)} />
        <StatCard label="Lost" value={m(d.lost, 0)} tone="warning" hint={`Billed ${compare.replace('vs ', '')}, not now`} />
        <StatCard label="New" value={m(d.new, 0)} tone="good" hint="First ever invoice in this period" />
      </div>
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
        <Card title="By DR">
          <table className="data-table text-sm"><thead><tr><th>DR</th>{head}</tr></thead>
            <tbody>{d.by_dr.map((r: Data) => <tr key={r.dr_id ?? 'none'}><td>{r.name}</td>{cells(r)}</tr>)}</tbody></table>
        </Card>
        <Card title="By channel">
          <table className="data-table text-sm"><thead><tr><th>Channel</th>{head}</tr></thead>
            <tbody>{d.by_channel.map((r: Data) => <tr key={r.key}><td>{r.label}</td>{cells(r)}</tr>)}</tbody></table>
        </Card>
      </div>
      <Card title={list === 'lost' ? `Lost outlets: billed ${compare.replace('vs ', '')}, not in this period` : 'New outlets'}>
        <div className="inline-flex rounded-lg border border-slate-200 overflow-hidden text-sm mb-3 no-print">
          <button type="button" className={`px-3 py-1 ${list === 'lost' ? 'bg-brand-600 text-white' : 'bg-white'}`} onClick={() => setList('lost')}>Lost ({m(d.lost, 0)})</button>
          <button type="button" className={`px-3 py-1 ${list === 'new' ? 'bg-brand-600 text-white' : 'bg-white'}`} onClick={() => setList('new')}>New ({m(d.new, 0)})</button>
        </div>
        {list === 'lost' ? (
          <table className="data-table text-sm">
            <thead><tr><th>Outlet</th><th>Area / beat</th><th>DR</th><th>Channel</th><th className="text-right">Bought before (M)</th></tr></thead>
            <tbody>{d.lost_shops.map((r: Data, i: number) => (
              <tr key={i}><td>{r.shop}</td><td>{r.locality}</td><td>{r.dr}</td><td>{r.channel}{r.filer ? ' (filer)' : ''}</td><td className="text-right">{m(r.prev_m, 3)}</td></tr>
            ))}</tbody>
          </table>
        ) : (
          <table className="data-table text-sm">
            <thead><tr><th>Outlet</th><th>DR</th><th>Channel</th><th>First invoice</th></tr></thead>
            <tbody>{d.new_shops.map((r: Data, i: number) => <tr key={i}><td>{r.shop}</td><td>{r.dr}</td><td>{r.channel}</td><td>{r.first}</td></tr>)}</tbody>
          </table>
        )}
      </Card>
    </>
  )
}

/* ------------------------------------------------------------------ Money */

function Money({ d }: { d: Data }) {
  const pl = d.pl
  const line = (label: string, v: number, opts: { bold?: boolean; minus?: boolean; tone?: string } = {}) => (
    <div className={`flex justify-between gap-3 ${opts.bold ? 'font-semibold border-t border-slate-200 pt-1' : ''}`}>
      <dt className={opts.bold ? '' : 'text-slate-500'}>{label}</dt>
      <dd className={opts.tone ?? ''}>{opts.minus && v ? '−' : ''}Rs {formatMoney(Math.abs(v))}{!opts.minus && v < 0 ? ' (loss)' : ''}</dd>
    </div>
  )
  return (
    <>
      <div className="grid grid-cols-1 xl:grid-cols-3 gap-4">
        <Card title="Profit and loss">
          <dl className="text-sm space-y-1.5">
            {line('Sales (Sale File at BIZOM rates)', pl.revenue)}
            {line('Cost of goods sold', pl.cogs, { minus: true })}
            {line('Gross profit', pl.gross_profit, { bold: true })}
            {line('Expenses', pl.expenses, { minus: true })}
            {line('Stock adjustments (damage / counts)', pl.stock_adjustments, { minus: true })}
            {line('Net profit', pl.net_before_cutover, { bold: true, tone: pl.net_before_cutover < 0 ? 'text-red-600' : 'text-emerald-600' })}
            {!!pl.stock_cutover && line('23 Dec stock cut-over (one-time, earlier months)', pl.stock_cutover, { minus: true })}
            {!!pl.stock_cutover && line('Net after the cut-over', pl.net_profit, { bold: true })}
          </dl>
        </Card>
        <Card title="Expenses by head">
          {d.expenses.length ? (
            <table className="data-table text-sm"><tbody>
              {d.expenses.map((r: Data) => <tr key={r.head}><td>{r.head}</td><td className="text-right">Rs {formatMoney(r.amount)}</td></tr>)}
            </tbody></table>
          ) : <div className="text-sm text-slate-500">None entered.</div>}
        </Card>
        <Card title="Profit by channel (Sale File)">
          <table className="data-table text-sm">
            <thead><tr><th>Channel</th><th className="text-right">M</th><th className="text-right">Gross profit</th><th className="text-right">Per M</th></tr></thead>
            <tbody>{d.by_channel.map((r: Data) => (
              <tr key={r.key}><td>{r.label}</td><td className="text-right">{m(r.m)}</td><td className="text-right">{formatRsShort(r.profit)}</td><td className="text-right">{m(r.per_m, 0)}</td></tr>
            ))}</tbody>
          </table>
        </Card>
      </div>
      <Card title="Profit by product (Sale File)" hint="Sale at BIZOM rates less cost at the PTC invoice rate.">
        <table className="data-table text-sm">
          <thead><tr><th>Product</th><th className="text-right">M</th><th className="text-right">Sales</th><th className="text-right">Cost</th>
            <th className="text-right">Gross profit</th><th className="text-right">Per M</th><th className="text-right">Margin</th></tr></thead>
          <tbody>{d.by_sku.map((r: Data) => (
            <tr key={r.name}><td className="whitespace-nowrap">{r.name}</td><td className="text-right">{m(r.m)}</td><td className="text-right">{formatRsShort(r.revenue)}</td>
              <td className="text-right">{formatRsShort(r.cost)}</td><td className={`text-right font-medium ${r.profit < 0 ? 'text-red-600' : ''}`}>{formatRsShort(r.profit)}</td>
              <td className="text-right">{m(r.per_m, 0)}</td><td className="text-right">{pct(r.margin_pct)}</td></tr>
          ))}</tbody>
        </table>
      </Card>
      <Card title="DR cash position (cash slips)" hint="Difference: + short (DR owes), − excess.">
        <table className="data-table text-sm">
          <thead><tr><th>DR</th><th className="text-right">Sale</th><th className="text-right">Cash</th><th className="text-right">Bank</th>
            <th className="text-right">Market credit</th><th className="text-right">Difference</th></tr></thead>
          <tbody>{d.dr_cash.map((r: Data) => (
            <tr key={r.dr_id}><td>{r.name}</td><td className="text-right">{formatMoney(r.sale)}</td><td className="text-right">{formatMoney(r.cash)}</td>
              <td className="text-right">{formatMoney(r.bank)}</td><td className="text-right">{formatMoney(r.market_credit)}</td>
              <td className={`text-right font-medium ${r.difference > 0 ? 'text-red-600' : ''}`}>{formatMoney(r.difference)}</td></tr>
          ))}</tbody>
        </table>
      </Card>
    </>
  )
}

/* ------------------------------------------------------------------ Stock */

function Stock({ d }: { d: Data }) {
  return (
    <>
      <Card title="Stock by product, Sargodha HQ" hint="Red: below about 3 days, or below its minimum. A minus on hand means more was sold than the system has received (a PTC delivery not entered yet).">
        <table className="data-table text-sm">
          <thead><tr><th>Product</th><th className="text-right">On hand (M)</th><th className="text-right">Average day (M)</th><th className="text-right">Days of stock</th>
            <th className="text-right">Minimum</th><th className="text-right">Received in period</th><th className="text-right">Sold in period</th>
            <th className="text-right">Adjusted godown</th><th className="text-right">Value at cost</th></tr></thead>
          <tbody>
            {GROUPS.map((g) => {
              const rows = d.skus.filter((r: Data) => r.category === g.key)
              if (!rows.length) return null
              return (
                <Fragment key={g.key}>
                  <tr><td colSpan={9} className="bg-slate-50 font-semibold">{g.label}</td></tr>
                  {rows.map((r: Data) => {
                    const red = r.low || (r.days != null && r.days < 3)
                    return (
                      <tr key={r.name}>
                        <td className="whitespace-nowrap">{r.name}</td><td className="text-right">{m(r.on_hand, 3)}</td><td className="text-right">{m(r.per_day, 3)}</td>
                        <td className={`text-right font-medium ${red ? 'text-red-600' : ''}`}>{r.days ?? '–'}</td>
                        <td className="text-right">{m(r.minimum, 3)}</td><td className="text-right">{m(r.received, 3)}</td>
                        <td className="text-right">{m(r.sold, 3)}</td><td className="text-right">{r.adjusted ? m(r.adjusted, 3) : '–'}</td>
                        <td className="text-right">{formatRsShort(r.value)}</td>
                      </tr>
                    )
                  })}
                </Fragment>
              )
            })}
          </tbody>
        </table>
      </Card>
      <Card title="Velo expiry">
        {d.expiry.length ? (
          <table className="data-table text-sm">
            <thead><tr><th>Product</th><th>Batch</th><th>Godown</th><th>Expiry</th><th className="text-right">Days left</th><th className="text-right">M</th></tr></thead>
            <tbody>{d.expiry.map((r: Data, i: number) => (
              <tr key={i}><td>{r.sku}</td><td>{r.batch}</td><td>{r.warehouse}</td><td>{r.expiry}</td>
                <td className={`text-right ${r.days_to_expiry < 30 ? 'text-red-600 font-medium' : ''}`}>{r.days_to_expiry}</td><td className="text-right">{m(r.m, 3)}</td></tr>
            ))}</tbody>
          </table>
        ) : <div className="text-sm text-slate-500">No batches with expiry dates entered yet.</div>}
      </Card>
    </>
  )
}
