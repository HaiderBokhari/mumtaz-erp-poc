import { useEffect, useMemo, useState, type KeyboardEvent } from 'react'
import api from '../api/client'
import ExcelButton from '../components/ExcelButton'

interface Column { key: string; label: string; section: string; group: string }
interface Kind { key: string; label: string; sign: number; reason: boolean; memo?: boolean }
type Cell = Record<string, string> & { channels?: Record<string, string> }

interface SheetResponse {
  date: string
  warehouse: string
  columns: Column[]
  cells: Record<string, Cell>
  kinds: Kind[]
  has_godown_issue?: boolean
  line_names?: Record<string, string>
  saved?: { rows_changed: number }
}

type Line =
  | { type: 'auto'; key: string; label: string; sign?: '+' | '−' | '±'; hideIfZero?: boolean; effect?: -1; checks?: boolean }
  | { type: 'input'; kind: string; label: string; sign: '+' | '−' | '±'; own?: boolean }
  | { type: 'count'; label: string }
  | { type: 'total'; key: string; label: string; tone?: 'diff' }
  | { type: 'heading'; label: string }

// Kamran's godown sheet, top to bottom (team requests 3 and 11 Dec 2026).
const LINES: Line[] = [
  // Kamran, 23 Dec 2026: the morning opening is Hamza's closing on hand; the sheet runs on its own from there.
  { type: 'auto', key: 'opening', label: "Opening (Hamza's closing on hand)" },
  { type: 'input', kind: 'PTC_RECEIVED', label: 'Received from PTC', sign: '+' },
  { type: 'auto', key: 'po_received', label: 'Received on purchase orders', sign: '+', hideIfZero: true },
  { type: 'input', kind: 'FREE_STOCK', label: 'Free / scheme stock', sign: '+' },
  { type: 'input', kind: 'DEPOT_IN', label: 'Depot transfer in', sign: '+' },
  { type: 'input', kind: 'DEPOT_OUT', label: 'Depot transfer out', sign: '−' },
  { type: 'auto', key: 'other_transfers', label: 'Other transfers', sign: '±', hideIfZero: true },
  // Kamran, 21 and 23 Dec 2026: issuance is his own DR-wise entry; returns stay from Hamza's sheet.
  { type: 'auto', key: 'issued', label: 'Issued to DRs', sign: '−' },
  { type: 'auto', key: 'returned', label: "Returned by DRs (Hamza's sheet)", sign: '+' },
  { type: 'auto', key: 'wholesale', label: 'Wholesale (mandi device)', sign: '−' },
  // A DR sale typed straight into the Sale File with no issuance at all.
  { type: 'auto', key: 'direct_sales', label: 'Sale File sale with no issuance', sign: '−', hideIfZero: true },
  // Kamran, 23 Dec 2026: typed here, not linked to Hamza's Sale File.
  { type: 'input', kind: 'RTF', label: "RTF's", sign: '−' },
  { type: 'input', kind: 'SHOP_SALE', label: 'Shop sale', sign: '−' },
  // Kamran, 24 Dec 2026: five blank lines like RTF's; he types the name (e.g. an FSO who takes stock).
  ...[1, 2, 3, 4, 5].map((i) => ({ type: 'input' as const, kind: `CUSTOM${i}`, label: `Own line ${i}`, sign: '−' as const, own: true })),
  // Hamza, 23 Dec 2026: Banam is sold on the company book but stays here, so it moves to Madam pending (Wasooli the other way).
  { type: 'auto', key: 'madam_banam', label: 'Madam adjustment to pending (Sale File)', sign: '±', effect: -1, hideIfZero: true },
  { type: 'input', kind: 'DND', label: 'D&D', sign: '−' },
  { type: 'input', kind: 'MISSING_CBC', label: 'Missing stock from CBC', sign: '−' },
  { type: 'input', kind: 'SWAP', label: 'Swap', sign: '±' },
  { type: 'auto', key: 'other_adjustments', label: 'Other adjustments', sign: '±', hideIfZero: true },
  { type: 'total', key: 'system_closing', label: "Closing before Madam pending (matches Hamza's on hand)" },
  // Kamran, 24 Dec 2026: Madam pending is stock in the godown, so it is part of the closing.
  { type: 'heading', label: 'Madam pending (adjusted stock kept in the godown)' },
  { type: 'input', kind: 'MADAM_PENDING', label: 'Pending typed today (+ / −)', sign: '±' },
  { type: 'auto', key: 'madam_pending', label: 'Madam pending balance', sign: '+' },
  { type: 'total', key: 'godown_stock', label: 'Godown stock (incl. Madam pending)' },
  { type: 'count', label: 'Physical count (actual on hand)' },
  { type: 'total', key: 'difference', label: 'Difference (count − godown stock)', tone: 'diff' },
  { type: 'heading', label: 'Reasons for the difference' },
  { type: 'input', kind: 'TSM_ISSUE', label: 'Issued to TSM', sign: '−' },
  { type: 'input', kind: 'STOLEN', label: 'Stolen', sign: '−' },
  { type: 'input', kind: 'COUNT_CORRECTION', label: 'Count correction', sign: '±' },
  { type: 'input', kind: 'OTHER', label: 'Other (write the reason)', sign: '±' },
  { type: 'total', key: 'unexplained', label: 'Still unexplained', tone: 'diff' },
  { type: 'total', key: 'closing', label: 'Closing balance (incl. Madam pending)' },
  // Kamran, 11 and 21 Dec 2026: wholesale stock adjusted that day, typed after confirming; a memo, not in the closing.
  { type: 'heading', label: 'Mandi pending (not in closing)' },
  { type: 'input', kind: 'MANDI_PENDING', label: 'Pending today (type after confirming)', sign: '±' },
  { type: 'auto', key: 'mandi_pending', label: 'Pending balance', sign: '±' },
  { type: 'auto', key: 'mandi_ref_day', label: 'For reference: mandi sold − BIZOM today', sign: '±', hideIfZero: true },
  { type: 'heading', label: "Your issuance / return vs Hamza's Sale File" },
  { type: 'auto', key: 'issued_salefile', label: 'Issued in the Sale File', checks: true },
  { type: 'auto', key: 'issue_difference', label: 'Issued: yours − Sale File', sign: '±', checks: true },
  { type: 'auto', key: 'returned_godown', label: 'Returned on your return sheet', checks: true },
  { type: 'auto', key: 'return_difference', label: 'Returned: yours − Sale File', sign: '±', checks: true },
  { type: 'auto', key: 'rtf_salefile', label: "RTF's in the Sale File (for reference)", hideIfZero: true },
  { type: 'auto', key: 'shop_salefile', label: 'Shop sale in the Sale File (for reference)', hideIfZero: true },
]
const INPUT_KINDS = LINES.flatMap((l) => (l.type === 'input' ? [l.kind] : []))
const NOTE_KINDS: Record<string, string> = {
  DEPOT_IN: 'From which depot?', DEPOT_OUT: 'To which depot?', OTHER: 'Reason', SWAP: 'Swapped with',
}

