import { Fragment, useEffect, useMemo, useState, type KeyboardEvent } from 'react'
import api from '../api/client'
import { formatMoney, formatNumber } from '../utils/format'
import ExcelButton from '../components/ExcelButton'

type Bucket = 'RETAIL' | 'SCATTERED'
type Mode = 'ISSUANCE' | Bucket | 'ADJUST' | 'CLOSING'
type AdjGrid = Record<string, Record<string, string>>
type Section = 'FMC' | 'NC'
type Slot = 'amount' | 'ttp' | 'wholesale' | 'incentive'
type Dash = Record<string, Partial<Record<Slot, string>>>
const SLOTS: { key: Slot; label: string }[] = [
  { key: 'amount', label: 'BIZOM dashboard Rs' }, { key: 'ttp', label: 'TTP Rs' },
  { key: 'wholesale', label: 'Wholesale Rs' }, { key: 'incentive', label: 'Incentive Rs' },
]
// Channels shown as totals at the top of every sheet (team request: DD, VDD, urban / rural scattered).
const TOP_CHANNELS = ['DD', 'VDD', 'WS', 'VWS', 'MANDI', 'SHOP']
type Grid = Record<string, Record<Bucket, Record<string, string>>>
type Side = 'issued' | 'returned'
type IssGrid = Record<string, Record<string, Record<Side, string>>>

interface Column { key: string; label: string; section: Section; group: string }
interface DR { id: number; code: string; name: string; channel: string }

interface DayResponse {
  date: string
  columns: Column[]
  prices: Record<string, Record<string, string>>   // channel type -> column -> Rs per M
  channels: { key: string; label: string }[]
  drs: DR[]
  values: Record<string, Partial<Record<Bucket, Record<string, string>>>>
  issuance: Record<string, Record<string, [string, string]>>
  dashboard: Record<string, Partial<Record<Slot, string>>>
  adjustments?: AdjGrid
  adjustment_month?: { m: Record<string, string>; fmc: string; nc: string; wasooli: string }
  saved?: { rows_changed: number; drs_updated: number }
}

const MODE_LABELS: Record<Mode, string> = {
  ISSUANCE: 'Issuance & Return',
  ADJUST: 'Madam adjustment',
  CLOSING: 'Closing DSR',
  RETAIL: 'Sold in retail',
  SCATTERED: 'Sold in scattered wholesale',
}
const CHANNEL_SHORT: Record<string, string> = { DD: 'DD', VDD: 'VDD', WS: 'UWS', VWS: 'RWS', MANDI: 'Mandi', SHOP: 'Shop sale' }
const BUCKETS: Bucket[] = ['RETAIL', 'SCATTERED']
const SIDES: Side[] = ['issued', 'returned']

const today = () => new Date().toISOString().slice(0, 10)
const num = (v: string | undefined) => Number(v || 0)
const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v))

/** What a DR's sale counts as: their own channel, or UWS/RWS for scattered wholesale by a DD/VDD DR. */
function saleChannel(dr: DR, bucket: Bucket) {
  if (bucket === 'SCATTERED') return ({ DD: 'WS', VDD: 'VWS' } as Record<string, string>)[dr.channel] ?? dr.channel
  return dr.channel
}

function toGrid(data: DayResponse): Grid {
  const grid: Grid = {}
  for (const dr of data.drs) {
    const saved = data.values[String(dr.id)] ?? {}
    grid[dr.id] = { RETAIL: {}, SCATTERED: {} }
    for (const bucket of BUCKETS) {
      for (const [key, value] of Object.entries(saved[bucket] ?? {})) {
        grid[dr.id][bucket][key] = String(Number(value))
      }
    }
  }
  return grid
}

function toIssGrid(data: DayResponse): IssGrid {
  const grid: IssGrid = {}
  for (const dr of data.drs) {
    grid[dr.id] = {}
    for (const c of data.columns) {
      const [issued, returned] = data.issuance[String(dr.id)]?.[c.key] ?? ['', '']
      grid[dr.id][c.key] = {
        issued: issued === '' ? '' : String(Number(issued)),
        returned: returned === '' ? '' : String(Number(returned)),
      }
    }
  }
  return grid
}

const cellClass = (changed: boolean) =>
  `w-24 rounded border px-2 py-1 text-right text-base focus:outline-none focus:ring-2 focus:ring-brand-500 ${
    changed ? 'border-amber-400 bg-amber-50' : 'border-slate-200'
  }`

