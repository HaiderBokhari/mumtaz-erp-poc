import { useEffect, useMemo, useState, type KeyboardEvent } from 'react'
import api from '../api/client'
import ExcelButton from '../components/ExcelButton'

interface Column { key: string; label: string; section: string; group: string }
interface Kind { key: string; label: string; sign: number; reason: boolean }
type Cell = Record<string, string> & { channels?: Record<string, string> }

interface SheetResponse {
  date: string
  warehouse: string
  columns: Column[]
  cells: Record<string, Cell>
  kinds: Kind[]
  saved?: { rows_changed: number }
}

type Line =
  | { type: 'auto'; key: string; label: string; sign?: '+' | '−' | '±'; hideIfZero?: boolean }
  | { type: 'input'; kind: string; label: string; sign: '+' | '−' | '±' }
  | { type: 'count'; label: string }
  | { type: 'total'; key: string; label: string; tone?: 'diff' }
  | { type: 'heading'; label: string }

// Kamran's godown sheet, top to bottom (team requests 3 and 11 Dec 2026).
const LINES: Line[] = [
  { type: 'input', kind: 'PTC_RECEIVED', label: 'Received from PTC', sign: '+' },
  { type: 'auto', key: 'po_received', label: 'Received on purchase orders', sign: '+', hideIfZero: true },
  { type: 'input', kind: 'FREE_STOCK', label: 'Free / scheme stock', sign: '+' },
  { type: 'input', kind: 'DEPOT_IN', label: 'Depot transfer in', sign: '+' },
  { type: 'input', kind: 'DEPOT_OUT', label: 'Depot transfer out', sign: '−' },
  { type: 'auto', key: 'other_transfers', label: 'Other transfers', sign: '±', hideIfZero: true },
  { type: 'auto', key: 'issued', label: 'Issued to DRs', sign: '−' },
  { type: 'auto', key: 'returned', label: 'Returned by DRs', sign: '+' },
  { type: 'auto', key: 'wholesale', label: 'Wholesale (mandi device)', sign: '−' },
  { type: 'auto', key: 'direct_sales', label: 'Sales entered without issuance', sign: '−', hideIfZero: true },
  { type: 'auto', key: 'rtf', label: "RTF's", sign: '−' },
  { type: 'auto', key: 'shop_sale', label: 'Shop sale', sign: '−' },
  { type: 'input', kind: 'DND', label: 'D&D', sign: '−' },
  { type: 'input', kind: 'MISSING_CBC', label: 'Missing stock from CBC', sign: '−' },
  { type: 'input', kind: 'SWAP', label: 'Swap', sign: '±' },
  { type: 'auto', key: 'other_adjustments', label: 'Other adjustments', sign: '±', hideIfZero: true },
  { type: 'total', key: 'system_closing', label: 'Closing in M (system)' },
  { type: 'count', label: 'Physical count (actual on hand)' },
  { type: 'total', key: 'difference', label: 'Difference (count − system)', tone: 'diff' },
  { type: 'heading', label: 'Reasons for the difference' },
  { type: 'input', kind: 'TSM_ISSUE', label: 'Issued to TSM', sign: '−' },
  { type: 'input', kind: 'STOLEN', label: 'Stolen', sign: '−' },
  { type: 'input', kind: 'COUNT_CORRECTION', label: 'Count correction', sign: '±' },
  { type: 'input', kind: 'OTHER', label: 'Other (write the reason)', sign: '±' },
  { type: 'total', key: 'unexplained', label: 'Still unexplained', tone: 'diff' },
  { type: 'total', key: 'closing', label: 'Closing balance' },
  // Kamran, 11 Dec 2026: mandi sold physically less mandi entered in BIZOM; a memo, not in the closing.
  { type: 'heading', label: 'Mandi pending (sold − BIZOM), not in closing' },
  { type: 'auto', key: 'mandi_pending_day', label: 'Pending today', sign: '±' },
  { type: 'auto', key: 'mandi_pending', label: 'Pending balance', sign: '±' },
]
const INPUT_KINDS = LINES.flatMap((l) => (l.type === 'input' ? [l.kind] : []))
const NOTE_KINDS: Record<string, string> = {
  DEPOT_IN: 'From which depot?', DEPOT_OUT: 'To which depot?', OTHER: 'Reason', SWAP: 'Swapped with',
}

