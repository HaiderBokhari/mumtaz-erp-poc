import { useEffect, useState, type FormEvent } from 'react'
import api from '../api/client'
import ExpenseUpload from '../components/ExpenseUpload'
import type {
  AgedRow, BalanceSheet, CashflowStatement, ChartOfAccount, IncomeStatement,
  Paginated, Party, PartyLedger, PartyPeriod, Voucher, Warehouse,
} from '../types'
import { useAuth } from '../context/AuthContext'
import { formatMoney } from '../utils/format'
import ExcelButton from '../components/ExcelButton'

type Tab = 'parties' | 'vouchers' | 'expenses' | 'statements'

const ACCOUNTANT_ROLE = 'Accountant'
// Owner, 22 Dec 2026: the system is for Sargodha only for now; Bhalwal / Bhera come later.
// Set true to offer the outstation branches on vouchers and the expense register again.
const OUTSTATIONS_LIVE = false

/** Branches expenses are entered for (not the Madam adjusted-stock godown). */
function useBranches() {
  const [branches, setBranches] = useState<Warehouse[]>([])
  useEffect(() => {
    api.get<Paginated<Warehouse> | Warehouse[]>('warehouses/', { params: { page_size: 100 } })
      .then((res) => setBranches((Array.isArray(res.data) ? res.data : res.data.results)
        .filter((w) => w.code !== 'SGD-ADJ' && (OUTSTATIONS_LIVE || w.is_head_office))))
      .catch(() => setBranches([]))
  }, [])
  return branches
}

/** The branch a user is limited to (outstation DM), or null when they see every branch (owner, accountant). */
function useBranchLock(): number | null {
  const { me } = useAuth()
  if (!me || me.is_superuser || me.roles.includes(ACCOUNTANT_ROLE)) return null
  return me.profile?.warehouse ?? null
}

const VOUCHER_TYPES: Voucher['voucher_type'][] = ['PAYMENT', 'EXPENSE', 'JOURNAL']

export default function AccountingPage() {
  const { me } = useAuth()
  const [tab, setTab] = useState<Tab>(me?.roles.includes(ACCOUNTANT_ROLE) ? 'expenses' : 'parties')

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-xl font-semibold">Accounting</h1>
        <p className="text-sm text-slate-500">Party ledgers, vouchers, and financial statements.</p>
      </div>

      <div className="flex gap-2 no-print">
        {(['parties', 'vouchers', 'expenses', 'statements'] as Tab[]).map((t) => (
          <button
            key={t}
            className={tab === t ? 'btn-primary' : 'btn-secondary'}
            onClick={() => setTab(t)}
          >
            {t === 'parties' ? 'Parties & Ledgers' : t === 'vouchers' ? 'Vouchers' : t === 'expenses' ? 'Expense register' : 'Financial Statements'}
          </button>
        ))}
      </div>

      {tab === 'parties' && <PartiesTab />}
      {tab === 'vouchers' && <VouchersTab />}
      {tab === 'expenses' && <ExpenseRegisterTab />}
      {tab === 'statements' && <StatementsTab />}
    </div>
  )
}

// -- Parties & Ledgers -----------------------------------------------------

