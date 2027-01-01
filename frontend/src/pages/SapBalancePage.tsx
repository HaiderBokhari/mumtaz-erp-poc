import { FormEvent, Fragment, useEffect, useState } from 'react'
import api from '../api/client'
import { useAuth } from '../context/AuthContext'
import ExcelButton from '../components/ExcelButton'

interface Row { date: string; online: string; other: string; invoice: string; balance: string; seeded: boolean }
interface Payment { id: number; date: string; amount: string; reference: string; bank: string; note: string; by: string }
interface Invoice { date: string; document: string; invoice_no: string; kind: string; invoice: string; other: string }
interface RecordLine { description: string; code: string; quantity: number; rate: number; amount: number }
interface InvoiceRecord {
  invoice_no: string; date: string; quantity: string; amount: string; advance_tax: string; trade_incentive: string
  net_receivable: string; fbr_invoice_no: string; status: string; lines: RecordLine[]
}
interface Discount { id: number; date: string; invoice_no: string; amount: string; note: string; by: string }
interface Sheet {
  month: string; opening: string; rows: Row[]
  totals: { online: string; other: string; invoice: string }; closing: string
  payments: Payment[]; invoices: Invoice[]; discounts: Discount[]; invoice_records?: InvoiceRecord[]; balance_now: string; opening_set: boolean
}