const num = (v: string | undefined) => Number(v || 0)
const show = (v: number) => (Math.abs(v) < 0.0005 ? '' : v.toLocaleString('en-PK', { maximumFractionDigits: 2 }))
const today = () => new Date().toISOString().slice(0, 10)

/** Value shown in an input: one-way lines are typed as positive numbers. */
function shown(stored: string | undefined, sign: string) {
  const n = num(stored)
  if (!n) return ''
  return String(sign === '±' ? n : Math.abs(n))
}

export default function GodownSheetPage() {
  const [date, setDate] = useState(today())
  const [data, setData] = useState<SheetResponse | null>(null)
  const [edits, setEdits] = useState<Record<string, Record<string, string>>>({})
  const [counts, setCounts] = useState<Record<string, string>>({})
  const [notes, setNotes] = useState<Record<string, string>>({})
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const [section, setSection] = useState<'FMC' | 'NC'>('FMC')

  function load(res: SheetResponse) {
    setData(res)
    setEdits({})
    setCounts(Object.fromEntries(Object.entries(res.cells).filter(([, c]) => c.count !== undefined)
      .map(([k, c]) => [k, String(Number(c.count))])))
  }

  useEffect(() => {
    setMessage('')
    setError('')
    api.get<SheetResponse>('godown-sheet/', { params: { date } }).then((res) => load(res.data))
      .catch((err) => setError(err?.response?.status === 403 ? 'Your login cannot open the godown sheet.' : 'Could not load.'))
  }, [date])

  const original = useMemo(() => Object.fromEntries(Object.entries(data?.cells ?? {})
    .map(([k, c]) => [k, c.count !== undefined ? String(Number(c.count)) : ''])), [data])

  const changeCount = Object.values(edits).reduce((n, kinds) => n + Object.keys(kinds).length, 0)
    + Object.keys(counts).filter((k) => (counts[k] ?? '') !== (original[k] ?? '')).length

  async function save() {
    if (!data) return
    setSaving(true)
    setMessage('')
    setError('')
    const countChanges = Object.fromEntries(Object.keys({ ...counts, ...original })
      .filter((k) => (counts[k] ?? '') !== (original[k] ?? '')).map((k) => [k, counts[k] ?? '']))
    try {
      const res = await api.post<SheetResponse>('godown-sheet/', { date, values: edits, counts: countChanges, notes })
      load(res.data)
      setMessage(`Saved: ${res.data.saved?.rows_changed ?? 0} line(s) posted to stock and accounts.`)
    } catch (err: any) {
      setError(err?.response?.data?.detail ?? (err?.response?.status === 403 ? 'Your login can view but not change the godown sheet.' : 'Could not save.'))
    } finally {
      setSaving(false)
    }
  }

  if (!data) return <div className="text-slate-500">{error || 'Loading...'}</div>

  // Cigarettes and Velo on separate sheets (Kamran, 11 Dec 2026).
  const cols = data.columns.filter((c) => c.section === section)
  // Live figures: the saved cell plus what has been typed but not saved yet.
  const kindValue = (col: string, kind: string, sign: string) => {
    const typed = edits[col]?.[kind]
    if (typed === undefined) return num(data.cells[col]?.[kind])
    const n = num(typed)
    return sign === '−' ? -Math.abs(n) : sign === '+' ? Math.abs(n) : n
  }
  const live = (col: string) => {
    const c = data.cells[col] ?? {}
    const savedNonReason = INPUT_KINDS.filter((k) => !data.kinds.find((x) => x.key === k)?.reason)
    const sign = (k: string) => (LINES.find((l) => l.type === 'input' && l.kind === k) as { sign: string }).sign
    let system = num(c.system_closing)
    for (const k of savedNonReason) system += kindValue(col, k, sign(k)) - num(c[k])
    const reasons = INPUT_KINDS.filter((k) => data.kinds.find((x) => x.key === k)?.reason)
      .reduce((s, k) => s + kindValue(col, k, sign(k)), 0)
    const count = counts[col]
    const hasCount = count !== undefined && count !== ''
    const difference = hasCount ? num(count) - system : 0
    return { system, reasons, hasCount, difference, unexplained: hasCount ? difference - reasons : 0, closing: system + reasons }
  }
  const lineValue = (line: Line, col: string): number => {
    const c = data.cells[col] ?? {}
    if (line.type === 'auto') return num(c[line.key])
    if (line.type === 'input') return kindValue(col, line.kind, line.sign)
    if (line.type === 'total') {
      const l = live(col)
      return line.key === 'system_closing' ? l.system : line.key === 'difference' ? l.difference
        : line.key === 'unexplained' ? l.unexplained : l.closing
    }
    return 0
  }
  const visible = LINES.filter((l) => l.type !== 'auto' || !l.hideIfZero || cols.some((c) => lineValue(l, c.key)))
  const inputLines = visible.filter((l) => l.type === 'input' || l.type === 'count')

  function move(e: KeyboardEvent<HTMLInputElement>, li: number, ci: number) {
    let [l, c] = [li, ci]
    if (e.key === 'ArrowRight' || (e.key === 'Tab' && !e.shiftKey)) c += 1
    else if (e.key === 'ArrowLeft' || (e.key === 'Tab' && e.shiftKey)) c -= 1
    else if (e.key === 'ArrowDown' || e.key === 'Enter') l += 1
    else if (e.key === 'ArrowUp') l -= 1
    else return
    if (e.key.startsWith('Arrow')) e.preventDefault()
    const next = document.querySelector<HTMLInputElement>(`input[data-g="${l}|${c}"]`)
    if (next) { e.preventDefault(); next.focus() }
  }

  const groups: { label: string; span: number }[] = []
  for (const c of cols) {
    const last = groups[groups.length - 1]
    if (last && last.label === c.group) last.span += 1
    else groups.push({ label: c.group, span: 1 })
  }
  const cellCls = (changed: boolean) =>
    `w-20 rounded border px-2 py-1 text-right text-sm focus:outline-none focus:ring-2 focus:ring-brand-500 ${changed ? 'border-amber-400 bg-amber-50' : 'border-slate-200'}`

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold">Godown Sheet</h1>
          <p className="text-sm text-slate-500 max-w-3xl">
            {data.warehouse}, one day at a time, in M. Issuance, return, RTF&rsquo;s and shop sale come from the Daily Sales
            Entry. Type PTC receipts, free stock, depot transfers, D&amp;D, missing stock and swap here, then the physical
            count. If the count differs, put the reason (TSM, stolen, correction, other) until &ldquo;Still
            unexplained&rdquo; is zero. Saving updates stock and the accounts.
          </p>
        </div>
        <div className="flex items-center gap-2 no-print">
          <input type="date" className="input w-auto" value={date} onChange={(e) => setDate(e.target.value)} />
          <ExcelButton filename="Godown Sheet" className="btn-secondary" />
          <button className="btn-secondary" onClick={() => window.print()}>Print</button>
          <button className="btn-primary" disabled={!changeCount || saving} onClick={save}>
            {saving ? 'Saving...' : changeCount ? `Save ${changeCount} change${changeCount > 1 ? 's' : ''}` : 'Saved'}
          </button>
        </div>
      </div>
      {message && <div className="rounded-lg bg-emerald-50 text-emerald-800 text-sm px-3 py-2">{message}</div>}
      {error && <div className="rounded-lg bg-red-50 text-red-700 text-sm px-3 py-2">{error}</div>}

      <div className="flex gap-1 border-b border-slate-200 no-print">
        {(['FMC', 'NC'] as const).map((s) => (
          <button key={s} onClick={() => setSection(s)}
            className={`px-4 py-2 text-sm -mb-px border-b-2 ${section === s ? 'border-brand-500 text-brand-600 font-medium' : 'border-transparent text-slate-500 hover:text-slate-700'}`}>
            {s === 'FMC' ? 'Cigarettes (FMC)' : 'Velo (NC)'}
          </button>
        ))}
      </div>

      <div className="flex flex-wrap gap-3 text-sm no-print">
        {Object.entries(NOTE_KINDS).map(([kind, ph]) => (
          <label key={kind} className="flex items-center gap-2">
            <span className="text-slate-500">{(LINES.find((l) => l.type === 'input' && l.kind === kind) as { label: string }).label}:</span>
            <input className="input w-44 py-1" placeholder={ph} value={notes[kind] ?? ''}
              onChange={(e) => setNotes((n) => ({ ...n, [kind]: e.target.value }))} />
          </label>
        ))}
      </div>

      <div className="card overflow-auto max-h-[calc(100vh-16rem)]">
        <table className="data-table text-sm">
          <thead className="sticky top-0 z-20 bg-white shadow-[0_1px_0_0_rgb(226,232,240)]">
            <tr>
              <th className="sticky left-0 z-30 bg-white" />
              {groups.map((g, i) => <th key={i} colSpan={g.span} className="text-center border-l border-slate-200 bg-slate-50">{g.label}</th>)}
              <th className="bg-white" />
            </tr>
            <tr>
              <th className="sticky left-0 z-30 bg-white">{data.date}</th>
              {cols.map((c) => <th key={c.key} className="text-right">{c.label}</th>)}
              <th className="text-right">Total</th>
            </tr>
          </thead>
          <tbody>
            {visible.map((line, i) => {
              if (line.type === 'heading') {
                return (
                  <tr key={i} className="bg-slate-50">
                    <td className="sticky left-0 z-10 bg-slate-50 text-xs font-semibold uppercase text-slate-500" colSpan={1}>{line.label}</td>
                    <td colSpan={cols.length + 1} />
                  </tr>
                )
              }
              const li = (inputLines as Line[]).indexOf(line)
              const total = cols.reduce((s, c) => s + (line.type === 'count' ? num(counts[c.key]) : lineValue(line, c.key)), 0)
              const strong = line.type === 'total'
              const diffTone = (v: number) => (line.type === 'total' && line.tone === 'diff' && Math.abs(v) >= 0.0005
                ? (v < 0 ? 'text-red-600' : 'text-amber-700') : '')
              return (
                <tr key={i} className={strong ? 'bg-slate-50 font-semibold' : ''}>
                  <td className={`sticky left-0 z-10 whitespace-nowrap ${strong ? 'bg-slate-50' : 'bg-white'}`}>
                    {'sign' in line && line.sign && <span className="inline-block w-4 text-slate-400">{line.sign}</span>}
                    {line.label}
                  </td>
                  {cols.map((c, ci) => {
                    if (line.type === 'input') {
                      const stored = shown(data.cells[c.key]?.[line.kind], line.sign)
                      const value = edits[c.key]?.[line.kind] ?? stored
                      return (
                        <td key={c.key} className="px-1 py-0.5">
                          <input type="number" step="0.01" inputMode="decimal" placeholder="0"
                            className={cellCls(edits[c.key]?.[line.kind] !== undefined && edits[c.key][line.kind] !== stored)}
                            value={value} data-g={`${li}|${ci}`} onFocus={(e) => e.currentTarget.select()}
                            onKeyDown={(e) => move(e, li, ci)}
                            onChange={(e) => setEdits((x) => ({ ...x, [c.key]: { ...(x[c.key] ?? {}), [line.kind]: e.target.value } }))} />
                        </td>
                      )
                    }
                    if (line.type === 'count') {
                      return (
                        <td key={c.key} className="px-1 py-0.5">
                          <input type="number" step="0.01" inputMode="decimal" placeholder="—"
                            className={cellCls((counts[c.key] ?? '') !== (original[c.key] ?? ''))}
                            value={counts[c.key] ?? ''} data-g={`${li}|${ci}`} onFocus={(e) => e.currentTarget.select()}
                            onKeyDown={(e) => move(e, li, ci)}
                            onChange={(e) => setCounts((x) => ({ ...x, [c.key]: e.target.value }))} />
                        </td>
                      )
                    }
                    const v = lineValue(line, c.key)
                    const hide = line.type === 'total' && line.tone === 'diff' && !live(c.key).hasCount
                    return <td key={c.key} className={`text-right ${diffTone(v)}`}>{hide ? '' : show(line.type === 'auto' && line.sign === '−' ? Math.abs(v) : v)}</td>
                  })}
                  <td className={`text-right font-medium ${diffTone(total)}`}>
                    {show(line.type === 'auto' && line.sign === '−' ? Math.abs(total) : line.type === 'input' && line.sign !== '±' ? Math.abs(total) : total)}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
      <p className="text-xs text-slate-500">
        The opening stock is on Hamza&rsquo;s Closing DSR; closing here includes it. Wholesale is the mandi device&rsquo;s sales.
        Mandi pending is the mandi sold physically less the mandi sale entered in BIZOM: + means BIZOM still has to be
        entered, − means BIZOM is ahead. It does not change the stock. RTF&rsquo;s and shop sale are what was entered for the RTF and shop-sale devices
        in Daily Sales Entry. Received from PTC is booked as payable to
        PTC; depot transfers as payable to / receivable from that depot; D&amp;D, missing stock, swap and the reasons as stock
        adjustments, all at cost. Arrow keys move between cells.
      </p>
    </div>
  )
}