function PartiesTab() {
  const [parties, setParties] = useState<PartyPeriod[] | null>(null)
  const [search, setSearch] = useState('')
  const [movedOnly, setMovedOnly] = useState(false)
  const [aged, setAged] = useState<{ receivables: AgedRow[]; payables: AgedRow[] } | null>(null)
  const [selected, setSelected] = useState<{ id: number } | null>(null)
  const [ledger, setLedger] = useState<PartyLedger | null>(null)
  const [dateFrom, setDateFrom] = useState('')
  const [dateTo, setDateTo] = useState('')

  useEffect(() => {
    api.get<PartyPeriod[]>('accounting/parties/period/', { params: { date_from: dateFrom || undefined, date_to: dateTo || undefined } })
      .then((res) => setParties(res.data))
  }, [dateFrom, dateTo])

  useEffect(() => {
    Promise.all([
      api.get<AgedRow[]>('accounting/parties/aged_receivables/'),
      api.get<AgedRow[]>('accounting/parties/aged_payables/'),
    ]).then(([r, p]) => setAged({ receivables: r.data, payables: p.data }))
  }, [])

  async function openLedger(party: { id: number }) {
    setSelected(party)
    const res = await api.get<PartyLedger>(`accounting/parties/${party.id}/ledger/`, {
      params: { date_from: dateFrom || undefined, date_to: dateTo || undefined },
    })
    setLedger(res.data)
  }

  useEffect(() => {
    if (selected) openLedger(selected)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dateFrom, dateTo])

  const q = search.trim().toLowerCase()
  const shown = (parties ?? []).filter((p) => (!q || p.name.toLowerCase().includes(q)) && (!movedOnly || Number(p.debit) || Number(p.credit)))

  if (selected && ledger) {
    return (
      <div className="space-y-4">
        <div className="flex items-center justify-between no-print">
          <button className="btn-secondary" onClick={() => { setSelected(null); setLedger(null) }}>&larr; Back to parties</button>
          <ExcelButton filename="Accounts" className="btn-secondary" />
          <button className="btn-secondary" onClick={() => window.print()}>Print</button>
        </div>
        <div className="card p-4">
          <h2 className="font-medium">{ledger.party.name}</h2>
          <p className="text-xs text-slate-500">{ledger.party.party_type} &middot; Balance: Rs {formatMoney(ledger.party.balance)}</p>
        </div>
        <DateRange from={dateFrom} to={dateTo} setFrom={setDateFrom} setTo={setDateTo} />
        <div className="card overflow-x-auto">
          <table className="data-table">
            <thead>
              <tr><th>Date</th><th>Reference</th><th>Narration</th><th className="text-right">Debit</th><th className="text-right">Credit</th><th className="text-right">Balance</th></tr>
            </thead>
            <tbody>
              <tr><td colSpan={5} className="text-slate-500">Opening balance</td><td className="text-right font-medium">Rs {formatMoney(ledger.opening_balance)}</td></tr>
              {ledger.lines.map((line, i) => (
                <tr key={i}>
                  <td>{line.date}</td>
                  <td className="font-mono text-xs">{line.reference}</td>
                  <td>{line.narration}</td>
                  <td className="text-right">{Number(line.debit) ? `Rs ${formatMoney(line.debit)}` : ''}</td>
                  <td className="text-right">{Number(line.credit) ? `Rs ${formatMoney(line.credit)}` : ''}</td>
                  <td className="text-right font-medium">Rs {formatMoney(line.balance)}</td>
                </tr>
              ))}
              <tr><td colSpan={5} className="font-semibold">Closing balance</td><td className="text-right font-semibold">Rs {formatMoney(ledger.closing_balance)}</td></tr>
            </tbody>
          </table>
        </div>
      </div>
    )
  }

  return (
    <div className="space-y-6">
      {aged && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <AgedCard title="Aged Receivables" rows={aged.receivables} />
          <AgedCard title="Aged Payables" rows={aged.payables} />
        </div>
      )}
      <div className="flex flex-wrap items-center gap-3 no-print">
        <DateRange from={dateFrom} to={dateTo} setFrom={setDateFrom} setTo={setDateTo} />
        <input className="input max-w-xs" placeholder="Search party" value={search} onChange={(e) => setSearch(e.target.value)} />
        <label className="text-sm text-slate-600 flex items-center gap-1.5">
          <input type="checkbox" checked={movedOnly} onChange={(e) => setMovedOnly(e.target.checked)} /> Only parties with entries in these dates
        </label>
      </div>
      <div className="card overflow-x-auto">
        <table className="data-table">
          <thead>
            <tr><th>Name</th><th>Type</th><th className="text-right">Opening</th><th className="text-right">Debit</th>
              <th className="text-right">Credit</th><th className="text-right">Closing</th><th></th></tr>
          </thead>
          <tbody>
            {shown.map((p) => (
              <tr key={p.id}>
                <td>{p.name}</td>
                <td><span className="badge bg-slate-100 text-slate-600">{p.party_type}</span></td>
                <td className="text-right">Rs {formatMoney(p.opening)}</td>
                <td className="text-right">{Number(p.debit) ? `Rs ${formatMoney(p.debit)}` : ''}</td>
                <td className="text-right">{Number(p.credit) ? `Rs ${formatMoney(p.credit)}` : ''}</td>
                <td className="text-right font-medium">Rs {formatMoney(p.closing)}</td>
                <td className="text-right">
                  <button className="btn-secondary no-print" onClick={() => openLedger(p)}>View ledger</button>
                </td>
              </tr>
            ))}
            {!shown.length && <tr><td colSpan={7} className="text-slate-400">{parties ? 'No parties match.' : 'Loading...'}</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  )
}