export default function SalesEntryPage() {
  const [date, setDate] = useState(today())
  const [mode, setMode] = useState<Mode>('ISSUANCE')
  const [data, setData] = useState<DayResponse | null>(null)
  const [grid, setGrid] = useState<Grid>({})
  const [original, setOriginal] = useState<Grid>({})
  const [iss, setIss] = useState<IssGrid>({})
  const [issOriginal, setIssOriginal] = useState<IssGrid>({})
  const [dash, setDash] = useState<Dash>({})
  const [dashOriginal, setDashOriginal] = useState<Dash>({})
  const [adj, setAdj] = useState<AdjGrid>({})
  const [adjOriginal, setAdjOriginal] = useState<AdjGrid>({})
  // Hamza, 24 Dec 2026: the Sale File opens on the full screen (the menu comes back with the button).
  const [full, setFull] = useState(() => localStorage.getItem('salefile_full') !== '0')
  function toggleFull() {
    const next = !full
    setFull(next)
    localStorage.setItem('salefile_full', next ? '1' : '0')
  }
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')

  const [stock, setStock] = useState<Record<string, GodownCell> | null>(null)
  const [loadTick, setLoadTick] = useState(0)
  function loadStock(day: string) {
    api.get<{ cells: Record<string, GodownCell> }>('godown-sheet/', { params: { date: day } })
      .then((r) => setStock(r.data.cells)).catch(() => setStock(null))
  }

  function apply(res: DayResponse) {
    // Hamza, 23 Dec 2026: DD and VDD salesmen kept separate (DD first, then VDD, then the other devices).
    const rank = (ch: string) => (ch === 'DD' ? 0 : ch === 'VDD' ? 1 : 2)
    res = { ...res, drs: [...res.drs].sort((a, b) => rank(a.channel) - rank(b.channel) || a.code.localeCompare(b.code)) }
    loadStock(res.date)
    setLoadTick((t) => t + 1)
    setData(res)
    const g = toGrid(res)
    setGrid(g)
    setOriginal(clone(g))
    const i = toIssGrid(res)
    setIss(i)
    setIssOriginal(clone(i))
    const d: Dash = Object.fromEntries(Object.entries(res.dashboard ?? {}).map(([k, v]) => [
      k, Object.fromEntries(Object.entries(v).filter(([, x]) => Number(x)).map(([f, x]) => [f, String(Number(x))])),
    ]))
    setDash(d)
    setDashOriginal(clone(d))
    const a: AdjGrid = Object.fromEntries(Object.entries(res.adjustments ?? {}).map(([k, v]) => [
      k, Object.fromEntries(Object.entries(v).map(([c, x]) => [c, String(Number(x))])),
    ]))
    setAdj(a)
    setAdjOriginal(clone(a))
  }

  useEffect(() => {
    setMessage('')
    setError('')
    api.get<DayResponse>('actual-sales/day/', { params: { date } }).then((res) => apply(res.data))
  }, [date])

  // Only send cells that changed, so a save never touches untouched rows.
  const changes = useMemo(() => {
    const out: Record<string, Partial<Record<Bucket, Record<string, string>>>> = {}
    for (const [drId, buckets] of Object.entries(grid)) {
      for (const b of BUCKETS) {
        const keys = new Set([...Object.keys(buckets[b]), ...Object.keys(original[drId]?.[b] ?? {})])
        for (const key of keys) {
          if (num(buckets[b][key]) !== num(original[drId]?.[b]?.[key])) {
            out[drId] = out[drId] ?? {}
            out[drId][b] = { ...(out[drId][b] ?? {}), [key]: String(num(buckets[b][key])) }
          }
        }
      }
    }
    return out
  }, [grid, original])

  const issChanges = useMemo(() => {
    const out: Record<string, Record<string, Partial<Record<Side, string>>>> = {}
    for (const [drId, cols] of Object.entries(iss)) {
      for (const [key, sides] of Object.entries(cols)) {
        for (const side of SIDES) {
          if (num(sides[side]) !== num(issOriginal[drId]?.[key]?.[side])) {
            out[drId] = out[drId] ?? {}
            out[drId][key] = { ...(out[drId][key] ?? {}), [side]: String(num(sides[side])) }
          }
        }
      }
    }
    return out
  }, [iss, issOriginal])

  const count = (o: object) =>
    Object.values(o).reduce((n: number, inner: object) => n + Object.values(inner).reduce((m: number, x: object) => m + Object.keys(x ?? {}).length, 0), 0)
  const dashChanges = useMemo(() => {
    const out: Dash = {}
    for (const id of new Set([...Object.keys(dash), ...Object.keys(dashOriginal)])) {
      for (const { key } of SLOTS) {
        if (num(dash[id]?.[key]) !== num(dashOriginal[id]?.[key])) out[id] = { ...(out[id] ?? {}), [key]: dash[id]?.[key] ?? '' }
      }
    }
    return out
  }, [dash, dashOriginal])
  const adjChanges = useMemo(() => {
    const out: AdjGrid = {}
    for (const id of new Set([...Object.keys(adj), ...Object.keys(adjOriginal)])) {
      for (const key of new Set([...Object.keys(adj[id] ?? {}), ...Object.keys(adjOriginal[id] ?? {})])) {
        if (num(adj[id]?.[key]) !== num(adjOriginal[id]?.[key])) out[id] = { ...(out[id] ?? {}), [key]: String(num(adj[id]?.[key])) }
      }
    }
    return out
  }, [adj, adjOriginal])
  const changeCount = count(changes) + count(issChanges)
    + [dashChanges, adjChanges].reduce((t, o) => t + Object.values(o).reduce((n, v) => n + Object.keys(v).length, 0), 0)

  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => { if (changeCount) e.preventDefault() }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [changeCount])

  function setCell(drId: number, bucket: Bucket, key: string, value: string) {
    setGrid((g) => ({ ...g, [drId]: { ...g[drId], [bucket]: { ...g[drId][bucket], [key]: value } } }))
  }

  function setIssCell(drId: number, key: string, side: Side, value: string) {
    setIss((g) => ({ ...g, [drId]: { ...g[drId], [key]: { ...g[drId][key], [side]: value } } }))
  }

  async function save() {
    setSaving(true)
    setMessage('')
    setError('')
    try {
      // One request, so issuance and scattered are checked against each other together.
      const body: Record<string, unknown> = { date }
      if (Object.keys(issChanges).length) body.issuance = issChanges
      if (Object.keys(changes).length) body.values = changes
      if (Object.keys(dashChanges).length) body.dashboard = dashChanges
      if (Object.keys(adjChanges).length) body.adjustments = adjChanges
      const res = (await api.post<DayResponse>('actual-sales/day/', body)).data
      const rows = res.saved?.rows_changed ?? 0
      const drs = new Set([...Object.keys(issChanges), ...Object.keys(changes), ...Object.keys(dashChanges), ...Object.keys(adjChanges)])
      apply(res)
      setMessage(`Saved for ${drs.size} DR(s): ${rows} sale line(s) changed. Stock, the DR's account and commission are updated.`)
    } catch (err: any) {
      setError(err?.response?.data?.detail ?? 'Could not save.')
    } finally {
      setSaving(false)
    }
  }

  // Channel-wise sale for the day, including edits not saved yet. A DR's
  // retail sale comes from issuance - return where that was entered.
  const { byChannel, colByChannel } = useMemo(() => {
    const out: Record<string, { m: number; rs: number }> = {}
    const cols: Record<string, Record<string, number>> = {}
    if (!data) return { byChannel: out, colByChannel: cols }
    for (const dr of data.drs) {
      for (const c of data.columns) {
        const sides = iss[dr.id]?.[c.key]
        const fromIssuance = sides && (num(sides.issued) || num(sides.returned) || num(issOriginal[dr.id]?.[c.key]?.issued))
        // Scattered wholesale comes out of the same issuance (Hamza, 16 Dec 2026).
        const retail = fromIssuance
          ? num(sides.issued) - num(sides.returned) - num(grid[dr.id]?.SCATTERED?.[c.key])
          : num(grid[dr.id]?.RETAIL?.[c.key])
        for (const [bucket, m] of [['RETAIL', retail], ['SCATTERED', num(grid[dr.id]?.SCATTERED?.[c.key])]] as [Bucket, number][]) {
          if (!m) continue
          const ch = saleChannel(dr, bucket)
          out[ch] = out[ch] ?? { m: 0, rs: 0 }
          out[ch].m += m
          out[ch].rs += m * num(data.prices[ch]?.[c.key])
          cols[ch] = cols[ch] ?? {}
          cols[ch][c.key] = (cols[ch][c.key] ?? 0) + m
        }
      }
    }
    return { byChannel: out, colByChannel: cols }
  }, [data, grid, iss, issOriginal])

  // Each DR's whole-day amount (retail + scattered, all brands), to compare with the BIZOM dashboard.
  // dayRetail: the same sale all at the retail rate, for the FBR check, because the scattered
  // rate difference is already taken off there by the Wholesale column (Hamza, 25 Dec 2026:
  // otherwise it came off twice).
  const { dayAmount, dayM, dayRetail } = useMemo(() => {
    const out: Record<string, number> = {}
    const outM: Record<string, number> = {}
    const outR: Record<string, number> = {}
    if (!data) return { dayAmount: out, dayM: outM, dayRetail: outR }
    for (const dr of data.drs) {
      let rs = 0
      let m = 0
      let retailRs = 0
      for (const c of data.columns) {
        const sides = iss[dr.id]?.[c.key]
        const fromIssuance = sides && (num(sides.issued) || num(sides.returned) || num(issOriginal[dr.id]?.[c.key]?.issued))
        // Scattered wholesale comes out of the same issuance (Hamza, 16 Dec 2026).
        const retail = fromIssuance
          ? num(sides.issued) - num(sides.returned) - num(grid[dr.id]?.SCATTERED?.[c.key])
          : num(grid[dr.id]?.RETAIL?.[c.key])
        rs += retail * num(data.prices[saleChannel(dr, 'RETAIL')]?.[c.key])
        rs += num(grid[dr.id]?.SCATTERED?.[c.key]) * num(data.prices[saleChannel(dr, 'SCATTERED')]?.[c.key])
        m += retail + num(grid[dr.id]?.SCATTERED?.[c.key])
        retailRs += (retail + num(grid[dr.id]?.SCATTERED?.[c.key])) * num(data.prices[saleChannel(dr, 'RETAIL')]?.[c.key])
      }
      out[dr.id] = rs
      outM[dr.id] = m
      outR[dr.id] = retailRs
    }
    return { dayAmount: out, dayM: outM, dayRetail: outR }
  }, [data, grid, iss, issOriginal])

  // Hamza, 23 Dec 2026: scattered sale at the difference of retail and scattered rate goes in the Wholesale column.
  const wsAuto = useMemo(() => {
    const out: Record<string, number> = {}
    if (!data) return out
    for (const dr of data.drs) {
      const rs = data.columns.reduce((t, c) => t + num(grid[dr.id]?.SCATTERED?.[c.key])
        * (num(data.prices[saleChannel(dr, 'RETAIL')]?.[c.key]) - num(data.prices[saleChannel(dr, 'SCATTERED')]?.[c.key])), 0)
      if (Math.abs(rs) >= 0.5) out[dr.id] = Math.round(rs)
    }
    return out
  }, [data, grid])
  useEffect(() => {
    setDash((d) => {
      let changed = false
      const next = { ...d }
      for (const [id, v] of Object.entries(wsAuto)) {
        if (num(d[id]?.wholesale) !== v) { next[id] = { ...(d[id] ?? {}), wholesale: String(v) }; changed = true }
      }
      return changed ? next : d
    })
  }, [wsAuto])


  if (!data) return <div className="text-slate-500">Loading...</div>

  const cols = data.columns
  const price = (dr: DR, bucket: Bucket, key: string) => num(data.prices[saleChannel(dr, bucket)]?.[key])
  const dayTotal = Object.values(byChannel).reduce((a, v) => ({ m: a.m + v.m, rs: a.rs + v.rs }), { m: 0, rs: 0 })

  return (
    <div className={full ? 'fixed inset-0 z-40 overflow-auto bg-slate-50 p-4 space-y-4' : 'space-y-4'}>
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold">Daily Sales Entry</h1>
          <p className="text-sm text-slate-500 max-w-3xl">
            Enter each DR&rsquo;s morning issuance and evening return by brand, in M. Sale = issued &minus; returned, and the
            amount uses the BIZOM price list for that DR&rsquo;s channel. Saving updates godown stock, the DR&rsquo;s account
            and commission straight away. You can come back and correct a day; only the difference is posted.
          </p>
        </div>
        <div className="flex items-center gap-2 no-print">
          <input type="date" className="input w-auto" value={date} onChange={(e) => setDate(e.target.value)} />
          <ExcelButton filename={`${MODE_LABELS[mode]} ${date}`} />
          <button className="btn-secondary" onClick={toggleFull}>{full ? 'Exit full screen' : 'Full screen'}</button>
          <button className="btn-primary" disabled={!changeCount || saving} onClick={save}>
            {saving ? 'Saving...' : changeCount ? `Save ${changeCount} change${changeCount > 1 ? 's' : ''}` : 'Saved'}
          </button>
        </div>
      </div>

      {message && <div className="rounded-lg bg-emerald-50 text-emerald-800 text-sm px-3 py-2">{message}</div>}
      {error && <div className="rounded-lg bg-red-50 text-red-700 text-sm px-3 py-2">{error}</div>}

      <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-2">
        {data.channels.map((ch) => (
          <div key={ch.key} className="card px-3 py-2">
            <div className="text-xs text-slate-500">{ch.label}</div>
            <div className="font-semibold">{formatNumber((byChannel[ch.key]?.m ?? 0).toFixed(2))} M</div>
            <div className="text-xs text-slate-500">Rs {formatMoney(byChannel[ch.key]?.rs ?? 0)}</div>
          </div>
        ))}
        <div className="card px-3 py-2 bg-slate-50">
          <div className="text-xs text-slate-500">Day total</div>
          <div className="font-semibold">{formatNumber(dayTotal.m.toFixed(2))} M</div>
          <div className="text-xs text-slate-500">Rs {formatMoney(dayTotal.rs)}</div>
        </div>
      </div>

      <div className="flex flex-wrap items-end justify-between gap-2 border-b border-slate-200 no-print">
        <div className="flex gap-1">
          {(['ISSUANCE', ...BUCKETS, 'ADJUST', 'CLOSING'] as Mode[]).map((m) => (
            <button
              key={m}
              onClick={() => setMode(m)}
              className={`px-4 py-2 text-sm -mb-px border-b-2 ${
                mode === m ? 'border-brand-500 text-brand-600 font-medium' : 'border-transparent text-slate-500 hover:text-slate-700'
              }`}
            >
              {MODE_LABELS[m]}
            </button>
          ))}
        </div>
      </div>

      {mode === 'CLOSING' ? (
        <ClosingDSR date={date} cols={cols} refreshKey={String(loadTick)} colByChannel={colByChannel} unsaved={changeCount} />
      ) : mode === 'ADJUST' ? (
        <AdjustmentTable
          data={data} cols={cols} adj={adj} original={adjOriginal} price={price} dayAmount={dayAmount} dayM={dayM}
          onChange={(drId, key, v) => setAdj((a) => ({ ...a, [drId]: { ...(a[drId] ?? {}), [key]: v } }))}
        />
      ) : mode === 'ISSUANCE' ? (
        <IssuanceTable
          stock={stock}
          data={data} cols={cols} iss={iss} original={issOriginal} price={price} onChange={setIssCell} grid={grid}
          dash={dash} dashOriginal={dashOriginal} dayAmount={dayAmount} dayRetail={dayRetail} colByChannel={colByChannel} wsAuto={wsAuto}
          onDash={(drId, slot, v) => setDash((d) => ({ ...d, [drId]: { ...(d[drId] ?? {}), [slot]: v } }))}
        />
      ) : (
        <BucketTable
          stock={stock}
          data={data} cols={cols} bucket={mode as Bucket} grid={grid} original={original} price={price}
          colByChannel={colByChannel}
          onChange={(drId, key, value) => setCell(drId, mode as Bucket, key, value)}
        />
      )}

      <p className="text-xs text-slate-500">
        Cigarettes and every Velo SKU are on one sheet; scroll right for Velo. The rows at the top total each column by
        channel (DD, VDD, UWS = urban scattered, RWS = rural scattered). Under each DR&rsquo;s Sale row: type the BIZOM
        dashboard figure and any TTP, wholesale and incentive amounts; FBR = this sheet&rsquo;s amount &minus; BIZOM
        dashboard &minus; TTP &minus; wholesale &minus; incentive. Issuance &amp; Return: what a DR sold as scattered wholesale came out of the same issuance, so
        issued &minus; returned &minus; scattered is saved as their retail sale (it also shows on the &ldquo;Sold in
        retail&rdquo; tab) and the Closing DSR counts the scattered part only once. Channels: each DR&rsquo;s retail sale counts for their own channel (DD, VDD, Mandi device, Shop sale
        device for RTFs); scattered wholesale by a DD DR is UWS and by a VDD DR is RWS. CbPMO includes the Q2 LEP pack. Changed cells are highlighted until saved.
      </p>
    </div>
  )
}