/** A box may hold a sum (Kamran, 23 Dec 2026): "10+5-2" counts as 13. */
function calc(v: string | undefined): number {
  const t = (v ?? '').replace(/\s/g, '')
  if (!t) return 0
  if (!/^[-+]?[0-9.]+([-+][0-9.]+)*$/.test(t)) return Number(t)
  return (t.match(/[-+]?[0-9.]+/g) ?? []).reduce((s, x) => s + Number(x), 0)
}
const num = (v: string | undefined) => calc(v)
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
  const [names, setNames] = useState<Record<string, string>>({})
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const [section, setSection] = useState<'FMC' | 'NC'>('FMC')
  const [mode, setMode] = useState<'sheet' | 'drs'>('sheet')
  const [reloadKey, setReloadKey] = useState(0)

  function load(res: SheetResponse) {
    setData(res)
    setEdits({})
    setNames(res.line_names ?? {})
    setCounts(Object.fromEntries(Object.entries(res.cells).filter(([, c]) => c.count !== undefined)
      .map(([k, c]) => [k, String(Number(c.count))])))
  }

  useEffect(() => {
    setMessage('')
    setError('')
    api.get<SheetResponse>('godown-sheet/', { params: { date } }).then((res) => load(res.data))
      .catch((err) => setError(err?.response?.status === 403 ? 'Your login cannot open the godown sheet.' : 'Could not load.'))
  }, [date, reloadKey])

  const original = useMemo(() => Object.fromEntries(Object.entries(data?.cells ?? {})
    .map(([k, c]) => [k, c.count !== undefined ? String(Number(c.count)) : ''])), [data])

  const changeCount = Object.values(edits).reduce((n, kinds) => n + Object.keys(kinds).length, 0)
    + Object.keys(counts).filter((k) => (counts[k] ?? '') !== (original[k] ?? '')).length
    + Object.keys(names).filter((k) => (names[k] ?? '') !== (data?.line_names?.[k] ?? '')).length

  async function save() {
    if (!data) return
    setSaving(true)
    setMessage('')
    setError('')
    const countChanges = Object.fromEntries(Object.keys({ ...counts, ...original })
      .filter((k) => (counts[k] ?? '') !== (original[k] ?? '')).map((k) => [k, counts[k] ?? '']))
    try {
      const values = Object.fromEntries(Object.entries(edits).map(([c, kinds]) => [c,
        Object.fromEntries(Object.entries(kinds).map(([k, v]) => [k, String(calc(v))]))]))
      const res = await api.post<SheetResponse>('godown-sheet/', {
        date, values, counts: Object.fromEntries(Object.entries(countChanges).map(([k, v]) => [k, v === '' ? '' : String(calc(v))])), notes,
        line_names: names,
      })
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
  // Madam pending balance, with what is typed today but not saved yet.
  const pendingLive = (col: string) => {
    const c = data.cells[col] ?? {}
    return num(c.madam_pending) - num(c.MADAM_PENDING) + kindValue(col, 'MADAM_PENDING', '±')
  }
  const live = (col: string) => {
    const c = data.cells[col] ?? {}
    const savedNonReason = INPUT_KINDS.filter((k) => { const x = data.kinds.find((y) => y.key === k); return !x?.reason && !x?.memo })
    const sign = (k: string) => (LINES.find((l) => l.type === 'input' && l.kind === k) as { sign: string }).sign
    let system = num(c.system_closing)
    for (const k of savedNonReason) system += kindValue(col, k, sign(k)) - num(c[k])
    const reasons = INPUT_KINDS.filter((k) => data.kinds.find((x) => x.key === k)?.reason && !data.kinds.find((x) => x.key === k)?.memo)
      .reduce((s, k) => s + kindValue(col, k, sign(k)), 0)
    const stock = system + pendingLive(col)
    const count = counts[col]
    const hasCount = count !== undefined && count !== ''
    const difference = hasCount ? num(count) - stock : 0
    return { system, stock, reasons, hasCount, difference, unexplained: hasCount ? difference - reasons : 0, closing: stock + reasons }
  }
  const lineValue = (line: Line, col: string): number => {
    const c = data.cells[col] ?? {}
    if (line.type === 'auto' && line.key === 'madam_pending') return pendingLive(col)
    if (line.type === 'auto' && line.key === 'mandi_pending') {
      // The balance includes what is typed for today but not saved yet.
      return num(c.mandi_pending) - num(c.MANDI_PENDING) + kindValue(col, 'MANDI_PENDING', '±')
    }
    if (line.type === 'auto') return num(c[line.key]) * (line.effect ?? 1)
    if (line.type === 'input') return kindValue(col, line.kind, line.sign)
    if (line.type === 'total') {
      const l = live(col)
      return line.key === 'system_closing' ? l.system : line.key === 'godown_stock' ? l.stock : line.key === 'difference' ? l.difference
        : line.key === 'unexplained' ? l.unexplained : l.closing
    }
    return 0
  }
  const showChecks = !!data.has_godown_issue
  const visible = LINES.filter((l) => {
    if (l.type === 'heading' && l.label.startsWith('Your issuance')) return showChecks
    if (l.type === 'auto' && l.checks) return showChecks
    return l.type !== 'auto' || !l.hideIfZero || cols.some((c) => lineValue(l, c.key))
  })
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
    `w-24 rounded border px-2 py-1 text-right text-base focus:outline-none focus:ring-2 focus:ring-brand-500 ${changed ? 'border-amber-400 bg-amber-50' : 'border-slate-200'}`

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold">Godown Sheet</h1>
          <p className="text-sm text-slate-500 max-w-3xl">
            {data.warehouse}, one day at a time, in M. Opening is Hamza&rsquo;s closing on hand; issuance is what you enter
            DR-wise (tab &ldquo;DR-wise issuance &amp; return&rdquo;; until you enter it for a day, the Sale File&rsquo;s issuance
            stands in); returns come from Hamza&rsquo;s Sale File. Type PTC receipts, free stock, depot transfers, RTF&rsquo;s,
            shop sale, your own lines (type the name), D&amp;D, missing stock and swap here, then the physical count.
            Boxes take a sum, e.g. 10+5-2. Madam pending is part of the godown stock and the closing balance.
          </p>
        </div>
        <div className="flex items-center gap-2 no-print">
          <input type="date" className="input w-auto" value={date} onChange={(e) => setDate(e.target.value)} />
          <ExcelButton filename="Godown Sheet" className="btn-secondary" />
          <button className="btn-secondary" onClick={() => window.print()}>Print</button>
          {mode === 'sheet' && <button className="btn-primary" disabled={!changeCount || saving} onClick={save}>
            {saving ? 'Saving...' : changeCount ? `Save ${changeCount} change${changeCount > 1 ? 's' : ''}` : 'Saved'}
          </button>}
        </div>
      </div>
      {message && <div className="rounded-lg bg-emerald-50 text-emerald-800 text-sm px-3 py-2">{message}</div>}
      {error && <div className="rounded-lg bg-red-50 text-red-700 text-sm px-3 py-2">{error}</div>}

      <div className="flex gap-2 no-print">
        {([['sheet', 'Godown sheet'], ['drs', 'DR-wise issuance & return']] as const).map(([m, label]) => (
          <button key={m} onClick={() => {
            if (m === mode) return
            if (mode === 'sheet' && changeCount && !window.confirm('The godown sheet has unsaved changes. Leave them?')) return
            setMode(m)
          }}
            className={`px-3 py-1.5 rounded-lg text-sm ${mode === m ? 'bg-brand-600 text-white' : 'bg-white border border-slate-200 text-slate-700'}`}>
            {label}
          </button>
        ))}
      </div>

      <div className="flex gap-1 border-b border-slate-200 no-print">
        {(['FMC', 'NC'] as const).map((s) => (
          <button key={s} onClick={() => setSection(s)}
            className={`px-4 py-2 text-sm -mb-px border-b-2 ${section === s ? 'border-brand-500 text-brand-600 font-medium' : 'border-transparent text-slate-500 hover:text-slate-700'}`}>
            {s === 'FMC' ? 'Cigarettes (FMC)' : 'Velo (NC)'}
          </button>
        ))}
      </div>

      {mode === 'drs' && <DrIssueGrid date={date} section={section} onSaved={() => setReloadKey((k) => k + 1)} />}

      {mode === 'sheet' && <>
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
        <table className="data-table text-base [&_td]:border [&_td]:border-slate-200 [&_th]:border [&_th]:border-slate-200">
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
                    <td className="sticky left-0 z-10 bg-slate-100 font-bold text-slate-800" colSpan={1}>{line.label}</td>
                    <td colSpan={cols.length + 1} className="bg-slate-100" />
                  </tr>
                )
              }
              const li = (inputLines as Line[]).indexOf(line)
              const total = cols.reduce((s, c) => s + (line.type === 'count' ? num(counts[c.key]) : lineValue(line, c.key)), 0)
              const strong = line.type === 'total'
              const diffTone = (v: number) => (line.type === 'total' && line.tone === 'diff' && Math.abs(v) >= 0.0005
                ? (v < 0 ? 'text-red-600' : 'text-amber-700') : '')
              return (
                <tr key={i} className={strong ? 'bg-slate-50 font-bold' : ''}>
                  <td className={`sticky left-0 z-10 whitespace-nowrap ${strong ? 'bg-slate-50' : 'bg-white'}`}>
                    {'sign' in line && line.sign && <span className="inline-block w-4 text-slate-400">{line.sign}</span>}
                    {line.type === 'input' && line.own
                      ? <input className="rounded border border-dashed border-slate-300 px-2 py-0.5 text-base font-semibold w-52"
                          placeholder={`${line.label}: type a name`} value={names[line.kind] ?? ''}
                          onChange={(e) => setNames((n) => ({ ...n, [line.kind]: e.target.value }))} />
                      : line.label}
                    {line.type === 'auto' && line.key === 'issued' && (
                      <button className="ml-2 text-xs font-normal text-brand-600 underline no-print" onClick={() => setMode('drs')}>
                        {data.has_godown_issue ? 'your DR-wise issuance' : 'from Sale File: enter yours'}
                      </button>
                    )}
                  </td>
                  {cols.map((c, ci) => {
                    if (line.type === 'input') {
                      const stored = shown(data.cells[c.key]?.[line.kind], line.sign)
                      const value = edits[c.key]?.[line.kind] ?? stored
                      return (
                        <td key={c.key} className="px-1 py-0.5">
                          <input type="text" inputMode="decimal" placeholder="0" title="You can type a sum, e.g. 10+5-2"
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
                          <input type="text" inputMode="decimal" placeholder="—" title="You can type a sum, e.g. 10+5-2"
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
        The opening is Hamza&rsquo;s latest closing on hand, then this sheet runs on its own lines day by day. Wholesale is the
        mandi device&rsquo;s sales. Madam adjustment (Banam less Wasooli) from the Sale File moves to Madam pending; type the
        pending you hold yourself (+ or −) on its line. The line before Madam pending matches Hamza&rsquo;s closing on hand;
        godown stock and the closing balance include Madam pending. A name typed on an own line stays for the next days.
        If your issuance and Hamza&rsquo;s Sale File differ, the check lines at the bottom show it. Mandi pending is the wholesale stock adjusted that day, typed after
        confirming (+ or −); the balance adds up every day&rsquo;s entry and it does not change the stock. Received from PTC is booked as payable to
        PTC; depot transfers as payable to / receivable from that depot; D&amp;D, missing stock, swap and the reasons as stock
        adjustments, all at cost. Arrow keys move between cells.
      </p>
      </>}
    </div>
  )
}

interface IssueSheet {
  date: string
  columns: Column[]
  drs: { id: number; name: string; code: string }[]
  values: Record<string, Record<string, [string, string]>>
  salefile: Record<string, Record<string, [string, string]>>
}

/**
 * Kamran's DR-wise, brand-wise issuance and return (his "issuance & Return" format,
 * 21 Dec 2026): DRs down, SKUs across, one tab each for issuance and return.
 */
function DrIssueGrid({ date, section, onSaved }: { date: string; section: 'FMC' | 'NC'; onSaved: () => void }) {
  const [data, setData] = useState<IssueSheet | null>(null)
  const [side, setSide] = useState<'issued' | 'returned'>('issued')
  const [edits, setEdits] = useState<Record<string, Record<string, { issued?: string; returned?: string }>>>({})
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState('')
  const [err, setErr] = useState('')

  useEffect(() => {
    setEdits({}); setMsg(''); setErr('')
    api.get<IssueSheet>('godown-sheet/issues/', { params: { date } }).then((r) => setData(r.data))
      .catch(() => setErr('Could not load the DR-wise issuance.'))
  }, [date])

  if (!data) return <div className="text-slate-500 text-sm">{err || 'Loading...'}</div>
  const idx = side === 'issued' ? 0 : 1
  const cols = data.columns.filter((c) => c.section === section)
  const saved = (dr: number, col: string) => {
    const v = num(data.values[String(dr)]?.[col]?.[idx])
    return v ? String(v) : ''
  }
  const typed = (dr: number, col: string) => edits[String(dr)]?.[col]?.[side]
  const value = (dr: number, col: string) => typed(dr, col) ?? saved(dr, col)
  const fromSaleFile = (dr: number, col: string) => num(data.salefile[String(dr)]?.[col]?.[idx])
  const changes = Object.entries(edits).flatMap(([dr, byCol]) => Object.entries(byCol).flatMap(([col, sides]) =>
    (['issued', 'returned'] as const).filter((k) => sides[k] !== undefined
      && num(sides[k]) !== num(data.values[dr]?.[col]?.[k === 'issued' ? 0 : 1])).map((k) => [dr, col, k])))
  const colTotal = (col: string) => data.drs.reduce((t, d) => t + num(value(d.id, col)), 0)
  const saleFileTotal = (col: string) => data.drs.reduce((t, d) => t + fromSaleFile(d.id, col), 0)
  const rowTotal = (dr: number) => cols.reduce((t, c) => t + num(value(dr, c.key)), 0)

  async function save() {
    setBusy(true); setMsg(''); setErr('')
    const values: Record<string, Record<string, Record<string, string>>> = {}
    for (const [dr, col, k] of changes) ((values[dr] ??= {})[col] ??= {})[k] = String(calc(edits[dr][col][k as 'issued']))
    try {
      const r = await api.post<IssueSheet & { saved: { rows_changed: number } }>('godown-sheet/issues/', { date, values })
      setData(r.data); setEdits({})
      setMsg(`Saved ${r.data.saved.rows_changed} cell(s). The godown sheet's Issued line now uses them.`)
      onSaved()
    } catch (e: any) {
      setErr(e?.response?.data?.detail ?? (e?.response?.status === 403 ? 'Your login can view but not change the godown sheet.' : 'Could not save.'))
    } finally {
      setBusy(false)
    }
  }

  function move(e: KeyboardEvent<HTMLInputElement>, ri: number, ci: number) {
    let [r, c] = [ri, ci]
    if (e.key === 'ArrowRight' || e.key === 'Enter') c += 1
    else if (e.key === 'ArrowLeft') c -= 1
    else if (e.key === 'ArrowDown') r += 1
    else if (e.key === 'ArrowUp') r -= 1
    else return
    const next = document.querySelector<HTMLInputElement>(`input[data-iss="${r}|${c}"]`)
    if (next) { e.preventDefault(); next.focus() }
  }
  const fmt = (v: number) => (Math.abs(v) < 0.0005 ? '' : v.toLocaleString('en-PK', { maximumFractionDigits: 3 }))

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2 no-print">
        {([['issued', 'Issuance'], ['returned', 'Return']] as const).map(([k, label]) => (
          <button key={k} onClick={() => setSide(k)}
            className={`px-3 py-1.5 rounded-lg text-sm ${side === k ? 'bg-slate-800 text-white' : 'bg-white border border-slate-200 text-slate-700'}`}>
            {label}
          </button>
        ))}
        <ExcelButton filename={`DR-wise ${side === 'issued' ? 'issuance' : 'return'} ${date}`} className="btn-secondary" />
        <button className="btn-primary" disabled={!changes.length || busy} onClick={save}>
          {busy ? 'Saving...' : changes.length ? `Save ${changes.length} change${changes.length > 1 ? 's' : ''}` : 'Saved'}
        </button>
        {msg && <span className="text-sm text-emerald-700">{msg}</span>}
        {err && <span className="text-sm text-red-600">{err}</span>}
      </div>
      <div className="card overflow-auto max-h-[calc(100vh-18rem)]">
        <table className="data-table text-sm">
          <thead className="sticky top-0 z-20 bg-white shadow-[0_1px_0_0_rgb(226,232,240)]">
            <tr>
              <th className="sticky left-0 z-30 bg-white">{side === 'issued' ? 'Issuance' : 'Return'} · {data.date}</th>
              {cols.map((c) => <th key={c.key} className="text-right">{c.label}</th>)}
              <th className="text-right">Total</th>
            </tr>
          </thead>
          <tbody>
            {data.drs.map((d, ri) => (
              <tr key={d.id}>
                <td className="sticky left-0 z-10 bg-white whitespace-nowrap">
                  {d.name} <span className="text-xs text-slate-400">{d.code.replace('SGD_SGD_', '')}</span>
                </td>
                {cols.map((c, ci) => {
                  const sf = fromSaleFile(d.id, c.key)
                  const v = value(d.id, c.key)
                  const differs = v !== '' && Math.abs(num(v) - sf) >= 0.0005
                  const changed = typed(d.id, c.key) !== undefined && num(typed(d.id, c.key)) !== num(saved(d.id, c.key))
                  return (
                    <td key={c.key} className="px-1 py-0.5">
                      <input type="text" inputMode="decimal" placeholder="0" data-iss={`${ri}|${ci}`}
                        title={`Sale File: ${fmt(sf) || '0'}. You can type a sum, e.g. 10+5-2`}
                        className={`w-20 rounded border px-2 py-1 text-right text-sm focus:outline-none focus:ring-2 focus:ring-brand-500 ${changed ? 'border-amber-400 bg-amber-50' : differs ? 'border-sky-300' : 'border-slate-200'}`}
                        value={v} onFocus={(e) => e.currentTarget.select()} onKeyDown={(e) => move(e, ri, ci)}
                        onChange={(e) => setEdits((x) => ({ ...x, [d.id]: { ...(x[d.id] ?? {}), [c.key]: { ...(x[d.id]?.[c.key] ?? {}), [side]: e.target.value } } }))} />
                    </td>
                  )
                })}
                <td className="text-right font-medium">{fmt(rowTotal(d.id))}</td>
              </tr>
            ))}
            <tr className="bg-slate-50 font-semibold">
              <td className="sticky left-0 z-10 bg-slate-50">Total</td>
              {cols.map((c) => <td key={c.key} className="text-right">{fmt(colTotal(c.key))}</td>)}
              <td className="text-right">{fmt(cols.reduce((t, c) => t + colTotal(c.key), 0))}</td>
            </tr>
            <tr className="text-slate-500">
              <td className="sticky left-0 z-10 bg-white">In Hamza&rsquo;s Sale File</td>
              {cols.map((c) => <td key={c.key} className="text-right">{fmt(saleFileTotal(c.key))}</td>)}
              <td className="text-right">{fmt(cols.reduce((t, c) => t + saleFileTotal(c.key), 0))}</td>
            </tr>
            <tr className="text-slate-500">
              <td className="sticky left-0 z-10 bg-white">Difference (yours − Sale File)</td>
              {cols.map((c) => { const v = colTotal(c.key) - saleFileTotal(c.key); return <td key={c.key} className={`text-right ${Math.abs(v) >= 0.0005 ? 'text-amber-700' : ''}`}>{fmt(v)}</td> })}
              <td className="text-right">{fmt(cols.reduce((t, c) => t + colTotal(c.key) - saleFileTotal(c.key), 0))}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <p className="text-xs text-slate-500">
        In M, from your godown issuance and return sheet. Route DRs only; RTF&rsquo;s, shop sale and the mandi device stay on
        their own lines in the godown sheet. A blue border means the figure differs from Hamza&rsquo;s Sale File (hover to see
        his). This is your record: the godown sheet&rsquo;s Issued line uses your issuance; returns there still come from
        Hamza&rsquo;s sheet. Stock follows the Sale File. Arrow keys and Enter move between cells.
      </p>
    </div>
  )
}