function DateRange({ from, to, setFrom, setTo }: { from: string; to: string; setFrom: (v: string) => void; setTo: (v: string) => void }) {
  return (
    <div className="flex flex-wrap items-center gap-2 no-print text-sm text-slate-600">
      From <input className="input w-40" type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
      to <input className="input w-40" type="date" value={to} onChange={(e) => setTo(e.target.value)} />
      {(from || to) && <button className="btn-secondary" onClick={() => { setFrom(''); setTo('') }}>All dates</button>}
    </div>
  )
}

function AgedCard({ title, rows }: { title: string; rows: AgedRow[] }) {
  const buckets: AgedRow['bucket'][] = ['0-30', '31-60', '61-90', '90+']
  return (
    <div className="card p-4">
      <h3 className="font-medium mb-3">{title}</h3>
      {rows.length === 0 ? (
        <p className="text-sm text-slate-400">Nothing outstanding.</p>
      ) : (
        <table className="data-table">
          <thead>
            <tr><th>Party</th>{buckets.map((b) => <th key={b} className="text-right">{b}</th>)}</tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.party_id}>
                <td>{r.party_name}</td>
                {buckets.map((b) => (
                  <td key={b} className="text-right">{r.bucket === b ? `Rs ${formatMoney(r.balance)}` : ''}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  )
}

// -- Vouchers ----------------------------------------------------------------

function VouchersTab() {
  const [vouchers, setVouchers] = useState<Voucher[]>([])
  const [accounts, setAccounts] = useState<ChartOfAccount[]>([])
  const [parties, setParties] = useState<Party[]>([])
  const [showForm, setShowForm] = useState(false)
  const [voucherType, setVoucherType] = useState<Voucher['voucher_type']>('EXPENSE')
  const [narration, setNarration] = useState('')
  const [amount, setAmount] = useState('')
  const [paymentMode, setPaymentMode] = useState<'CASH' | 'BANK'>('CASH')
  const [debitAccount, setDebitAccount] = useState('')
  const [party, setParty] = useState('')
  const [journalLines, setJournalLines] = useState<{ account: string; party: string; debit: string; credit: string }[]>([
    { account: '', party: '', debit: '', credit: '' },
    { account: '', party: '', debit: '', credit: '' },
  ])
  const [error, setError] = useState('')
  const [busyId, setBusyId] = useState<number | null>(null)
  const branches = useBranches()
  const lock = useBranchLock()
  const [branch, setBranch] = useState('')
  const [voucherDate, setVoucherDate] = useState(new Date().toISOString().slice(0, 10))
  const [listBranch, setListBranch] = useState('')

  function loadVouchers() {
    api.get<Paginated<Voucher> | Voucher[]>('accounting/vouchers/', { params: { page_size: 200, warehouse: listBranch || undefined } })
      .then((res) => setVouchers(Array.isArray(res.data) ? res.data : res.data.results))
  }

  useEffect(loadVouchers, [listBranch])

  useEffect(() => {
    api.get<Paginated<ChartOfAccount> | ChartOfAccount[]>('accounting/chart-of-accounts/', { params: { page_size: 500 } })
      .then((res) => setAccounts(Array.isArray(res.data) ? res.data : res.data.results))
    api.get<Paginated<Party> | Party[]>('accounting/parties/', { params: { page_size: 500 } })
      .then((res) => setParties(Array.isArray(res.data) ? res.data : res.data.results))
  }, [])

  function updateJournalLine(index: number, patch: Partial<{ account: string; party: string; debit: string; credit: string }>) {
    setJournalLines((prev) => prev.map((l, i) => (i === index ? { ...l, ...patch } : l)))
  }

  function addJournalLine() {
    setJournalLines((prev) => [...prev, { account: '', party: '', debit: '', credit: '' }])
  }

  function removeJournalLine(index: number) {
    setJournalLines((prev) => prev.filter((_, i) => i !== index))
  }

  const journalTotals = journalLines.reduce(
    (acc, l) => ({ debit: acc.debit + Number(l.debit || 0), credit: acc.credit + Number(l.credit || 0) }),
    { debit: 0, credit: 0 },
  )

  async function handleCreate(e: FormEvent) {
    e.preventDefault()
    setError('')
    if (voucherType === 'JOURNAL' && Math.abs(journalTotals.debit - journalTotals.credit) > 0.01) {
      setError(`Journal voucher is not balanced: debit ${journalTotals.debit} vs credit ${journalTotals.credit}.`)
      return
    }
    try {
      await api.post('accounting/vouchers/', {
        voucher_type: voucherType,
        narration,
        date: voucherDate,
        warehouse: lock ?? (branch ? Number(branch) : null),
        amount: voucherType === 'JOURNAL' ? null : amount,
        payment_mode: voucherType === 'JOURNAL' ? '' : paymentMode,
        debit_account: voucherType === 'JOURNAL' ? null : (debitAccount ? Number(debitAccount) : null),
        party: voucherType === 'JOURNAL' ? null : (party ? Number(party) : null),
        lines: voucherType === 'JOURNAL'
          ? journalLines
            .filter((l) => l.account && (l.debit || l.credit))
            .map((l) => ({
              account: Number(l.account), party: l.party ? Number(l.party) : null,
              debit: l.debit || '0', credit: l.credit || '0',
            }))
          : [],
      })
      setShowForm(false)
      setNarration(''); setAmount(''); setDebitAccount(''); setParty('')
      setJournalLines([{ account: '', party: '', debit: '', credit: '' }, { account: '', party: '', debit: '', credit: '' }])
      loadVouchers()
    } catch (err: any) {
      setError(err?.response?.data ? JSON.stringify(err.response.data) : 'Could not create voucher.')
    }
  }

  async function postVoucher(v: Voucher) {
    setBusyId(v.id)
    try {
      await api.post(`accounting/vouchers/${v.id}/post_voucher/`)
      loadVouchers()
    } catch (err: any) {
      alert(err?.response?.data?.detail || 'Could not post voucher.')
    } finally {
      setBusyId(null)
    }
  }

  const expenseAccounts = accounts.filter((a) => a.account_type === 'EXPENSE' && !['5000', '5100'].includes(a.code))
  const expenseGroups = [...new Set(expenseAccounts.map((a) => a.group_name || 'Other'))]
  const payableAccounts = accounts.filter((a) => ['LIABILITY', 'ASSET'].includes(a.account_type))

  return (
    <div className="space-y-6">
      <div className="flex justify-between gap-3 no-print">
        {!OUTSTATIONS_LIVE ? <div /> : lock === null ? (
          <select className="input w-56" value={listBranch} onChange={(e) => setListBranch(e.target.value)}>
            <option value="">All branches</option>
            {branches.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
          </select>
        ) : <div className="text-sm text-slate-500 self-center">Your branch's vouchers only.</div>}
        <button className="btn-primary" onClick={() => setShowForm((s) => !s)}>
          {showForm ? 'Cancel' : '+ New Voucher'}
        </button>
      </div>

      {showForm && (
        <form onSubmit={handleCreate} className="card p-4 space-y-4 no-print">
          <div className="grid grid-cols-3 gap-3">
            <input className="input" type="date" value={voucherDate} onChange={(e) => setVoucherDate(e.target.value)} required />
            {OUTSTATIONS_LIVE ? (
              <select className="input" value={lock ?? branch} disabled={lock !== null} onChange={(e) => setBranch(e.target.value)}>
                {lock === null && <option value="">Sargodha (head office)</option>}
                {branches.filter((w) => lock === null ? !w.is_head_office : w.id === lock).map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
              </select>
            ) : <div />}
            <div />
            <select className="input" value={voucherType} onChange={(e) => setVoucherType(e.target.value as Voucher['voucher_type'])}>
              {VOUCHER_TYPES.map((t) => <option key={t} value={t}>{t}</option>)}
            </select>
            <input className="input" placeholder="Narration" value={narration} onChange={(e) => setNarration(e.target.value)} required />
            {voucherType !== 'JOURNAL' && (
              <input className="input" type="number" step="0.01" placeholder="Amount" value={amount} onChange={(e) => setAmount(e.target.value)} required />
            )}
          </div>
          {voucherType !== 'JOURNAL' && (
            <div className="grid grid-cols-3 gap-3">
              <select className="input" value={paymentMode} onChange={(e) => setPaymentMode(e.target.value as 'CASH' | 'BANK')}>
                <option value="CASH">Cash</option>
                <option value="BANK">Bank / online</option>
              </select>
              <select className="input" value={debitAccount} onChange={(e) => setDebitAccount(e.target.value)} required>
                <option value="">{voucherType === 'EXPENSE' ? 'Expense head...' : 'Payable/debit account...'}</option>
                {voucherType === 'EXPENSE'
                  ? expenseGroups.map((g) => (
                    <optgroup key={g} label={g}>
                      {expenseAccounts.filter((a) => (a.group_name || 'Other') === g).map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
                    </optgroup>
                  ))
                  : payableAccounts.map((a) => <option key={a.id} value={a.id}>{a.code} - {a.name}</option>)}
              </select>
              <select className="input" value={party} onChange={(e) => setParty(e.target.value)}>
                <option value="">No party</option>
                {parties.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </div>
          )}

          {voucherType === 'JOURNAL' && (
            <div className="space-y-2">
              {journalLines.map((line, i) => (
                <div key={i} className="grid grid-cols-[1fr_1fr_110px_110px_auto] gap-2 items-center">
                  <select className="input" value={line.account} onChange={(e) => updateJournalLine(i, { account: e.target.value })} required>
                    <option value="">Account...</option>
                    {accounts.map((a) => <option key={a.id} value={a.id}>{a.code} - {a.name}</option>)}
                  </select>
                  <select className="input" value={line.party} onChange={(e) => updateJournalLine(i, { party: e.target.value })}>
                    <option value="">No party</option>
                    {parties.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                  </select>
                  <input className="input" type="number" step="0.01" placeholder="Debit" value={line.debit} onChange={(e) => updateJournalLine(i, { debit: e.target.value, credit: e.target.value ? '' : line.credit })} />
                  <input className="input" type="number" step="0.01" placeholder="Credit" value={line.credit} onChange={(e) => updateJournalLine(i, { credit: e.target.value, debit: e.target.value ? '' : line.debit })} />
                  <button type="button" className="btn-secondary" onClick={() => removeJournalLine(i)} disabled={journalLines.length === 2}>Remove</button>
                </div>
              ))}
              <button type="button" className="btn-secondary" onClick={addJournalLine}>+ Add line</button>
              <div className={`text-sm ${Math.abs(journalTotals.debit - journalTotals.credit) > 0.01 ? 'text-red-600' : 'text-emerald-600'}`}>
                Total debit: {journalTotals.debit.toFixed(2)} &middot; Total credit: {journalTotals.credit.toFixed(2)}
              </div>
            </div>
          )}
          <button type="submit" className="btn-primary">Save Voucher</button>
          {error && <div className="text-sm text-red-600">{error}</div>}
        </form>
      )}

      <div className="card overflow-x-auto">
        <table className="data-table">
          <thead>
            <tr><th>Voucher #</th><th>Type</th><th>Date</th>{OUTSTATIONS_LIVE && <th>Branch</th>}<th>Head / account</th><th>Narration</th><th>Mode</th><th className="text-right">Amount</th><th>Status</th><th></th></tr>
          </thead>
          <tbody>
            {vouchers.length === 0 ? (
              <tr><td colSpan={OUTSTATIONS_LIVE ? 10 : 9} className="text-center text-slate-400 py-6">No vouchers yet.</td></tr>
            ) : vouchers.map((v) => (
              <tr key={v.id}>
                <td className="font-mono text-xs">{v.voucher_number}</td>
                <td>{v.voucher_type}</td>
                <td>{v.date}</td>
                {OUTSTATIONS_LIVE && <td>{v.warehouse_name || '—'}</td>}
                <td>{v.debit_account_name || '—'}</td>
                <td>{v.narration}</td>
                <td>{v.payment_mode === 'BANK' ? 'Bank / online' : v.payment_mode === 'CASH' ? 'Cash' : '—'}</td>
                <td className="text-right">{v.amount ? `Rs ${formatMoney(v.amount)}` : '—'}</td>
                <td>
                  <span className={`badge ${v.status === 'POSTED' ? 'bg-emerald-100 text-emerald-700' : 'bg-slate-200 text-slate-600'}`}>{v.status}</span>
                </td>
                <td className="text-right">
                  {v.status === 'DRAFT' && (
                    <button className="btn-secondary no-print" disabled={busyId === v.id} onClick={() => postVoucher(v)}>Post</button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}

// -- Expense register ---------------------------------------------------------

type RegisterRow = { code: string; name: string; total: string; days: Record<string, string> }
type Register = { month: string; days: number; branch_locked: boolean; sections: { name: string; rows: RegisterRow[] }[] }

/** Their monthly expense register (EXPNESS sheet): heads by section, one column per day. */
function ExpenseRegisterTab() {
  const branches = useBranches()
  const lock = useBranchLock()
  const [month, setMonth] = useState(new Date().toISOString().slice(0, 7))
  const [branch, setBranch] = useState('')
  const [data, setData] = useState<Register | null>(null)
  const [error, setError] = useState('')
  // Upload a month from their Excel sheet (Haider / Mueed, 30 Dec 2026).
  const { me } = useAuth()
  const [showUpload, setShowUpload] = useState(false)
  const [reload, setReload] = useState(0)

  useEffect(() => {
    setError('')
    api.get<Register>('accounting/expense-register/', { params: { month, warehouse: branch || undefined } })
      .then((r) => setData(r.data))
      .catch(() => { setData(null); setError('Could not load the expense register.') })
  }, [month, branch, reload])

  const days = Array.from({ length: data?.days ?? 0 }, (_, i) => String(i + 1))
  const n = (v?: string) => (v ? Number(v) : 0)
  const fmt = (v: number) => (v ? v.toLocaleString('en-PK', { maximumFractionDigits: 0 }) : '')
  const business = (data?.sections ?? []).filter((s) => s.name !== 'Owner drawings')
  const dayTotal = (secs: typeof business, d: string) => secs.reduce((a, s) => a + s.rows.reduce((b, r) => b + n(r.days[d]), 0), 0)
  const grand = business.reduce((a, s) => a + s.rows.reduce((b, r) => b + n(r.total), 0), 0)

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3 no-print">
        <input className="input w-44" type="month" value={month} onChange={(e) => setMonth(e.target.value)} />
        {!OUTSTATIONS_LIVE ? null : lock === null ? (
          <select className="input w-56" value={branch} onChange={(e) => setBranch(e.target.value)}>
            <option value="">All branches</option>
            {branches.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
          </select>
        ) : <span className="text-sm text-slate-500">{branches.find((w) => w.id === lock)?.name ?? 'Your branch'} only</span>}
        <ExcelButton filename={`Expenses ${month}`} />
        {me?.can_upload_expenses && (
          <button type="button" className="btn-secondary" onClick={() => setShowUpload((v) => !v)}>
            {showUpload ? 'Close upload' : 'Upload month from Excel'}
          </button>
        )}
      </div>
      {showUpload && <ExpenseUpload month={month} onPosted={(m) => { setMonth(m); setReload((n) => n + 1) }} />}
      <p className="text-sm text-slate-500">
        Posted expense vouchers by head and day, in your expense sheet's layout. Expenses loaded from your
        register and salaries from payroll count under Sargodha. Draft vouchers are not included until posted.
      </p>
      {error && <div className="text-sm text-red-600">{error}</div>}
      {data && (
        <div className="card overflow-x-auto">
          <table className="data-table text-xs whitespace-nowrap">
            <thead>
              <tr>
                <th className="sticky left-0 bg-white">Head</th>
                {days.map((d) => <th key={d} className="text-right">{d}</th>)}
                <th className="text-right">Total</th>
              </tr>
            </thead>
            <tbody>
              {data.sections.length === 0 && (
                <tr><td colSpan={days.length + 2} className="text-center text-slate-400 py-6">No expenses posted for this month.</td></tr>
              )}
              {data.sections.map((s) => {
                const total = s.rows.reduce((a, r) => a + n(r.total), 0)
                return [
                  <tr key={s.name} className="bg-slate-50">
                    <td colSpan={days.length + 2} className="font-semibold sticky left-0">{s.name}</td>
                  </tr>,
                  ...s.rows.map((r) => (
                    <tr key={r.code}>
                      <td className="sticky left-0 bg-white pl-4">{r.name}</td>
                      {days.map((d) => <td key={d} className="text-right">{fmt(n(r.days[d]))}</td>)}
                      <td className="text-right font-medium">{fmt(n(r.total))}</td>
                    </tr>
                  )),
                  <tr key={s.name + '-t'} className="font-medium">
                    <td className="sticky left-0 bg-white pl-4">Total</td>
                    {days.map((d) => <td key={d} className="text-right">{fmt(dayTotal([s], d))}</td>)}
                    <td className="text-right">{fmt(total)}</td>
                  </tr>,
                ]
              })}
              {business.length > 0 && (
                <tr className="font-semibold bg-slate-100">
                  <td className="sticky left-0 bg-slate-100">Grand total (business expenses)</td>
                  {days.map((d) => <td key={d} className="text-right">{fmt(dayTotal(business, d))}</td>)}
                  <td className="text-right">{fmt(grand)}</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

// -- Financial Statements ----------------------------------------------------

function StatementsTab() {
  const [sub, setSub] = useState<'income' | 'balance' | 'cashflow'>('income')
  const today = new Date().toISOString().slice(0, 10)
  const monthStart = today.slice(0, 8) + '01'
  const [dateFrom, setDateFrom] = useState(monthStart)
  const [dateTo, setDateTo] = useState(today)
  const [asOf, setAsOf] = useState(today)
  const [income, setIncome] = useState<IncomeStatement | null>(null)
  const [balance, setBalance] = useState<BalanceSheet | null>(null)
  const [cashflow, setCashflow] = useState<CashflowStatement | null>(null)

  useEffect(() => {
    if (sub === 'income') {
      api.get<IncomeStatement>('accounting/statements/income_statement/', { params: { date_from: dateFrom, date_to: dateTo } }).then((r) => setIncome(r.data))
    } else if (sub === 'balance') {
      api.get<BalanceSheet>('accounting/statements/balance_sheet/', { params: { as_of: asOf } }).then((r) => setBalance(r.data))
    } else {
      api.get<CashflowStatement>('accounting/statements/cashflow_statement/', { params: { date_from: dateFrom, date_to: dateTo } }).then((r) => setCashflow(r.data))
    }
  }, [sub, dateFrom, dateTo, asOf])

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between no-print">
        <div className="flex gap-2">
          {(['income', 'balance', 'cashflow'] as const).map((s) => (
            <button key={s} className={sub === s ? 'btn-primary' : 'btn-secondary'} onClick={() => setSub(s)}>
              {s === 'income' ? 'Income Statement' : s === 'balance' ? 'Balance Sheet' : 'Cashflow'}
            </button>
          ))}
        </div>
        <ExcelButton filename="Accounts" className="btn-secondary" />
        <button className="btn-secondary" onClick={() => window.print()}>Print</button>
      </div>

      <div className="flex gap-3 no-print">
        {sub === 'balance' ? (
          <input className="input max-w-xs" type="date" value={asOf} onChange={(e) => setAsOf(e.target.value)} />
        ) : (
          <>
            <input className="input max-w-xs" type="date" value={dateFrom} onChange={(e) => setDateFrom(e.target.value)} />
            <input className="input max-w-xs" type="date" value={dateTo} onChange={(e) => setDateTo(e.target.value)} />
          </>
        )}
      </div>

      {sub === 'income' && income && (
        <div className="card p-4 space-y-4">
          <h2 className="font-medium">Income Statement: {income.date_from} to {income.date_to}</h2>
          <StatementSection title="Income" rows={income.income} total={income.total_income} />
          <StatementSection title="Expenses" rows={income.expenses} total={income.total_expenses} />
          <div className="flex justify-between border-t pt-3 font-semibold">
            <span>Net Income</span><span>Rs {formatMoney(income.net_income)}</span>
          </div>
        </div>
      )}

      {sub === 'balance' && balance && (
        <div className="card p-4 space-y-4">
          <h2 className="font-medium">Balance Sheet as of {balance.as_of}</h2>
          <StatementSection title="Assets" rows={balance.assets} total={balance.total_assets} />
          <StatementSection title="Liabilities" rows={balance.liabilities} total={balance.total_liabilities} />
          <StatementSection title="Equity" rows={balance.equity} total={balance.total_equity} />
        </div>
      )}

      {sub === 'cashflow' && cashflow && (
        <div className="card p-4 space-y-4">
          <h2 className="font-medium">Cashflow Statement: {cashflow.date_from} to {cashflow.date_to}</h2>
          <div className="flex justify-between"><span>Opening cash</span><span>Rs {formatMoney(cashflow.opening_cash)}</span></div>
          <div className="flex justify-between"><span>Total inflows</span><span>Rs {formatMoney(cashflow.total_inflows)}</span></div>
          <div className="flex justify-between"><span>Total outflows</span><span>Rs {formatMoney(cashflow.total_outflows)}</span></div>
          <div className="flex justify-between border-t pt-3 font-semibold"><span>Closing cash</span><span>Rs {formatMoney(cashflow.closing_cash)}</span></div>
        </div>
      )}
    </div>
  )
}

function StatementSection({ title, rows, total }: { title: string; rows: { code: string; name: string; amount: string }[]; total: string }) {
  return (
    <div>
      <h3 className="text-sm font-medium text-slate-500 mb-2">{title}</h3>
      <table className="data-table">
        <tbody>
          {rows.length === 0 ? (
            <tr><td className="text-slate-400">None</td></tr>
          ) : rows.map((r) => (
            <tr key={r.code}><td>{r.name}</td><td className="text-right">Rs {formatMoney(r.amount)}</td></tr>
          ))}
          <tr className="font-semibold"><td>Total {title}</td><td className="text-right">Rs {formatMoney(total)}</td></tr>
        </tbody>
      </table>
    </div>
  )
}