/** DD, VDD and the other devices as separate blocks of the Sale File (Hamza, 23 Dec 2026). */
const GROUP_LABEL = (ch: string) => (ch === 'DD' || ch === 'VDD' ? ch : 'Other devices')
function groupEdge(drs: DR[], i: number) {
  const label = GROUP_LABEL(drs[i].channel)
  const members = drs.filter((d) => GROUP_LABEL(d.channel) === label)
  return {
    label, members,
    start: i === 0 || GROUP_LABEL(drs[i - 1].channel) !== label,
    end: i === drs.length - 1 || GROUP_LABEL(drs[i + 1].channel) !== label,
  }
}

function GroupRow({ label, span }: { label: string; span: number }) {
  return (
    <tr className="bg-slate-200">
      <td colSpan={span} className="py-1.5 px-3 font-bold text-slate-800">{label}</td>
    </tr>
  )
}

/** A block's total: one row, column values then total M, amount Rs and any blank trailing cells. */
function SubtotalRow({ label, cols, value, amount, trail }: {
  label: string; cols: Column[]; value: (k: string) => number; amount: number; trail: number
}) {
  const total = cols.reduce((t, c) => t + value(c.key), 0)
  return (
    <tr className="bg-slate-100 font-semibold">
      <td className="py-1.5 px-3 whitespace-nowrap">{label}</td>
      {cols.map((c) => <td key={c.key} className="text-right px-3">{Math.abs(value(c.key)) >= 0.005 ? formatNumber(value(c.key).toFixed(2)) : ''}</td>)}
      <td className="text-right px-3">{formatNumber(total.toFixed(2))}</td>
      <td className="text-right px-3">{formatMoney(amount)}</td>
      {trail > 0 && <td colSpan={trail} />}
    </tr>
  )
}

function GroupHeader({ cols, lead, trail }: { cols: Column[]; lead: number; trail: number }) {
  if (!cols.some((c) => c.group)) return null
  const groups: { label: string; span: number }[] = []
  for (const c of cols) {
    const last = groups[groups.length - 1]
    if (last && last.label === c.group) last.span += 1
    else groups.push({ label: c.group, span: 1 })
  }
  return (
    <tr>
      <th colSpan={lead} className="sticky left-0 z-30 bg-white" />
      {groups.map((g, i) => (
        <th key={i} colSpan={g.span} className="text-center border-l border-slate-200 bg-slate-50">{g.label}</th>
      ))}
      <th colSpan={trail} />
    </tr>
  )
}

function ChannelTotals({ data, cols, colByChannel, trail }: {
  data: DayResponse
  cols: Column[]
  colByChannel: Record<string, Record<string, number>>
  trail: number
}) {
  const label = Object.fromEntries(data.channels.map((c) => [c.key, c.label]))
  const shown = TOP_CHANNELS.filter((ch) => ['DD', 'VDD', 'WS', 'VWS'].includes(ch) || colByChannel[ch])
  return (
    <>
      {shown.map((ch) => {
        const total = cols.reduce((s, c) => s + (colByChannel[ch]?.[c.key] ?? 0), 0)
        return (
          <tr key={ch} className="bg-sky-50 text-xs">
            <th className="sticky left-0 z-30 bg-sky-50 text-left font-medium text-sky-900">{label[ch] ?? ch} total M</th>
            {cols.map((c) => {
              const v = colByChannel[ch]?.[c.key] ?? 0
              return <th key={c.key} className="bg-sky-50 text-right font-normal text-sky-900">{v ? formatNumber(v.toFixed(2)) : ''}</th>
            })}
            <th className="bg-sky-50 text-right font-semibold text-sky-900">{formatNumber(total.toFixed(2))}</th>
            {Array.from({ length: trail - 1 }).map((_, i) => <th key={i} className="bg-sky-50" />)}
          </tr>
        )
      })}
    </>
  )
}

function DRCell({ dr }: { dr: DR }) {
  return (
    <>
      <div className="font-medium">{dr.name}</div>
      <div className="text-xs text-slate-400">{dr.code.replace('SGD_SGD_', '')} · {CHANNEL_SHORT[dr.channel] ?? dr.channel}</div>
    </>
  )
}

/**
 * Keyboard moves in the issuance sheet (team requests 3 and 11 Dec 2026):
 * Tab / Enter go Issued -> Returned of the same brand -> the next brand's Issued;
 * arrow keys move like a spreadsheet: left / right between brands, up / down
 * between Issued and Returned and on to the next or previous DR.
 */
function moveFocus(e: KeyboardEvent<HTMLInputElement>, di: number, ci: number, side: Side, nCols: number, nDrs: number) {
  let [d, c, s] = [di, ci, side as Side]
  if (e.key === 'Tab' || e.key === 'Enter') {
    if (!e.shiftKey) {
      if (s === 'issued') s = 'returned'
      else { s = 'issued'; c += 1; if (c >= nCols) { c = 0; d += 1 } }
    } else {
      if (s === 'returned') s = 'issued'
      else { s = 'returned'; c -= 1; if (c < 0) { c = nCols - 1; d -= 1 } }
    }
  } else if (e.key === 'ArrowRight') c += 1
  else if (e.key === 'ArrowLeft') c -= 1
  else if (e.key === 'ArrowDown') { if (s === 'issued') s = 'returned'; else { s = 'issued'; d += 1 } }
  else if (e.key === 'ArrowUp') { if (s === 'returned') s = 'issued'; else { s = 'returned'; d -= 1 } }
  else return
  if (e.key.startsWith('Arrow')) e.preventDefault()   // arrows never change the number
  if (d < 0 || d >= nDrs || c < 0 || c >= nCols) return
  const next = document.querySelector<HTMLInputElement>(`input[data-cell="${d}|${c}|${s}"]`)
  if (next) {
    e.preventDefault()
    next.focus()
  }
}

/** Arrow keys / Enter in the retail and scattered sheets: one row per DR. */
function moveGridFocus(e: KeyboardEvent<HTMLInputElement>, di: number, ci: number, nCols: number, nDrs: number) {
  let [d, c] = [di, ci]
  if (e.key === 'ArrowRight' || (e.key === 'Tab' && !e.shiftKey)) c += 1
  else if (e.key === 'ArrowLeft' || (e.key === 'Tab' && e.shiftKey)) c -= 1
  else if (e.key === 'ArrowDown' || e.key === 'Enter') d += 1
  else if (e.key === 'ArrowUp') d -= 1
  else return
  if (e.key.startsWith('Arrow')) e.preventDefault()
  if (d < 0 || d >= nDrs || c < 0 || c >= nCols) return
  const next = document.querySelector<HTMLInputElement>(`input[data-gcell="${d}|${c}"]`)
  if (next) {
    e.preventDefault()
    next.focus()
  }
}