const n = (v: string | number | undefined) => Number(v || 0)
const money = (v: number) => v.toLocaleString('en-PK', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const cell = (v: number) => (Math.abs(v) < 0.005 ? '' : money(v))
const today = () => new Date().toISOString().slice(0, 10)
const thisMonth = () => today().slice(0, 7)

function Position({ label, value, sub }: { label: string; value: number; sub?: string }) {
  const advance = value > 0.005
  const owed = value < -0.005
  return (
    <div className="card p-4">
      <div className="text-xs uppercase tracking-wide text-slate-500">{label}</div>
      <div className={`text-xl font-semibold mt-1 tabular-nums break-all ${owed ? 'text-red-600' : advance ? 'text-emerald-700' : ''}`}>
        Rs {money(Math.abs(value))}
      </div>
      <div className="text-xs text-slate-500 mt-1">
        {owed ? 'Outstanding: payable to PTC' : advance ? 'Advance lying with PTC' : 'Nothing outstanding'}
        {sub ? ` · ${sub}` : ''}
      </div>
    </div>
  )
}

/**
 * SAP account with PTC (client, 12 Dec 2026): every payment into SAP, every PTC invoice,
 * the daily sheet in Kamran's "SAP BALANCE SARGODHA" format, and the outstanding position.
 */
export default function SapBalancePage() {
  const [month, setMonth] = useState(thisMonth())
  const [sheet, setSheet] = useState<Sheet | null>(null)
  const { isPtc } = useAuth()
  const [tab, setTab] = useState<'daily' | 'payments' | 'invoices'>('daily')
  const [pay, setPay] = useState({ date: today(), amount: '', reference: '', bank: '', note: '' })
  const [opening, setOpening] = useState({ date: '', amount: '' })
  const [disc, setDisc] = useState({ date: today(), invoice_no: '', amount: '', note: '' })
  const [showDisc, setShowDisc] = useState(false)
  const [showOpening, setShowOpening] = useState(false)
  const [openRecord, setOpenRecord] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')

  useEffect(() => {
    setError('')
    api.get<Sheet>('sap-balance/', { params: { month } }).then((r) => setSheet(r.data))
      .catch((e) => setError(e?.response?.data?.detail ?? 'Could not load the SAP account.'))
  }, [month])

  async function post(body: Record<string, unknown>, done: string, viewMonth = month) {
    setBusy(true)
    setError('')
    setMessage('')
    try {
      const r = await api.post<Sheet>('sap-balance/', { month: viewMonth, ...body })
      setSheet(r.data)
      setMonth(viewMonth)
      setMessage(done)
      return true
    } catch (e: any) {
      setError(e?.response?.data?.detail ?? 'Could not save.')
      return false
    } finally {
      setBusy(false)
    }
  }

  async function addPayment(e: FormEvent) {
    e.preventDefault()
    const ok = await post({ action: 'add_payment', ...pay },
      `Payment of Rs ${money(n(pay.amount))} on ${pay.date} saved.`, pay.date.slice(0, 7))
    if (ok) setPay((p) => ({ ...p, amount: '', reference: '', note: '' }))
  }

  async function removePayment(p: Payment) {
    if (!window.confirm(`Remove the payment of Rs ${money(n(p.amount))} on ${p.date}${p.reference ? ` (${p.reference})` : ''}?`)) return
    await post({ action: 'delete_payment', id: p.id }, 'Payment removed.')
  }

  async function addDiscount(e: FormEvent) {
    e.preventDefault()
    const ok = await post({ action: 'add_discount', ...disc },
      `Trade discount of Rs ${money(n(disc.amount))} on invoice ${disc.invoice_no} saved.`, disc.date.slice(0, 7))
    if (ok) setDisc((d) => ({ ...d, invoice_no: '', amount: '', note: '' }))
  }

  async function removeDiscount(t: Discount) {
    if (!window.confirm(`Remove the trade discount of Rs ${money(n(t.amount))} on invoice ${t.invoice_no}?`)) return
    await post({ action: 'delete_discount', id: t.id }, 'Trade discount removed.')
  }

  async function saveOpening(e: FormEvent) {
    e.preventDefault()
    if (await post({ action: 'set_opening', ...opening }, 'Opening SAP balance saved.')) setShowOpening(false)
  }

  if (error && !sheet) return <div className="text-red-600 text-sm">{error}</div>
  if (!sheet) return <div className="text-slate-500 text-sm">Loading...</div>

  const showOther = n(sheet.totals.other) !== 0
  const monthName = new Date(`${sheet.month}-01T00:00`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric' })

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold">SAP Account with PTC</h1>
          <p className="text-sm text-slate-500 max-w-3xl">
            Every online payment into SAP, every PTC invoice against it, and what is outstanding.{!isPtc && <> Enter each payment
            with its SAP / bank reference; invoices come in automatically from the PTC purchase orders and the PTC
            receiving on the Godown Sheet.</>}
          </p>
        </div>
        <div className="flex items-center gap-2 no-print">
          <input type="month" className="input w-auto" value={month} max={thisMonth()}
            onChange={(e) => e.target.value && setMonth(e.target.value)} />
          <ExcelButton filename="SAP Account (PTC)" className="btn-secondary" />
          <button className="btn-secondary" onClick={() => window.print()}>Print</button>
        </div>
      </div>

      {message && <div className="rounded-lg bg-emerald-50 text-emerald-800 text-sm px-3 py-2">{message}</div>}
      {error && <div className="rounded-lg bg-red-50 text-red-700 text-sm px-3 py-2">{error}</div>}

      <div className="grid gap-3 md:grid-cols-4">
        <Position label="SAP balance today" value={n(sheet.balance_now)} />
        <div className="card p-4">
          <div className="text-xs uppercase tracking-wide text-slate-500">Paid in {monthName}</div>
          <div className="text-xl font-semibold mt-1 tabular-nums break-all">Rs {money(n(sheet.totals.online))}</div>
          <div className="text-xs text-slate-500 mt-1">{sheet.payments.length} payment(s) entered</div>
        </div>
        <div className="card p-4">
          <div className="text-xs uppercase tracking-wide text-slate-500">Invoiced in {monthName}</div>
          <div className="text-xl font-semibold mt-1 tabular-nums break-all">Rs {money(n(sheet.totals.invoice))}</div>
          <div className="text-xs text-slate-500 mt-1">{sheet.invoices.filter((i) => n(i.invoice)).length} invoice(s)</div>
        </div>
        <Position label={`Balance end of ${monthName}`} value={n(sheet.closing)} sub={`brought forward Rs ${money(n(sheet.opening))}`} />
      </div>

      {!isPtc && <form onSubmit={addPayment} className="card p-4 no-print">
        <div className="text-sm font-medium mb-2">Add a payment to PTC (SAP online)</div>
        <div className="flex flex-wrap items-end gap-2">
          <label className="text-xs text-slate-500">Date
            <input type="date" className="input mt-1" required value={pay.date} max={today()}
              onChange={(e) => setPay({ ...pay, date: e.target.value })} />
          </label>
          <label className="text-xs text-slate-500">Amount (Rs)
            <input type="number" step="0.01" min="0.01" className="input mt-1 w-44 text-right" required value={pay.amount}
              onChange={(e) => setPay({ ...pay, amount: e.target.value })} />
          </label>
          <label className="text-xs text-slate-500">SAP / bank reference
            <input className="input mt-1 w-44" value={pay.reference} maxLength={60}
              onChange={(e) => setPay({ ...pay, reference: e.target.value })} />
          </label>
          <label className="text-xs text-slate-500">Paid from (bank)
            <input className="input mt-1 w-40" value={pay.bank} maxLength={60}
              onChange={(e) => setPay({ ...pay, bank: e.target.value })} />
          </label>
          <label className="text-xs text-slate-500 flex-1 min-w-[10rem]">Note
            <input className="input mt-1 w-full" value={pay.note} maxLength={200}
              onChange={(e) => setPay({ ...pay, note: e.target.value })} />
          </label>
          <button className="btn-primary" disabled={busy}>{busy ? 'Saving...' : 'Save payment'}</button>
        </div>
      </form>}

      <div className="flex items-center gap-1 no-print">
        {([['daily', 'Daily SAP balance'], ['payments', `Payments (${sheet.payments.length})`], ['invoices', `PTC invoices (${Math.max(sheet.invoices.length, sheet.invoice_records?.length ?? 0)})`]] as const).map(([k, label]) => (
          <button key={k} onClick={() => setTab(k)}
            className={`px-3 py-1.5 rounded-lg text-sm ${tab === k ? 'bg-brand-600 text-white' : 'bg-white border border-slate-200 text-slate-700'}`}>
            {label}
          </button>
        ))}
        {!isPtc && <><button className="ml-auto text-xs text-brand-700 underline" onClick={() => setShowDisc((s) => !s)}>
          Add trade discount (claim)
        </button>
        <button className="ml-3 text-xs text-brand-700 underline" onClick={() => setShowOpening((s) => !s)}>
          {sheet.opening_set ? 'Change opening SAP balance' : 'Set opening SAP balance'}
        </button></>}
      </div>

      {showDisc && (
        <form onSubmit={addDiscount} className="card p-4 flex flex-wrap items-end gap-2">
          <div className="text-sm text-slate-600 w-full">
            Trade discount on a PTC invoice: Mumtaz &amp; Co&rsquo;s claim amount. It is added to the SAP balance.
          </div>
          <label className="text-xs text-slate-500">Date
            <input type="date" className="input mt-1" required value={disc.date} max={today()}
              onChange={(e) => setDisc({ ...disc, date: e.target.value })} />
          </label>
          <label className="text-xs text-slate-500">PTC invoice no.
            <input className="input mt-1 w-40" required value={disc.invoice_no} maxLength={40}
              onChange={(e) => setDisc({ ...disc, invoice_no: e.target.value })} />
          </label>
          <label className="text-xs text-slate-500">Trade discount (Rs)
            <input type="number" step="0.01" min="0.01" className="input mt-1 w-44 text-right" required value={disc.amount}
              onChange={(e) => setDisc({ ...disc, amount: e.target.value })} />
          </label>
          <label className="text-xs text-slate-500 flex-1 min-w-[10rem]">Note
            <input className="input mt-1 w-full" value={disc.note} maxLength={200}
              onChange={(e) => setDisc({ ...disc, note: e.target.value })} />
          </label>
          <button className="btn-primary" disabled={busy}>Save trade discount</button>
        </form>
      )}

      {showOpening && (
        <form onSubmit={saveOpening} className="card p-4 flex flex-wrap items-end gap-2">
          <div className="text-sm text-slate-600 w-full">
            The SAP balance with PTC before the first day in the system. Positive = advance with PTC, negative (put a
            minus) = owed to PTC. Saving again replaces it.
          </div>
          <label className="text-xs text-slate-500">As of (day before start)
            <input type="date" className="input mt-1" required value={opening.date}
              onChange={(e) => setOpening({ ...opening, date: e.target.value })} />
          </label>
          <label className="text-xs text-slate-500">Balance (Rs)
            <input type="number" step="0.01" className="input mt-1 w-44 text-right" required value={opening.amount}
              onChange={(e) => setOpening({ ...opening, amount: e.target.value })} />
          </label>
          <button className="btn-primary" disabled={busy}>Save opening</button>
        </form>
      )}

      {tab === 'daily' && (
        <div className="card overflow-auto max-h-[calc(100vh-16rem)]">
          <table className="data-table text-sm">
            <thead className="sticky top-0 z-20 bg-white shadow-[0_1px_0_0_rgb(226,232,240)]">
              <tr>
                <th>Date</th>
                <th className="text-right">SAP online</th>
                <th className="text-right">Invoice amount</th>
                {showOther && <th className="text-right">Trade discount (claim)</th>}
                <th className="text-right">Remaining SAP balance</th>
              </tr>
            </thead>
            <tbody>
              <tr className="bg-slate-50 text-slate-600">
                <td colSpan={showOther ? 4 : 3}>Balance brought forward</td>
                <td className="text-right font-medium">{money(n(sheet.opening))}</td>
              </tr>
              {sheet.rows.map((r) => (
                <tr key={r.date}>
                  <td className="whitespace-nowrap">{Number(r.date.slice(8))}</td>
                  <td className="text-right">
                    {r.seeded && <span className="mr-2 text-[10px] text-amber-700"
                      title="No payment data for this day: assumed equal to the invoice. Enter the real payment to correct it.">assumed</span>}
                    {cell(n(r.online))}
                  </td>
                  <td className="text-right">{cell(n(r.invoice))}</td>
                  {showOther && <td className="text-right text-slate-500">{cell(n(r.other))}</td>}
                  <td className={`text-right font-medium ${n(r.balance) < -0.005 ? 'text-red-600' : ''}`}>{money(n(r.balance))}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr className="bg-slate-50 font-semibold">
                <td className="py-2 px-3">Total</td>
                <td className="text-right px-3">{money(n(sheet.totals.online))}</td>
                <td className="text-right px-3">{money(n(sheet.totals.invoice))}</td>
                {showOther && <td className="text-right px-3">{money(n(sheet.totals.other))}</td>}
                <td className={`text-right px-3 ${n(sheet.closing) < -0.005 ? 'text-red-600' : ''}`}>{money(n(sheet.closing))}</td>
              </tr>
            </tfoot>
          </table>
        </div>
      )}

      {tab === 'payments' && (
        <div className="card overflow-auto">
          <table className="data-table text-sm">
            <thead>
              <tr><th>Date</th><th className="text-right">Amount</th><th>SAP / bank ref</th><th>Paid from</th><th>Note</th><th>Entered by</th><th className="no-print" /></tr>
            </thead>
            <tbody>
              {sheet.payments.map((p) => (
                <tr key={p.id}>
                  <td className="whitespace-nowrap">{p.date}</td>
                  <td className="text-right">{money(n(p.amount))}</td>
                  <td>{p.reference}</td><td>{p.bank}</td><td>{p.note}</td><td className="text-slate-500">{p.by}</td>
                  <td className="no-print text-right">
                    <button className="text-xs text-red-600 underline" disabled={busy} onClick={() => removePayment(p)} hidden={isPtc}>Remove</button>
                  </td>
                </tr>
              ))}
              {!sheet.payments.length && (
                <tr><td colSpan={7} className="text-slate-500">No payments entered for {monthName}.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      )}

      {tab === 'invoices' && (
        <div className="card overflow-auto">
          <table className="data-table text-sm">
            <thead>
              <tr><th>Date</th><th>PTC invoice no.</th><th>Document</th><th>Type</th><th className="text-right">Invoice amount</th>
                {showOther && <th className="text-right">Trade discount (claim)</th>}</tr>
            </thead>
            <tbody>
              {sheet.invoices.map((i, k) => (
                <tr key={k}>
                  <td className="whitespace-nowrap">{i.date}</td>
                  <td>{i.invoice_no}</td><td className="text-slate-500">{i.document}</td><td>{i.kind}</td>
                  <td className="text-right">{cell(n(i.invoice))}</td>
                  {showOther && <td className="text-right text-slate-500">{cell(n(i.other))}</td>}
                </tr>
              ))}
              {!sheet.invoices.length && (
                <tr><td colSpan={6} className="text-slate-500">No PTC invoices in the books for {monthName}.</td></tr>
              )}
            </tbody>
          </table>
          {!!sheet.invoice_records?.length && (
            <div className="mt-4">
              <div className="px-3 pt-2 text-sm font-semibold">PTC invoices as billed (from the scans)</div>
              <div className="px-3 pb-2 text-xs text-slate-500">
                A record to check against SAP. Invoices before 23 Dec are not posted to stock or the PTC balance: the 23 Dec
                stock cut-over already covers those months. From 23 Dec, PTC stock comes in through the Godown Sheet.
                Click an invoice to see its lines.
              </div>
              <table className="data-table text-sm">
                <thead>
                  <tr><th>Date</th><th>PTC invoice no.</th><th className="text-right">Qty (M)</th><th className="text-right">Invoice amount</th>
                    <th className="text-right">Advance tax</th><th className="text-right">Trade incentive</th>
                    <th className="text-right">Net receivable</th><th>Status</th></tr>
                </thead>
                <tbody>
                  {sheet.invoice_records.map((r) => (
                    <Fragment key={r.invoice_no}>
                      <tr className="cursor-pointer hover:bg-slate-50"
                        onClick={() => setOpenRecord(openRecord === r.invoice_no ? '' : r.invoice_no)}>
                        <td className="whitespace-nowrap">{r.date}</td>
                        <td className="text-brand-700 underline">{r.invoice_no}</td>
                        <td className="text-right">{n(r.quantity).toLocaleString('en-PK', { maximumFractionDigits: 3 })}</td>
                        <td className="text-right">{money(n(r.amount))}</td>
                        <td className="text-right">{cell(n(r.advance_tax))}</td>
                        <td className="text-right">{cell(n(r.trade_incentive))}</td>
                        <td className="text-right">{money(n(r.net_receivable))}</td>
                        <td className="text-xs text-slate-600">{r.status}</td>
                      </tr>
                      {openRecord === r.invoice_no && (
                        <tr className="bg-slate-50">
                          <td colSpan={8}>
                            <table className="text-xs w-full">
                              <thead><tr className="text-slate-500">
                                <th className="text-left">PTC code</th><th className="text-left">Description</th>
                                <th className="text-right">Qty (M)</th><th className="text-right">Rate per M</th><th className="text-right">Amount</th>
                              </tr></thead>
                              <tbody>
                                {r.lines.map((l, k) => (
                                  <tr key={k}><td>{l.code}</td><td>{l.description}</td>
                                    <td className="text-right">{l.quantity}</td><td className="text-right">{money(l.rate)}</td>
                                    <td className="text-right">{money(l.amount)}</td></tr>
                                ))}
                              </tbody>
                            </table>
                            {r.fbr_invoice_no && <div className="text-xs text-slate-500 mt-1">FBR invoice {r.fbr_invoice_no}</div>}
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  ))}
                </tbody>
                <tfoot>
                  <tr className="bg-slate-50 font-semibold">
                    <td className="py-2 px-3" colSpan={2}>Total ({sheet.invoice_records.length})</td>
                    <td className="text-right px-3">{sheet.invoice_records.reduce((a, r) => a + n(r.quantity), 0).toLocaleString('en-PK', { maximumFractionDigits: 3 })}</td>
                    <td className="text-right px-3">{money(sheet.invoice_records.reduce((a, r) => a + n(r.amount), 0))}</td>
                    <td className="text-right px-3">{money(sheet.invoice_records.reduce((a, r) => a + n(r.advance_tax), 0))}</td>
                    <td className="text-right px-3">{money(sheet.invoice_records.reduce((a, r) => a + n(r.trade_incentive), 0))}</td>
                    <td className="text-right px-3">{money(sheet.invoice_records.reduce((a, r) => a + n(r.net_receivable), 0))}</td>
                    <td />
                  </tr>
                </tfoot>
              </table>
            </div>
          )}
          {sheet.discounts.length > 0 && (
            <table className="data-table text-sm mt-4">
              <thead>
                <tr><th>Date</th><th>Trade discount entered on invoice</th><th className="text-right">Amount</th><th>Note</th><th>Entered by</th><th className="no-print" /></tr>
              </thead>
              <tbody>
                {sheet.discounts.map((t) => (
                  <tr key={t.id}>
                    <td className="whitespace-nowrap">{t.date}</td><td>{t.invoice_no}</td>
                    <td className="text-right">{money(n(t.amount))}</td><td>{t.note}</td><td className="text-slate-500">{t.by}</td>
                    <td className="no-print text-right">
                      <button className="text-xs text-red-600 underline" disabled={busy} onClick={() => removeDiscount(t)} hidden={isPtc}>Remove</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}

      <p className="text-xs text-slate-500">
        Remaining = yesterday&rsquo;s balance + SAP online − invoice amount + trade discount (claim),
        carried from month to month. &ldquo;Assumed&rdquo; days (September load) had no payment data, so the payment was
        taken as equal to the invoice; entering the real payment for that day replaces it. Each payment is posted to the
        accounts as a bank payment to PTC.
      </p>
    </div>
  )
}