function IssuanceTable({ data, cols, iss, original, onChange, dash, dashOriginal, dayAmount, dayRetail, colByChannel, onDash, stock, grid, wsAuto }: {
  wsAuto: Record<string, number>
  dayRetail: Record<string, number>
  stock: Record<string, GodownCell> | null
  grid: Grid
  data: DayResponse
  cols: Column[]
  iss: IssGrid
  original: IssGrid
  price: (dr: DR, bucket: Bucket, key: string) => number
  onChange: (drId: number, key: string, side: Side, value: string) => void
  dash: Dash
  dashOriginal: Dash
  dayAmount: Record<string, number>
  colByChannel: Record<string, Record<string, number>>
  onDash: (drId: number, slot: Slot, value: string) => void
}) {
  // FBR is what is left of the gap once TTP, wholesale and incentive are explained (team, 30 Nov 2026).
  const fbr = (drId: number) => {
    const d = dash[drId] ?? {}
    // At the retail rate: the scattered discount is the Wholesale slot, taken off once (Hamza, 25 Dec 2026).
    return (dayRetail[drId] ?? 0) - num(d.amount) - num(d.ttp) - num(d.wholesale) - num(d.incentive)
  }
  const slotTotals: Record<Slot, number> = { amount: 0, ttp: 0, wholesale: 0, incentive: 0 }
  let fbrTotal = 0
  for (const dr of data.drs) {
    if (num(dash[dr.id]?.amount)) {
      for (const { key } of SLOTS) slotTotals[key] += num(dash[dr.id]?.[key])
      fbrTotal += fbr(dr.id)
    }
  }
  const sale = (drId: number, key: string) => num(iss[drId]?.[key]?.issued) - num(iss[drId]?.[key]?.returned)
  const scattered = (drId: number, key: string) => num(grid[drId]?.SCATTERED?.[key])
  const totals = { issued: 0, returned: 0, sale: 0, scattered: 0, amount: 0 }
  // Column totals of the issuance and return rows (Hamza, 16 Dec 2026: "Salesman Issue Total and Return Total").
  const colTotal: Record<'issued' | 'returned' | 'sale' | 'scattered', Record<string, number>> = {
    issued: {}, returned: {}, sale: {}, scattered: {},
  }
  const add = (k: keyof typeof colTotal, key: string, v: number) => { colTotal[k][key] = (colTotal[k][key] ?? 0) + v }
  for (const dr of data.drs) {
    const hasIssuance = cols.some((c) => num(iss[dr.id]?.[c.key]?.issued) || num(iss[dr.id]?.[c.key]?.returned))
    for (const c of cols) {
      const issued = num(iss[dr.id]?.[c.key]?.issued)
      const returned = num(iss[dr.id]?.[c.key]?.returned)
      add('issued', c.key, issued)
      add('returned', c.key, returned)
      add('sale', c.key, issued - returned)
      totals.issued += issued
      totals.returned += returned
      totals.sale += issued - returned
      if (hasIssuance) {
        const sc = scattered(dr.id, c.key)
        add('scattered', c.key, sc)
        totals.scattered += sc
      }
    }
    if (hasIssuance) totals.amount += dayAmount[dr.id] ?? 0
  }
  return (
    <div className="card sale-grid overflow-auto max-h-[calc(100vh-14rem)]">
      <table className="data-table">
        <thead className="sticky top-0 z-20 bg-white shadow-[0_1px_0_0_rgb(226,232,240)]">
          <GroupHeader cols={cols} lead={1} trail={7} />
          <tr>
            <th className="sticky left-0 z-30 bg-white">DR</th>
            {cols.map((c) => <th key={c.key} className="text-right">{c.label}</th>)}
            <th className="text-right">Total M</th>
            <th className="text-right">Amount Rs</th>
            {SLOTS.map((s) => <th key={s.key} className="text-right">{s.label}</th>)}
            <th className="text-right">FBR Rs</th>
          </tr>
        </thead>
        <tbody>
          <tr className="text-xs text-slate-400">
            <th className="sticky left-0 z-30 bg-white font-normal">BIZOM DD rate per M</th>
            {cols.map((c) => <th key={c.key} className="text-right font-normal">{formatNumber(num(data.prices.DD?.[c.key]).toFixed(0))}</th>)}
            <th colSpan={7} />
          </tr>
          <ChannelTotals data={data} cols={cols} colByChannel={colByChannel} trail={7} />
          <StockOutersRow cols={cols} cells={stock} trail={7} />
          {data.drs.map((dr, di) => {
            const rowTotal = (side: Side) => cols.reduce((s, c) => s + num(iss[dr.id]?.[c.key]?.[side]), 0)
            const saleTotal = cols.reduce((s, c) => s + sale(dr.id, c.key), 0)
            const amount = dayAmount[dr.id] ?? 0
            const scTotal = cols.reduce((s, c) => s + scattered(dr.id, c.key), 0)
            const g = groupEdge(data.drs, di)
            return (
              <Fragment key={dr.id}>
                {g.start && <GroupRow label={`${g.label} salesmen`} span={cols.length + 8} />}
                {SIDES.map((side, i) => (
                  <tr key={side} className={i === 0 ? 'border-t-2 border-slate-200' : ''}>
                    <td className="sticky left-0 z-10 bg-white whitespace-nowrap py-0.5">
                      <div className="flex items-baseline justify-between gap-4">
                        <span>
                          {i === 0 && <span className="font-medium">{dr.name}</span>}
                          {i === 1 && (
                            <span className="text-xs text-slate-400">
                              {dr.code.replace('SGD_SGD_', '')} · {CHANNEL_SHORT[dr.channel] ?? dr.channel}
                            </span>
                          )}
                        </span>
                        <span className="text-xs text-slate-500">{side === 'issued' ? 'Issued' : 'Returned'}</span>
                      </div>
                    </td>
                    {cols.map((c, ci) => {
                      const value = iss[dr.id]?.[c.key]?.[side] ?? ''
                      const changed = num(value) !== num(original[dr.id]?.[c.key]?.[side])
                      return (
                        <td key={c.key} className="px-1 py-0.5">
                          <input
                            type="number" step="0.01" min="0" inputMode="decimal"
                            className={cellClass(changed)} value={value} placeholder="0"
                            data-cell={`${di}|${ci}|${side}`}
                            onFocus={(e) => e.currentTarget.select()}
                            onKeyDown={(e) => moveFocus(e, di, ci, side, cols.length, data.drs.length)}
                            onChange={(e) => onChange(dr.id, c.key, side, e.target.value)}
                          />
                        </td>
                      )
                    })}
                    <td className="text-right text-slate-500">{formatNumber(rowTotal(side).toFixed(2))}</td>
                    <td colSpan={6} />
                  </tr>
                ))}
                <tr className="bg-slate-50">
                  <td className="sticky left-0 z-10 bg-slate-50 text-right text-xs font-medium text-slate-700">
                    Sale
                    {scTotal > 0 && (
                      <div className="font-normal text-slate-500">incl. {formatNumber(scTotal.toFixed(2))} M scattered</div>
                    )}
                  </td>
                  {cols.map((c) => {
                    const s = sale(dr.id, c.key)
                    return (
                      <td key={c.key} className={`text-right text-sm font-medium ${s < 0 ? 'text-red-600' : ''}`}>
                        {s ? formatNumber(s.toFixed(2)) : ''}
                      </td>
                    )
                  })}
                  <td className={`text-right font-semibold ${saleTotal < 0 ? 'text-red-600' : ''}`}>{formatNumber(saleTotal.toFixed(2))}</td>
                  <td className="text-right font-semibold">{formatMoney(amount)}</td>
                  {SLOTS.map((s) => {
                    const auto = s.key === 'wholesale' && wsAuto[dr.id] !== undefined
                    return (
                      <td key={s.key} className="px-1 py-0.5">
                        <input
                          type="number" step="1" inputMode="decimal" placeholder="—" readOnly={auto}
                          title={auto ? 'Scattered sale × (retail rate − scattered rate)' : undefined}
                          className={`${cellClass(num(dash[dr.id]?.[s.key]) !== num(dashOriginal[dr.id]?.[s.key]))} w-28 ${auto ? 'bg-sky-50' : ''}`}
                          value={dash[dr.id]?.[s.key] ?? ''} onChange={(e) => onDash(dr.id, s.key, e.target.value)}
                        />
                      </td>
                    )
                  })}
                  <td className="text-right font-medium text-slate-700">
                    {num(dash[dr.id]?.amount) ? formatMoney(fbr(dr.id)) : ''}
                  </td>
                </tr>
                {g.end && (
                  <SubtotalRow label={`${g.label} total sale`} cols={cols} trail={5}
                    value={(k) => g.members.reduce((t, d) => t + sale(d.id, k), 0)}
                    amount={g.members.reduce((t, d) => t + (dayAmount[d.id] ?? 0), 0)} />
                )}
              </Fragment>
            )
          })}
        </tbody>
        <tfoot>
          {([['issued', 'Total issuance'], ['returned', 'Total return']] as const).map(([k, label], i) => (
            <tr key={k} className={`bg-slate-50 font-medium ${i === 0 ? 'border-t-2 border-slate-300' : ''}`}>
              <td className="py-1.5 px-3 sticky left-0 z-10 bg-slate-50 whitespace-nowrap">{label}</td>
              {cols.map((c) => (
                <td key={c.key} className="text-right px-3">{colTotal[k][c.key] ? formatNumber(colTotal[k][c.key].toFixed(2)) : ''}</td>
              ))}
              <td className="text-right px-3">{formatNumber(totals[k].toFixed(2))}</td>
              <td colSpan={6} />
            </tr>
          ))}
          {totals.scattered > 0 && (
            <tr className="bg-slate-50 text-slate-600">
              <td className="py-1.5 px-3 sticky left-0 z-10 bg-slate-50 whitespace-nowrap">of which scattered W/S</td>
              {cols.map((c) => (
                <td key={c.key} className="text-right px-3">{colTotal.scattered[c.key] ? formatNumber(colTotal.scattered[c.key].toFixed(2)) : ''}</td>
              ))}
              <td className="text-right px-3">{formatNumber(totals.scattered.toFixed(2))}</td>
              <td colSpan={6} />
            </tr>
          )}
          <tr className="font-semibold bg-slate-100">
            <td className="py-2 px-3 sticky left-0 z-10 bg-slate-100 whitespace-nowrap">Total sale</td>
            {cols.map((c) => (
              <td key={c.key} className="text-right px-3">{formatNumber((colTotal.sale[c.key] ?? 0).toFixed(2))}</td>
            ))}
            <td className="text-right px-3">{formatNumber(totals.sale.toFixed(2))}</td>
            <td className="text-right px-3">{formatMoney(totals.amount)}</td>
            {SLOTS.map((s) => (
              <td key={s.key} className="text-right px-3">{slotTotals[s.key] ? formatMoney(slotTotals[s.key]) : ''}</td>
            ))}
            <td className="text-right px-3">{slotTotals.amount ? formatMoney(fbrTotal) : ''}</td>
          </tr>
        </tfoot>
      </table>
    </div>
  )
}

/**
 * Madam adjustment (Hamza, 23 Dec 2026): each DR's Banam for the day in M, by brand. Invoiced in
 * BIZOM but the stock stays in the godown, so Company = Actual + Banam. The amount fills the DR
 * Cash Settlement's Banam FMC / NC; the godown sheet shows it as Madam pending. Not on the
 * Closing DSR: it is already inside the salesman's sale (Hamza, 24 Dec 2026). No stock, revenue or commission change.
 */
function AdjustmentTable({ data, cols, adj, original, price, dayAmount, dayM, onChange }: {
  data: DayResponse
  cols: Column[]
  adj: AdjGrid
  original: AdjGrid
  price: (dr: DR, bucket: Bucket, key: string) => number
  dayAmount: Record<string, number>
  dayM: Record<string, number>
  onChange: (drId: number, key: string, value: string) => void
}) {
  const rowM = (dr: DR) => cols.reduce((s, c) => s + num(adj[dr.id]?.[c.key]), 0)
  const rowRs = (dr: DR, sec?: Section) => cols.filter((c) => !sec || c.section === sec)
    .reduce((s, c) => s + num(adj[dr.id]?.[c.key]) * price(dr, 'RETAIL', c.key), 0)
  const tot = (f: (dr: DR) => number) => data.drs.reduce((s, dr) => s + f(dr), 0)
  const colTotal = (key: string) => data.drs.reduce((s, dr) => s + num(adj[dr.id]?.[key]), 0)
  const m2 = (v: number) => (Math.abs(v) < 0.0005 ? '' : formatNumber(v.toFixed(2)))
  const rs = (v: number) => (Math.abs(v) < 0.5 ? '' : formatMoney(v))
  // Hamza, 24 Dec 2026: the adjustment's total for the day and for the month, cigarettes and Velo.
  const sectionOf = Object.fromEntries(data.columns.map((c) => [c.key, c.section]))
  const today = { FMC: { m: 0, rs: 0 }, NC: { m: 0, rs: 0 }, wasM: 0, wasRs: 0 }
  for (const dr of data.drs) {
    for (const c of data.columns) {
      const v = num(adj[dr.id]?.[c.key])
      if (!v) continue
      const amount = v * price(dr, 'RETAIL', c.key)
      if (v < 0) { today.wasM -= v; today.wasRs -= amount; continue }
      const sec = c.section === 'NC' ? 'NC' : 'FMC'
      today[sec].m += v
      today[sec].rs += amount
    }
  }
  const month = data.adjustment_month
  const before = { FMC: 0, NC: 0, was: 0 }
  for (const [k, v] of Object.entries(month?.m ?? {})) {
    const n = Number(v)
    if (n < 0) before.was -= n
    else before[sectionOf[k] === 'NC' ? 'NC' : 'FMC'] += n
  }
  const box = (title: string, fmcM: number, fmcRs: number, ncM: number, ncRs: number, wasM: number, wasRs: number) => (
    <div className="card p-3 min-w-[20rem]">
      <div className="text-sm font-bold text-slate-700 mb-1">{title}</div>
      <table className="text-sm w-full">
        <thead><tr className="text-slate-500"><th className="text-left font-medium" /><th className="text-right font-medium">M</th><th className="text-right font-medium">Rs</th></tr></thead>
        <tbody className="font-semibold">
          <tr><td>Banam FMC</td><td className="text-right">{m2(fmcM) || '0'}</td><td className="text-right">{rs(fmcRs) || '0'}</td></tr>
          <tr><td>Banam NC</td><td className="text-right">{m2(ncM) || '0'}</td><td className="text-right">{rs(ncRs) || '0'}</td></tr>
          <tr className="border-t"><td>Total Banam</td><td className="text-right">{m2(fmcM + ncM) || '0'}</td><td className="text-right">{rs(fmcRs + ncRs) || '0'}</td></tr>
          <tr className="text-rose-700"><td>Wasooli</td><td className="text-right">{m2(wasM) || '0'}</td><td className="text-right">{rs(wasRs) || '0'}</td></tr>
        </tbody>
      </table>
    </div>
  )
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-3">
        {box(`Today (${data.date})`, today.FMC.m, today.FMC.rs, today.NC.m, today.NC.rs, today.wasM, today.wasRs)}
        {box(`This month (1st to ${data.date.slice(8)})`, before.FMC + today.FMC.m, num(month?.fmc) + today.FMC.rs,
          before.NC + today.NC.m, num(month?.nc) + today.NC.rs, before.was + today.wasM, num(month?.wasooli) + today.wasRs)}
      </div>
      <p className="text-sm text-slate-600 max-w-4xl">
        Type each DR&rsquo;s <b>Madam Banam</b> in M (invoiced in BIZOM, stock stays in the godown); <b>Wasooli</b> (sold
        without a BIZOM invoice) as a minus. Company = Actual + Banam &minus; Wasooli.
        The Banam amount fills the DR Cash Settlement (Banam FMC / NC); the godown sheet shows it as Madam pending.
        It is not added to the Closing DSR: it is already inside the salesman&rsquo;s sale (Hamza, 24 Dec). Stock and commission follow the actual sale only.
      </p>
      <div className="card sale-grid overflow-auto max-h-[calc(100vh-16rem)]">
        <table className="data-table">
          <thead className="sticky top-0 z-20 bg-white shadow-[0_1px_0_0_rgb(226,232,240)]">
            <GroupHeader cols={cols} lead={1} trail={7} />
            <tr>
              <th className="sticky left-0 z-30 bg-white">DR</th>
              {cols.map((c) => <th key={c.key} className="text-right">{c.label}</th>)}
              <th className="text-right">Banam M</th>
              <th className="text-right">Banam FMC Rs</th>
              <th className="text-right">Banam NC Rs</th>
              <th className="text-right">Actual M</th>
              <th className="text-right">Company M</th>
              <th className="text-right">Actual Rs</th>
              <th className="text-right">Company Rs</th>
            </tr>
          </thead>
          <tbody>
            {data.drs.map((dr, di) => (
              <tr key={dr.id}>
                <td className="sticky left-0 z-10 bg-white whitespace-nowrap"><DRCell dr={dr} /></td>
                {cols.map((c, ci) => (
                  <td key={c.key} className="px-1 py-1">
                    <input
                      type="number" step="0.01" inputMode="decimal"
                      className={cellClass(num(adj[dr.id]?.[c.key]) !== num(original[dr.id]?.[c.key]))}
                      value={adj[dr.id]?.[c.key] ?? ''} placeholder="0" data-gcell={`${di}|${ci}`}
                      onFocus={(e) => e.currentTarget.select()}
                      onKeyDown={(e) => moveGridFocus(e, di, ci, cols.length, data.drs.length)}
                      onChange={(e) => onChange(dr.id, c.key, e.target.value)}
                    />
                  </td>
                ))}
                <td className="text-right font-medium">{m2(rowM(dr))}</td>
                <td className="text-right">{rs(rowRs(dr, 'FMC'))}</td>
                <td className="text-right">{rs(rowRs(dr, 'NC'))}</td>
                <td className="text-right">{m2(dayM[dr.id] ?? 0)}</td>
                <td className="text-right font-medium">{m2((dayM[dr.id] ?? 0) + rowM(dr))}</td>
                <td className="text-right">{rs(dayAmount[dr.id] ?? 0)}</td>
                <td className="text-right font-medium">{rs((dayAmount[dr.id] ?? 0) + rowRs(dr))}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr className="font-semibold bg-slate-50">
              <td className="py-2 px-3 sticky left-0 z-10 bg-slate-50">Total</td>
              {cols.map((c) => <td key={c.key} className="text-right px-3">{m2(colTotal(c.key))}</td>)}
              <td className="text-right px-3">{m2(tot(rowM))}</td>
              <td className="text-right px-3">{rs(tot((dr) => rowRs(dr, 'FMC')))}</td>
              <td className="text-right px-3">{rs(tot((dr) => rowRs(dr, 'NC')))}</td>
              <td className="text-right px-3">{m2(tot((dr) => dayM[dr.id] ?? 0))}</td>
              <td className="text-right px-3">{m2(tot((dr) => (dayM[dr.id] ?? 0) + rowM(dr)))}</td>
              <td className="text-right px-3">{rs(tot((dr) => dayAmount[dr.id] ?? 0))}</td>
              <td className="text-right px-3">{rs(tot((dr) => (dayAmount[dr.id] ?? 0) + rowRs(dr)))}</td>
            </tr>
            <tr className="font-semibold bg-amber-50">
              <td className="py-2 px-3 sticky left-0 z-10 bg-amber-50 whitespace-nowrap">Month to date</td>
              {cols.map((c) => <td key={c.key} className="text-right px-3">{m2(num(month?.m?.[c.key]) + colTotal(c.key))}</td>)}
              <td className="text-right px-3">{m2(cols.reduce((t, c) => t + num(month?.m?.[c.key]) + colTotal(c.key), 0))}</td>
              <td colSpan={6} />
            </tr>
          </tfoot>
        </table>
      </div>
    </div>
  )
}

function BucketTable({ data, cols, bucket, grid, original, price, colByChannel, onChange, stock }: {
  stock: Record<string, GodownCell> | null
  data: DayResponse
  colByChannel: Record<string, Record<string, number>>
  cols: Column[]
  bucket: Bucket
  grid: Grid
  original: Grid
  price: (dr: DR, bucket: Bucket, key: string) => number
  onChange: (drId: number, key: string, value: string) => void
}) {
  const columnTotals = Object.fromEntries(cols.map((c) => [
    c.key, data.drs.reduce((sum, dr) => sum + num(grid[dr.id]?.[bucket]?.[c.key]), 0),
  ]))
  const grandTotal = Object.values(columnTotals).reduce((a, b) => a + b, 0)
  const grandAmount = data.drs.reduce(
    (s, dr) => s + cols.reduce((t, c) => t + num(grid[dr.id]?.[bucket]?.[c.key]) * price(dr, bucket, c.key), 0), 0)
  return (
    <div className="card sale-grid overflow-auto max-h-[calc(100vh-14rem)]">
      <table className="data-table">
        <thead className="sticky top-0 z-20 bg-white shadow-[0_1px_0_0_rgb(226,232,240)]">
          <GroupHeader cols={cols} lead={1} trail={2} />
          <tr>
            <th className="sticky left-0 z-30 bg-white">DR</th>
            {cols.map((c) => <th key={c.key} className="text-right">{c.label}</th>)}
            <th className="text-right">Total M</th>
            <th className="text-right">Amount Rs</th>
          </tr>
        </thead>
        <tbody>
          <ChannelTotals data={data} cols={cols} colByChannel={colByChannel} trail={2} />
          <StockOutersRow cols={cols} cells={stock} trail={2} />
          {data.drs.map((dr, di) => {
            const row = grid[dr.id]?.[bucket] ?? {}
            const g = groupEdge(data.drs, di)
            const rowTotal = cols.reduce((sum, c) => sum + num(row[c.key]), 0)
            const amount = cols.reduce((sum, c) => sum + num(row[c.key]) * price(dr, bucket, c.key), 0)
            return (
              <Fragment key={dr.id}>
              {g.start && <GroupRow label={`${g.label} salesmen`} span={cols.length + 3} />}
              <tr>
                <td className="sticky left-0 z-10 bg-white whitespace-nowrap"><DRCell dr={dr} /></td>
                {cols.map((c, ci) => {
                  const changed = num(row[c.key]) !== num(original[dr.id]?.[bucket]?.[c.key])
                  return (
                    <td key={c.key} className="px-1 py-1">
                      <input
                        type="number" step="0.01" inputMode="decimal"
                        className={cellClass(changed)} value={row[c.key] ?? ''} placeholder="0"
                        data-gcell={`${di}|${ci}`}
                        onFocus={(e) => e.currentTarget.select()}
                        onKeyDown={(e) => moveGridFocus(e, di, ci, cols.length, data.drs.length)}
                        onChange={(e) => onChange(dr.id, c.key, e.target.value)}
                      />
                    </td>
                  )
                })}
                <td className="text-right font-medium">{formatNumber(rowTotal.toFixed(2))}</td>
                <td className="text-right">{formatMoney(amount)}</td>
              </tr>
              {g.end && (
                <SubtotalRow label={`${g.label} total`} cols={cols} trail={0}
                  value={(k) => g.members.reduce((t, d) => t + num(grid[d.id]?.[bucket]?.[k]), 0)}
                  amount={g.members.reduce((t, d) => t + cols.reduce((s2, c) => s2 + num(grid[d.id]?.[bucket]?.[c.key]) * price(d, bucket, c.key), 0), 0)} />
              )}
              </Fragment>
            )
          })}
        </tbody>
        <tfoot>
          <tr className="font-semibold bg-slate-50">
            <td className="py-2 px-3 sticky left-0 z-10 bg-slate-50">Total</td>
            {cols.map((c) => (
              <td key={c.key} className="text-right px-3">{formatNumber(columnTotals[c.key].toFixed(2))}</td>
            ))}
            <td className="text-right px-3">{formatNumber(grandTotal.toFixed(2))}</td>
            <td className="text-right px-3">{formatMoney(grandAmount)}</td>
          </tr>
        </tfoot>
      </table>
    </div>
  )
}


type GodownCell = Record<string, string> & { channels?: Record<string, string> }

// Outers / blisters per M come from the server (godown sheet cells.packs_per_m): cigarettes 5 outers
// (10 packs of 20); Velo 10 blisters (5 cans of 20 pouches), Nano 13.33 (5 cans of 15 pouches).
const packsPerM = (cells: Record<string, GodownCell> | null, col: Column) =>
  Number(cells?.[col.key]?.packs_per_m || (col.section === 'FMC' ? 5 : 10))

/** Godown stock in outers (cigarettes) and blisters (Velo), under the brand names (Kamran / Hamza, Dec 2026). */
function StockOutersRow({ cols, cells, trail }: { cols: Column[]; cells: Record<string, GodownCell> | null; trail: number }) {
  if (!cells) return null
  return (
    <tr className="bg-amber-50 text-xs">
      <th className="sticky left-0 z-30 bg-amber-50 text-left font-medium text-amber-900">Godown stock (outers / blisters)</th>
      {cols.map((c) => {
        const m = Number(cells[c.key]?.closing ?? 0)
        return (
          <th key={c.key} className="bg-amber-50 text-right font-normal text-amber-900">
            {Math.abs(m) >= 0.0005 ? (m * packsPerM(cells, c)).toLocaleString('en-PK', { maximumFractionDigits: 1 }) : ''}
          </th>
        )
      })}
      {Array.from({ length: trail }).map((_, i) => <th key={i} className="bg-amber-50" />)}
    </tr>
  )
}

/**
 * BIZOM closing DSR for the day (team request 11 Dec 2026), in the rows of the
 * distributor's "Closing DSR" sheet, from saved sales and the godown sheet.
 * Hamza (17 Dec 2026): it is the file given to PTC and must match BIZOM, so he can
 * correct figures here (a salesman's BF 10 entered as PM 10), and Music Edition packs
 * get their own columns (merged in the Sale File, same rate). Corrections change the
 * DSR only, and carry into its next-day opening; not the Sale File, stock or accounts.
 */
type DsrColumn = Column & { base?: string; bizom_name?: string }
type DsrCell = Record<string, string> & { dsr_corrections?: Record<string, string>; on_hand?: string }
const DSR_SALE_ROWS = ['DD', 'VDD', 'WS', 'MANDI', 'VWS', 'SHOP']

function ClosingDSR({ date, cols, refreshKey, colByChannel, unsaved }: {
  date: string; cols: Column[]; refreshKey: string; colByChannel: Record<string, Record<string, number>>; unsaved: number
}) {
  const [cells, setCells] = useState<Record<string, DsrCell> | null>(null)
  const [dsrCols, setDsrCols] = useState<DsrColumn[] | null>(null)
  const [bizomOrder, setBizomOrder] = useState<{ label: string; key: string | null }[]>([])
  const [error, setError] = useState('')
  const [editing, setEditing] = useState(false)
  const [drafts, setDrafts] = useState<Record<string, Record<string, string>>>({})
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState('')
  // Hamza's closing on hand (22 Dec 2026): typed once, the DSR's next-day opening restarts from it.
  const [ohEditing, setOhEditing] = useState(false)
  const [ohDrafts, setOhDrafts] = useState<Record<string, string>>({})
  const apply = (data: { cells: Record<string, DsrCell>; dsr_columns?: DsrColumn[]; bizom_closing_order?: { label: string; key: string | null }[] }) => {
    setCells(data.cells)
    setDsrCols(data.dsr_columns ?? null)
    setBizomOrder(data.bizom_closing_order ?? [])
  }
  useEffect(() => {
    setError(''); setMessage(''); setEditing(false); setDrafts({}); setOhEditing(false); setOhDrafts({})
    api.get<{ cells: Record<string, DsrCell>; dsr_columns?: DsrColumn[]; bizom_closing_order?: { label: string; key: string | null }[] }>('godown-sheet/', { params: { date } })
      .then((res) => apply(res.data))
      .catch(() => setError('Could not load the closing figures.'))
  }, [date, refreshKey])
  if (error) return <div className="text-red-600 text-sm">{error}</div>
  if (!cells) return <div className="text-slate-500 text-sm">Loading...</div>
  const allCols: DsrColumn[] = dsrCols ?? cols
  const musicOf: Record<string, string[]> = {}
  for (const c of allCols) if (c.base) (musicOf[c.base] ??= []).push(c.key)
  // Channel-wise sale exactly as the Sale File shows it, including entries not saved yet (Hamza, 12 Dec 2026).
  const ch = (c: string, k: string) => colByChannel[k]?.[c] ?? 0
  const v = (c: string, k: string) => num(cells[c]?.[k])
  const received = (c: string) => v(c, 'PTC_RECEIVED') + v(c, 'po_received')
  // Figure before corrections, for each correctable row.
  // Manual receiving (Hamza, 30 Dec 2026): typed here only, so it starts from 0.
  const baseOf = (c: string, row: string) => (row === 'OPENING' ? v(c, 'dsr_opening') : row === 'RECEIVED' ? received(c)
    : row === 'MANUAL_IN' ? 0 : ch(c, row))
  const saved = (c: string, row: string) => num(cells[c]?.dsr_corrections?.[row])
  const delta = (c: string, row: string) => {
    const d = drafts[c]?.[row]
    return editing && d !== undefined ? (d.trim() === '' ? 0 : Number(d) - baseOf(c, row)) : saved(c, row)
  }
  const fig = (c: string, row: string) => baseOf(c, row) + delta(c, row)
  const totalSale = (c: string) => DSR_SALE_ROWS.reduce((s, k) => s + fig(c, k), 0)
  const section = Object.fromEntries(allCols.map((c) => [c.key, c.section]))
  const toPacks = (c: string, m: number) => m * Number(cells[c]?.packs_per_m || (section[c] === 'FMC' ? 5 : 10))
  // Hamza's own running book (12 Dec 2026): opening = yesterday's DSR closing; + PTC receiving and the
  // godown-sheet lines below; − channel-wise sale from the sale file; closing is then matched with the godown.
  const transfer = (c: string) => v(c, 'DEPOT_IN') + v(c, 'DEPOT_OUT') + v(c, 'other_transfers')
  // Kamran, 23 Dec 2026: D&D and short outers are godown-side, not on Hamza's DSR.
  const dsrClosing = (c: string) => fig(c, 'OPENING') + fig(c, 'RECEIVED') + fig(c, 'MANUAL_IN') + transfer(c) + v(c, 'FREE_STOCK') - totalSale(c)
  // The godown keeps Music Edition inside the normal flavour, so compare the two together.
  const isMusic = (c: string) => allCols.some((x) => x.key === c && x.base)
  const difference = (c: string) => (isMusic(c) ? NaN
    : dsrClosing(c) + (musicOf[c] ?? []).reduce((s, m) => s + dsrClosing(m), 0) - v(c, 'closing'))
  const hasOnHand = Object.values(cells).some((x) => x.on_hand !== undefined)
  const onHand = (c: string) => (ohEditing && ohDrafts[c] !== undefined ? num(ohDrafts[c]) : num(cells[c]?.on_hand))
  const showOnHand = hasOnHand || ohEditing
  const rows: { label: string; get?: (c: string) => number; edit?: string; strong?: boolean; outers?: boolean; tone?: 'diff'; onhand?: boolean }[] = [
    { label: 'Opening balance', get: (c) => fig(c, 'OPENING'), edit: 'OPENING', strong: true },
    { label: 'Received (PTC)', get: (c) => fig(c, 'RECEIVED'), edit: 'RECEIVED' },
    { label: 'Manual receiving', get: (c) => fig(c, 'MANUAL_IN'), edit: 'MANUAL_IN' },
    { label: 'DD sale total', get: (c) => fig(c, 'DD'), edit: 'DD' },
    { label: 'VDD sale total', get: (c) => fig(c, 'VDD'), edit: 'VDD' },
    { label: 'DD W/S total (urban scattered)', get: (c) => fig(c, 'WS'), edit: 'WS' },
    { label: 'Mandi', get: (c) => fig(c, 'MANDI'), edit: 'MANDI' },
    { label: 'VDD W/S total (rural scattered)', get: (c) => fig(c, 'VWS'), edit: 'VWS' },
    { label: 'Shop sale', get: (c) => fig(c, 'SHOP'), edit: 'SHOP' },
    { label: 'Transfer', get: transfer },
    { label: 'Total sale', get: totalSale, strong: true },
    { label: 'Free stock', get: (c) => v(c, 'FREE_STOCK') },
    { label: 'Closing balance', get: dsrClosing, strong: true },
    { label: 'Closing balance in outers', get: (c) => toPacks(c, dsrClosing(c)), strong: true, outers: true },
    ...(showOnHand ? [
      { label: 'Closing on hand (entered)', get: onHand, strong: true, onhand: true },
      { label: 'Difference (DSR − on hand)', get: (c: string) => dsrClosing(c) - onHand(c), tone: 'diff' as const },
    ] : []),
    { label: "Godown closing (Akhtar bhai's sheet)", get: (c) => (isMusic(c) ? NaN : v(c, 'closing')) },
    { label: 'Difference (DSR − godown)', get: difference, tone: 'diff' },
  ]
  const fmt = (n: number) => (Number.isNaN(n) || Math.abs(n) < 0.0005 ? '' : n.toLocaleString('en-PK', { maximumFractionDigits: 2 }))
  const sum = (xs: number[]) => xs.reduce((s, x) => s + (Number.isNaN(x) ? 0 : x), 0)
  // Cigarettes and Velo as separate tables (Kamran, 11 Dec 2026).
  const sections = [
    { key: 'FMC', title: 'Cigarettes (FMC)', cols: allCols.filter((c) => c.section === 'FMC') },
    { key: 'NC', title: 'Velo (NC)', cols: allCols.filter((c) => c.section === 'NC') },
  ]
  // Moving a sale between SKUs nets to zero; anything else changes the day's total against the Sale File.
  const net = (secCols: DsrColumn[], keys: string[]) => sum(secCols.flatMap((c) => keys.map((k) => delta(c.key, k))))
  const changes: Record<string, Record<string, string>> = {}
  for (const [c, byRow] of Object.entries(drafts)) {
    for (const [row, d] of Object.entries(byRow)) {
      const nd = d.trim() === '' ? 0 : Number(d) - baseOf(c, row)
      if (Number.isNaN(nd)) continue
      if (Math.abs(nd - saved(c, row)) >= 0.0005) (changes[c] ??= {})[row] = nd.toFixed(3)
    }
  }
  const changeCount = Object.values(changes).reduce((n, r) => n + Object.keys(r).length, 0)
  const corrected = allCols.reduce((n, c) => n + Object.keys(cells[c.key]?.dsr_corrections ?? {}).filter((r) => r !== 'MANUAL_IN').length, 0)

  async function save() {
    setSaving(true); setMessage(''); setError('')
    try {
      const res = await api.post('godown-sheet/dsr-corrections/', { date, values: changes })
      apply(res.data)
      setDrafts({}); setEditing(false)
      setMessage(`Saved ${changeCount} figure${changeCount > 1 ? 's' : ''}.`)
    } catch (err: any) {
      setError(err?.response?.data?.detail ?? 'Could not save the corrections.')
    } finally {
      setSaving(false)
    }
  }
  async function saveOnHand() {
    setSaving(true); setMessage(''); setError('')
    try {
      const values = Object.fromEntries(allCols.map((c) => [c.key, String(onHand(c.key) || 0)]))
      const res = await api.post('godown-sheet/dsr-on-hand/', { date, values })
      apply(res.data)
      setOhDrafts({}); setOhEditing(false)
      setMessage('Closing on hand saved: tomorrow\'s opening starts from it.')
    } catch (err: any) {
      setError(err?.response?.data?.detail ?? 'Could not save the closing on hand.')
    } finally {
      setSaving(false)
    }
  }
  const setDraft = (c: string, row: string, val: string) => setDrafts((d) => ({ ...d, [c]: { ...(d[c] ?? {}), [row]: val } }))

  return (
    <div className="space-y-4">
      {unsaved > 0 && (
        <div className="rounded-lg bg-amber-50 text-amber-800 text-sm px-3 py-2">
          {unsaved} change{unsaved > 1 ? 's' : ''} not saved yet: the sale rows include them, but the godown closing and
          tomorrow&rsquo;s opening will only count them once you press Save. Save them before correcting the DSR.
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2 no-print">
        {ohEditing ? (
          <>
            <button className="btn-primary" disabled={saving} onClick={saveOnHand}>{saving ? 'Saving...' : 'Save closing on hand'}</button>
            <button className="btn-secondary" onClick={() => { setOhEditing(false); setOhDrafts({}) }}>Cancel</button>
            <span className="text-xs text-slate-500">Type the day&rsquo;s closing on hand in M for every column (blank = 0).</span>
          </>
        ) : !editing ? (
          <>
            <button className="btn-secondary" disabled={unsaved > 0} onClick={() => { setEditing(true); setMessage('') }}>
              Edit Closing DSR
            </button>
            <button className="btn-secondary" disabled={unsaved > 0} onClick={() => { setOhEditing(true); setMessage('') }}>
              {hasOnHand ? 'Change closing on hand' : 'Enter closing on hand'}
            </button>
          </>
        ) : (
          <>
            <button className="btn-primary" disabled={!changeCount || saving} onClick={save}>
              {saving ? 'Saving...' : changeCount ? `Save ${changeCount} figure${changeCount > 1 ? 's' : ''}` : 'No changes'}
            </button>
            <button className="btn-secondary" onClick={() => { setEditing(false); setDrafts({}) }}>Cancel</button>
            <span className="text-xs text-slate-500">Type the correct figure (the Sale File figure stays as it is), or the day&rsquo;s manual receiving in M.</span>
          </>
        )}
        {corrected > 0 && !editing && <span className="text-xs text-amber-800">{corrected} figure{corrected > 1 ? 's' : ''} corrected on this day (shaded).</span>}
        {message && <span className="text-sm text-emerald-700">{message}</span>}
      </div>
      <DailyReview date={date} refreshKey={refreshKey}
        today={(sec, ch) => sum(allCols.filter((c) => c.section === sec).map((c) => fig(c.key, ch) + (ch === 'DD' ? fig(c.key, 'SHOP') : 0)))} />
      {sections.map((sec) => {
        const saleNet = net(sec.cols, DSR_SALE_ROWS)
        const otherNet = net(sec.cols, ['OPENING', 'RECEIVED'])
        return (
      <div key={sec.key} className="space-y-1">
      {(Math.abs(saleNet) >= 0.0005 || Math.abs(otherNet) >= 0.0005) && (
        <div className="rounded-lg bg-amber-50 text-amber-800 text-xs px-3 py-1.5">
          {sec.title}: corrections {Math.abs(saleNet) >= 0.0005 && <>change the total sale by {fmt(saleNet)} M</>}
          {Math.abs(saleNet) >= 0.0005 && Math.abs(otherNet) >= 0.0005 && ' and '}
          {Math.abs(otherNet) >= 0.0005 && <>change opening / received by {fmt(otherNet)} M</>}. Moving a figure from one SKU to
          another should add up to zero.
        </div>
      )}
      <div className="card overflow-auto max-h-[calc(100vh-14rem)]">
        <table className="data-table text-sm">
          <thead className="sticky top-0 z-20 bg-white shadow-[0_1px_0_0_rgb(226,232,240)]">
            <GroupHeader cols={sec.cols} lead={1} trail={1} />
            <tr>
              <th className="sticky left-0 z-30 bg-white">{sec.title} · {date}</th>
              {sec.cols.map((c) => <th key={c.key} className={`text-right ${c.base ? 'bg-violet-50' : ''}`}>{c.label}</th>)}
              <th className="text-right">Total</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (r.outers && sec.key === 'NC' ? { ...r, label: 'Closing balance in blisters' } : r)).map((r) => {
              const total = r.get ? sum(sec.cols.map((c) => r.get!(c.key) || 0)) : 0
              return (
                <tr key={r.label} className={r.strong ? 'bg-slate-50 font-semibold'
                  : r.tone === 'diff' && Math.abs(total) >= 0.0005 ? 'text-red-600 font-medium' : ''}>
                  <td className={`sticky left-0 z-10 whitespace-nowrap ${r.strong ? 'bg-slate-50' : 'bg-white'}`}>{r.label}</td>
                  {sec.cols.map((c) => {
                    const d = r.edit && r.edit !== 'MANUAL_IN' ? delta(c.key, r.edit) : 0
                    const shade = r.edit && Math.abs(d) >= 0.0005 ? 'bg-amber-100' : c.base ? 'bg-violet-50/50' : ''
                    const title = r.edit && Math.abs(d) >= 0.0005 ? `Before correction: ${fmt(baseOf(c.key, r.edit)) || '0'} (${d > 0 ? '+' : ''}${fmt(d)})` : undefined
                    return (
                      <td key={c.key} className={`text-right ${shade}`} title={title}>
                        {ohEditing && r.onhand ? (
                          <input type="number" step="0.001" min="0" inputMode="decimal"
                            className="w-20 rounded border border-sky-300 px-1 py-0.5 text-right text-sm"
                            value={ohDrafts[c.key] ?? (cells[c.key]?.on_hand && num(cells[c.key]?.on_hand) ? String(num(cells[c.key]?.on_hand)) : '')}
                            placeholder="0"
                            onFocus={(e) => e.currentTarget.select()}
                            onChange={(e) => setOhDrafts((d) => ({ ...d, [c.key]: e.target.value }))} />
                        ) : editing && r.edit ? (
                          <input type="number" step="0.01" inputMode="decimal"
                            className="w-20 rounded border border-slate-200 px-1 py-0.5 text-right text-sm"
                            value={drafts[c.key]?.[r.edit] ?? (Math.abs(fig(c.key, r.edit)) < 0.0005 ? '' : String(Number(fig(c.key, r.edit).toFixed(3))))}
                            placeholder="0"
                            onFocus={(e) => e.currentTarget.select()}
                            onChange={(e) => setDraft(c.key, r.edit!, e.target.value)} />
                        ) : (r.get ? fmt(r.get(c.key)) : '')}
                      </td>
                    )
                  })}
                  <td className="text-right font-medium">{fmt(total)}</td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
      </div>
        )
      })}
      {bizomOrder.length > 0 && <BizomClosing date={date} order={bizomOrder}
        closingM={(k) => (hasOnHand ? onHand(k) : dsrClosing(k))} outers={(k) => toPacks(k, hasOnHand ? onHand(k) : dsrClosing(k))}
        sectionOf={(k) => section[k]} />}
      <p className="text-xs text-slate-500">
        Hamza&rsquo;s running book: opening is yesterday&rsquo;s DSR closing; add PTC receiving, transfers and free stock
        from the Godown Sheet, less the channel-wise sale from the sale file (the Madam adjustment is already inside the salesmen&rsquo;s sale, so it is not added) (the same totals as
        the sale file) to get the closing. The last two rows match it with the godown closing on Akhtar bhai&rsquo;s sheet; a
        difference shows in red. Outers: 10 packs of 20, so 1 M = 5 outers. Velo blisters: 5 cans, so 1 M = 10 blisters
        (Nano 4mg / 6mg: 15 pouches a can, 1 blister = 0.075 M). <b>Edit Closing DSR</b> corrects figures for the file given to
        PTC (e.g. a BF 10 sale entered as PM 10), and moves Music Edition packs and CbPMO LEP (purple columns) out of their normal pack;
        corrected figures are shaded, with the figure before correction on hover. <b>Manual receiving</b> is typed the same way
        (Edit Closing DSR), in M: it adds to this DSR&rsquo;s closing and next-day opening only; Akhtar bhai enters his own on the godown sheet. <b>Enter closing on hand</b> records the
        day&rsquo;s actual closing; the next day&rsquo;s opening starts from it (earlier days&rsquo; entries no longer change it), and
        the BIZOM closing list uses it. Corrections change only this DSR and its
        next-day opening, not the Sale File, stock or accounts. The godown difference counts each flavour together with its
        Music Edition.
      </p>
    </div>
  )
}


interface ReviewRow { channel: string; target: string; ecd: string; mtd_before: string }
interface ReviewData { date: string; total_days: number; gone: number; sections: Record<string, ReviewRow[]> }
const REVIEW_LABEL: Record<string, string> = { DD: 'DD', VDD: 'VDD', WS: 'UWS', VWS: 'VWS', MANDI: 'Mandi' }

/**
 * Hamza's Daily Sales Review (16-22 Dec 2026), on top of the Closing DSR: month target and ECD per
 * day per channel (entered each month), MTD and SS Today from the Closing DSR itself (Sale File plus
 * corrections, unsaved entries included), working days without Sundays.
 */
function DailyReview({ date, refreshKey, today }: { date: string; refreshKey: string; today: (sec: string, ch: string) => number }) {
  const [data, setData] = useState<ReviewData | null>(null)
  const [editing, setEditing] = useState(false)
  const [drafts, setDrafts] = useState<Record<string, Record<string, { target?: string; ecd?: string }>>>({})
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    setErr(''); setEditing(false); setDrafts({})
    api.get<ReviewData>('godown-sheet/daily-review/', { params: { date } }).then((r) => setData(r.data))
      .catch(() => setErr('Could not load the Daily Sales Review.'))
  }, [date, refreshKey])
  if (!data) return err ? <div className="text-red-600 text-sm">{err}</div> : null
  const balanceDays = data.total_days - data.gone
  const f0 = (v: number) => (Number.isFinite(v) ? Math.round(v).toLocaleString('en-PK') : '')
  const pct = (v: number) => (Number.isFinite(v) ? `${Math.round(v * 100)}%` : '')
  const val = (sec: string, row: ReviewRow, k: 'target' | 'ecd') => drafts[sec]?.[row.channel]?.[k] ?? String(num(row[k]) || '')

  async function save() {
    setBusy(true); setErr('')
    try {
      const r = await api.post<ReviewData>('godown-sheet/daily-review/', { date, values: drafts })
      setData(r.data); setDrafts({}); setEditing(false)
    } catch (e: any) {
      setErr(e?.response?.data?.detail ?? (e?.response?.status === 403 ? 'Your login cannot set targets.' : 'Could not save.'))
    } finally { setBusy(false) }
  }

  // Laid out like Hamza's own sheet (21 Dec 2026): date bar, day count on the left, FMC above NC, his colours.
  const month = new Date(`${date}T00:00:00`).toLocaleDateString('en-GB', { month: 'short' }).toUpperCase()
  const cell = 'border border-slate-400 px-2 py-1 text-right'
  return (
    <div className="card p-3 space-y-3 overflow-auto">
      <div className="flex flex-wrap items-center gap-3 no-print">
        <h3 className="font-semibold">Daily Sales Review</h3>
        <div className="ml-auto flex items-center gap-2">
          {!editing ? <button className="btn-secondary" onClick={() => setEditing(true)}>Edit targets / ECD</button> : <>
            <button className="btn-primary" disabled={busy || !Object.keys(drafts).length} onClick={save}>{busy ? 'Saving...' : 'Save targets'}</button>
            <button className="btn-secondary" onClick={() => { setEditing(false); setDrafts({}) }}>Cancel</button>
          </>}
          {err && <span className="text-sm text-red-600">{err}</span>}
        </div>
      </div>
      <div className="flex gap-4 items-start min-w-[960px]">
        <table className="text-sm border-collapse mt-[7.5rem] shrink-0">
          <tbody>
            {([['Total Days', String(data.total_days)], ['Gone', String(data.gone)],
              ['PERCENTAGE', pct(data.gone / data.total_days)], ['Balance', String(balanceDays)]] as const).map(([k, v]) => (
              <tr key={k}><td className="border border-slate-400 px-2 py-1 font-bold">{k}</td><td className={`${cell} font-bold w-16`}>{v}</td></tr>
            ))}
          </tbody>
        </table>
        <div className="space-y-5 grow">
          {(['FMC', 'NC'] as const).map((sec) => {
            const rows = data.sections[sec] ?? []
            const calc = rows.map((r) => {
              const target = num(val(sec, r, 'target')); const ecd = num(val(sec, r, 'ecd'))
              const ss = today(sec, r.channel); const mtd = num(r.mtd_before) + ss
              // No target entered for the channel: leave balance and RRR blank rather than negative.
              const balance = target ? target - mtd : NaN; const rrr = target && balanceDays > 0 ? balance / balanceDays : NaN
              return { r, target, ecd, perDay: target / data.total_days, mtd, balance, rrr, ss }
            })
            const t = calc.reduce((a, c) => ({ target: a.target + c.target, ecd: a.ecd + c.ecd, perDay: a.perDay + c.perDay, mtd: a.mtd + c.mtd, balance: a.balance + (Number.isFinite(c.balance) ? c.balance : 0), rrr: a.rrr + (Number.isFinite(c.rrr) ? c.rrr : 0), ss: a.ss + c.ss }),
              { target: 0, ecd: 0, perDay: 0, mtd: 0, balance: 0, rrr: 0, ss: 0 })
            if (!t.target) { t.balance = NaN; t.rrr = NaN }
            const input = (r: ReviewRow, k: 'target' | 'ecd') => (
              <input type="number" className="w-20 rounded border border-slate-300 px-1 py-0.5 text-right text-sm" value={val(sec, r, k)}
                onChange={(e) => setDrafts((d) => ({ ...d, [sec]: { ...(d[sec] ?? {}), [r.channel]: { ...(d[sec]?.[r.channel] ?? {}), [k]: e.target.value } } }))} />
            )
            const vs = (ss: number, rrr: number) => (rrr > 0 ? pct(ss / rrr) : '')
            return (
              <table key={sec} className="text-sm border-collapse w-full">
                <thead>
                  {sec === 'FMC' && (
                    <tr><th colSpan={9} className="border border-slate-400 bg-amber-400 py-1 font-bold">
                      {new Date(`${date}T00:00:00`).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })}
                    </th></tr>
                  )}
                  <tr><th colSpan={9} className="border border-slate-400 bg-slate-200 py-1 font-bold">FMC &amp; NC Sales Daily Sales Review {sec} &ndash; SGD Local</th></tr>
                  <tr className="font-bold">
                    <th className="border border-slate-400 px-2 py-1">Channel</th>
                    <th className="border border-slate-400 px-2 py-1">ECD Per Day</th>
                    <th className="border border-slate-400 px-2 py-1">Target {month}</th>
                    <th className="border border-slate-400 px-2 py-1">Target Per Day Start of Month</th>
                    <th className="border border-slate-400 px-2 py-1">MTD</th>
                    <th className="border border-slate-400 px-2 py-1">Balance Target</th>
                    <th className="border border-slate-400 px-2 py-1">RRR For Balance Days</th>
                    <th className="border border-slate-400 px-2 py-1">SS Today</th>
                    <th className="border border-slate-400 px-2 py-1">+/- vs. RRR</th>
                  </tr>
                </thead>
                <tbody>
                  {calc.map((c) => (
                    <tr key={c.r.channel}>
                      <td className="border border-slate-400 px-2 py-1 text-center font-bold">{REVIEW_LABEL[c.r.channel] ?? c.r.channel}</td>
                      <td className={`${cell} bg-orange-50`}>{editing ? input(c.r, 'ecd') : f0(c.ecd)}</td>
                      <td className={`${cell} bg-orange-50 font-bold text-red-800`}>{editing ? input(c.r, 'target') : f0(c.target)}</td>
                      <td className={`${cell} bg-orange-200`}>{c.target ? f0(c.perDay) : ''}</td>
                      <td className={cell}>{f0(c.mtd)}</td>
                      <td className={`${cell} bg-amber-400 font-bold text-red-800`}>{f0(c.balance)}</td>
                      <td className={`${cell} bg-rose-200`}>{f0(c.rrr)}</td>
                      <td className={`${cell} bg-orange-200`}>{f0(c.ss)}</td>
                      <td className={cell}>{vs(c.ss, c.rrr)}</td>
                    </tr>
                  ))}
                  <tr className="font-bold">
                    <td className="border border-slate-400 px-2 py-1 text-center">Total SS</td>
                    <td className={`${cell} bg-orange-50`}>{f0(t.ecd)}</td>
                    <td className={`${cell} bg-orange-50 text-red-800`}>{f0(t.target)}</td>
                    <td className={`${cell} bg-orange-200`}>{f0(t.perDay)}</td>
                    <td className={cell}>{f0(t.mtd)}</td>
                    <td className={`${cell} bg-amber-400 text-red-800`}>{f0(t.balance)}</td>
                    <td className={`${cell} bg-rose-200`}>{f0(t.rrr)}</td>
                    <td className={`${cell} bg-rose-200`}>{f0(t.ss)}</td>
                    <td className={cell}>{vs(t.ss, t.rrr)}</td>
                  </tr>
                </tbody>
              </table>
            )
          })}
        </div>
      </div>
      <p className="text-xs text-slate-500 no-print">
        In M. MTD and SS Today are this Closing DSR&rsquo;s channel-wise sale (Sale File and corrections).
        Working days leave out Sundays; Gone counts today. Target per day = target &divide; total days; balance target = target
        &minus; MTD; RRR = balance target &divide; balance days; +/− = SS Today &divide; RRR. Shop sale counts in DD.
      </p>
    </div>
  )
}

/**
 * Closing on hand in the order BIZOM asks for it (Hamza, 22 Dec 2026), from this Closing DSR, so it
 * can be read off while doing the BIZOM closing. Outers for cigarettes, blisters for Velo.
 */
function BizomClosing({ date, order, closingM, outers, sectionOf }: {
  date: string; order: { label: string; key: string | null }[]; closingM: (k: string) => number; outers: (k: string) => number
  sectionOf: (k: string) => string | undefined
}) {
  // Hamza, 23 Dec 2026: FMC and NC totals, to match with the BIZOM report.
  const keys = order.flatMap((o) => (o.key ? [o.key] : []))
  const totals = (['FMC', 'NC'] as const).map((sec) => {
    const ks = keys.filter((k) => sectionOf(k) === sec)
    return { sec, m: ks.reduce((t, k) => t + closingM(k), 0), outers: ks.reduce((t, k) => t + outers(k), 0) }
  })
  const fmt = (n: number) => (Math.abs(n) < 0.0005 ? '0' : n.toLocaleString('en-PK', { maximumFractionDigits: 2 }))
  const missing = order.filter((o) => !o.key).map((o) => o.label)
  return (
    <div className="card p-3 space-y-2 max-w-xl">
      <div className="flex items-center gap-2">
        <h3 className="font-semibold">BIZOM closing on hand · {date}</h3>
        <ExcelButton filename={`BIZOM closing ${date}`} className="btn-secondary ml-auto no-print" />
      </div>
      <table className="data-table text-sm">
        <thead><tr><th>#</th><th>SKU (BIZOM order)</th><th className="text-right">Outers / blisters</th><th className="text-right">M</th></tr></thead>
        <tbody>
          {order.map((o, i) => (
            <tr key={i} className={o.key ? '' : 'text-slate-400'}>
              <td>{i + 1}</td>
              <td>{o.label}</td>
              <td className="text-right font-medium">{o.key ? fmt(outers(o.key)) : '—'}</td>
              <td className="text-right">{o.key ? fmt(closingM(o.key)) : ''}</td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          {totals.map((t) => (
            <tr key={t.sec} className="font-semibold bg-slate-50">
              <td />
              <td>Total {t.sec === 'FMC' ? 'FMC (cigarettes)' : 'NC (Velo)'}</td>
              <td className="text-right">{fmt(t.outers)}</td>
              <td className="text-right">{t.m.toLocaleString('en-PK', { minimumFractionDigits: 3, maximumFractionDigits: 3 })}</td>
            </tr>
          ))}
        </tfoot>
      </table>
      {missing.length > 0 && (
        <p className="text-xs text-slate-500">Not in the Closing DSR yet: {missing.join(', ')}.</p>
      )}
    </div>
  )
}
