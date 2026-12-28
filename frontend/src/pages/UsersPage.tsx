import { useEffect, useMemo, useState, type FormEvent } from 'react'
import axios from 'axios'
import api from '../api/client'
import { useAuth } from '../context/AuthContext'
import type { Paginated, Warehouse } from '../types'

interface Role { id: number; name: string }
interface UserRow {
  id: number
  username: string
  first_name: string
  last_name: string
  email: string
  is_active: boolean
  is_admin: boolean
  can_manage_products?: boolean
  roles: string[]
  last_login: string | null
  has_password: boolean
  temporary_password?: string
  profile: {
    phone: string
    dr_code: string
    warehouse: number | null
    supervisor: number | null
    sales_channel: string
    is_blocked: boolean
    must_change_password: boolean
    reset_requested_at: string | null
  }
}
interface FormState {
  first_name: string; last_name: string; username: string; email: string; phone: string
  role: string; warehouse: string; is_admin: boolean; can_manage_products: boolean; dr_code: string; sales_channel: string; supervisor: string
  password: string
}

const DR_ROLE = 'Distribution Representative'
const FSO_ROLE = 'Field Sales Officer'
const CHANNELS = [['', '—'], ['DD', 'DD (urban)'], ['VDD', 'VDD (rural)'], ['MANDI', 'Mandi (wholesale device)'], ['SHOP', 'Shop sale (RTF)']]
const EMPTY: FormState = {
  first_name: '', last_name: '', username: '', email: '', phone: '', role: '', warehouse: '', is_admin: false, can_manage_products: false,
  dr_code: '', sales_channel: '', supervisor: '', password: '',
}

function errorText(err: unknown) {
  if (axios.isAxiosError(err) && err.response?.data && typeof err.response.data === 'object') {
    const flat = (v: unknown): string[] => (typeof v === 'string' ? [v] : Array.isArray(v) ? v.flatMap(flat)
      : v && typeof v === 'object' ? Object.values(v).flatMap(flat) : [])
    return flat(err.response.data).join(' ') || 'Something went wrong.'
  }
  return 'Something went wrong.'
}
const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—')

/**
 * Users (administrators only): add people, give them a role and branch, reset passwords,
 * block / unblock. Requirement doc, Access Control #3.
 */
export default function UsersPage() {
  const { me } = useAuth()
  const [users, setUsers] = useState<UserRow[]>([])
  const [roles, setRoles] = useState<Role[]>([])
  const [warehouses, setWarehouses] = useState<Warehouse[]>([])
  const [search, setSearch] = useState('')
  const [roleFilter, setRoleFilter] = useState('')
  const [showBlocked, setShowBlocked] = useState(false)
  const [editing, setEditing] = useState<UserRow | 'new' | null>(null)
  const [form, setForm] = useState<FormState>(EMPTY)
  const [issued, setIssued] = useState<{ name: string; username: string; password: string } | null>(null)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  const load = () => api.get<UserRow[]>('users/').then((r) => setUsers(r.data))
  useEffect(() => {
    load()
    api.get<Role[] | Paginated<Role>>('roles/').then((r) => setRoles(Array.isArray(r.data) ? r.data : r.data.results))
    api.get<Paginated<Warehouse> | Warehouse[]>('warehouses/', { params: { page_size: 100 } })
      .then((r) => setWarehouses(Array.isArray(r.data) ? r.data : r.data.results))
  }, [])

  const roleId = (name: string) => roles.find((r) => r.name === name)?.id
  const fsos = users.filter((u) => u.roles.includes(FSO_ROLE) && u.is_active)
  const requests = users.filter((u) => u.profile?.reset_requested_at && u.is_active)
  const shown = useMemo(() => {
    const q = search.trim().toLowerCase()
    return users.filter((u) => (showBlocked || u.is_active)
      && (!roleFilter || (roleFilter === 'admin' ? u.is_admin : u.roles.includes(roleFilter)))
      && (!q || [u.first_name, u.last_name, u.username, u.profile?.dr_code, u.profile?.phone].join(' ').toLowerCase().includes(q)))
  }, [users, search, roleFilter, showBlocked])
  const whName = (id: number | null) => (id ? warehouses.find((w) => w.id === id)?.name ?? '' : 'All branches')

  function open(u: UserRow | 'new') {
    setMessage(''); setError(''); setIssued(null)
    setEditing(u)
    setForm(u === 'new' ? EMPTY : {
      first_name: u.first_name, last_name: u.last_name, username: u.username, email: u.email,
      phone: u.profile?.phone ?? '', role: u.roles[0] ?? '', warehouse: u.profile?.warehouse ? String(u.profile.warehouse) : '',
      is_admin: u.is_admin, can_manage_products: !!u.can_manage_products, dr_code: u.profile?.dr_code ?? '', sales_channel: u.profile?.sales_channel ?? '',
      supervisor: u.profile?.supervisor ? String(u.profile.supervisor) : '', password: '',
    })
  }

  async function save(e: FormEvent) {
    e.preventDefault()
    setBusy(true); setError('')
    const isDr = form.role === DR_ROLE
    const body: Record<string, unknown> = {
      first_name: form.first_name.trim(), last_name: form.last_name.trim(), username: form.username.trim(),
      email: form.email.trim(), is_admin: form.is_admin, can_manage_products: form.can_manage_products,
      group_ids: form.role && roleId(form.role) ? [roleId(form.role)] : [],
      profile: {
        phone: form.phone.trim(), warehouse: form.warehouse ? Number(form.warehouse) : null,
        dr_code: isDr ? form.dr_code.trim() : (editing !== 'new' && editing ? editing.profile.dr_code : ''),
        sales_channel: isDr ? form.sales_channel : '',
        supervisor: isDr && form.supervisor ? Number(form.supervisor) : null,
      },
    }
    if (editing === 'new' && form.password) body.password = form.password
    try {
      if (editing === 'new') {
        const res = await api.post<UserRow>('users/', body)
        setIssued({ name: `${res.data.first_name} ${res.data.last_name}`.trim(), username: res.data.username,
                    password: res.data.temporary_password ?? '' })
        setMessage(`${res.data.first_name || res.data.username} added.`)
      } else if (editing) {
        await api.patch(`users/${editing.id}/`, body)
        setMessage('Saved.')
      }
      setEditing(null)
      load()
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }

  async function resetPassword(u: UserRow) {
    const name = `${u.first_name} ${u.last_name}`.trim() || u.username
    if (!window.confirm(`Reset the password of ${name}? They will be signed out and must choose a new password at their next sign-in.`)) return
    setMessage(''); setError('')
    try {
      const res = await api.post(`users/${u.id}/reset-password/`, {})
      setIssued({ name, username: u.username, password: res.data.temporary_password })
      load()
    } catch (err) {
      setError(errorText(err))
    }
  }

  async function toggleBlock(u: UserRow) {
    const name = `${u.first_name} ${u.last_name}`.trim() || u.username
    if (u.is_active && !window.confirm(`Block ${name}? They are signed out at once and cannot sign in until unblocked. Their records stay.`)) return
    setMessage(''); setError('')
    try {
      await api.post(`users/${u.id}/${u.is_active ? 'block' : 'unblock'}/`)
      setMessage(`${name} ${u.is_active ? 'blocked' : 'unblocked'}.`)
      load()
    } catch (err) {
      setError(errorText(err))
    }
  }

  async function dismiss(u: UserRow) {
    await api.post(`users/${u.id}/dismiss-reset-request/`)
    load()
  }

  const set = (k: keyof FormState, v: string | boolean) => setForm((f) => ({ ...f, [k]: v }))

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold">Users</h1>
          <p className="text-sm text-slate-500">Add people, give them a role and branch, reset passwords, block access.</p>
        </div>
        <button className="btn-primary" onClick={() => open('new')}>Add user</button>
      </div>

      {message && <div className="rounded-lg bg-emerald-50 text-emerald-800 text-sm px-3 py-2">{message}</div>}
      {error && !editing && <div className="rounded-lg bg-red-50 text-red-700 text-sm px-3 py-2">{error}</div>}

      {issued && (
        <div className="card p-4 border-amber-300 bg-amber-50 space-y-1">
          <div className="font-medium">Temporary password for {issued.name || issued.username}</div>
          <div className="text-sm">Username: <span className="font-mono">{issued.username}</span></div>
          <div className="text-sm flex items-center gap-2">
            Password: <span className="font-mono text-lg tracking-wide bg-white px-2 rounded border">{issued.password}</span>
            <button className="btn-secondary py-1" onClick={() => navigator.clipboard?.writeText(issued.password)}>Copy</button>
          </div>
          <p className="text-xs text-slate-600">
            Shown only once. Give it to them in person or by phone; at their first sign-in they must choose their own password.
          </p>
          <button className="text-xs text-slate-500 hover:underline" onClick={() => setIssued(null)}>Done, hide it</button>
        </div>
      )}

      {requests.length > 0 && (
        <div className="card p-4 space-y-2">
          <div className="font-medium">Forgot-password requests</div>
          {requests.map((u) => (
            <div key={u.id} className="flex flex-wrap items-center gap-3 text-sm">
              <span className="font-medium">{`${u.first_name} ${u.last_name}`.trim() || u.username}</span>
              <span className="text-slate-500">({u.username}) asked {when(u.profile.reset_requested_at)}</span>
              <button className="btn-primary py-1" onClick={() => resetPassword(u)}>Reset password</button>
              <button className="text-slate-500 hover:underline" onClick={() => dismiss(u)}>Ignore</button>
            </div>
          ))}
        </div>
      )}

      {editing && (
        <form onSubmit={save} className="card p-5 space-y-4">
          <h2 className="font-medium">{editing === 'new' ? 'Add user' : `Edit ${editing.first_name || editing.username}`}</h2>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            <Field label="First name"><input className="input" value={form.first_name} onChange={(e) => set('first_name', e.target.value)} required /></Field>
            <Field label="Last name"><input className="input" value={form.last_name} onChange={(e) => set('last_name', e.target.value)} /></Field>
            <Field label="Username (for signing in)">
              <input className="input" value={form.username} onChange={(e) => set('username', e.target.value.replace(/\s/g, '').toLowerCase())}
                autoCapitalize="none" required />
            </Field>
            <Field label="Phone"><input className="input" value={form.phone} onChange={(e) => set('phone', e.target.value)} inputMode="tel" /></Field>
            <Field label="Email (optional)"><input className="input" type="email" value={form.email} onChange={(e) => set('email', e.target.value)} /></Field>
            <Field label="Role">
              <select className="input" value={form.role} onChange={(e) => set('role', e.target.value)}>
                <option value="">— no role —</option>
                {roles.map((r) => <option key={r.id} value={r.name}>{r.name}</option>)}
              </select>
            </Field>
            <Field label="Branch">
              <select className="input" value={form.warehouse} onChange={(e) => set('warehouse', e.target.value)}>
                <option value="">All branches</option>
                {warehouses.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
              </select>
            </Field>
            {form.role === DR_ROLE && (
              <>
                <Field label="DR code (BIZOM device)"><input className="input" value={form.dr_code} onChange={(e) => set('dr_code', e.target.value.toUpperCase())} placeholder="SGD_SGD_DR30" /></Field>
                <Field label="Channel">
                  <select className="input" value={form.sales_channel} onChange={(e) => set('sales_channel', e.target.value)}>
                    {CHANNELS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                  </select>
                </Field>
                <Field label="FSO">
                  <select className="input" value={form.supervisor} onChange={(e) => set('supervisor', e.target.value)}>
                    <option value="">—</option>
                    {fsos.map((f) => <option key={f.id} value={f.id}>{`${f.first_name} ${f.last_name}`.trim() || f.username}</option>)}
                  </select>
                </Field>
              </>
            )}
            {editing === 'new' && (
              <Field label="Temporary password (optional)">
                <input className="input" value={form.password} onChange={(e) => set('password', e.target.value)} placeholder="Leave blank to generate one" autoComplete="off" />
              </Field>
            )}
          </div>
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" className="mt-0.5" checked={form.is_admin} onChange={(e) => set('is_admin', e.target.checked)}
              disabled={editing !== 'new' && editing.id === me?.id} />
            <span>
              <span className="font-medium">Administrator</span>
              <span className="text-slate-500"> — full access to everything, and can add users, reset passwords and block people. Only for the owner and the system admin.</span>
            </span>
          </label>
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" className="mt-0.5" checked={form.can_manage_products || form.is_admin} disabled={form.is_admin}
              onChange={(e) => set('can_manage_products', e.target.checked)} />
            <span>
              <span className="font-medium">Can add products and rates</span>
              <span className="text-slate-500"> — add a new product (e.g. a new Velo) and change product rates, cost and DR commission
                (Brands &amp; SKUs). Rates drive every amount in the system, so only for the owner and Hamza bhai.</span>
            </span>
          </label>
          {error && <div className="rounded-lg bg-red-50 text-red-700 text-sm px-3 py-2">{error}</div>}
          <div className="flex gap-2">
            <button type="submit" className="btn-primary" disabled={busy}>{busy ? 'Saving...' : editing === 'new' ? 'Add user' : 'Save'}</button>
            <button type="button" className="btn-secondary" onClick={() => { setEditing(null); setError('') }}>Cancel</button>
          </div>
        </form>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <input className="input w-64" placeholder="Search name, username, DR code, phone" value={search} onChange={(e) => setSearch(e.target.value)} />
        <select className="input w-auto" value={roleFilter} onChange={(e) => setRoleFilter(e.target.value)}>
          <option value="">All roles</option>
          <option value="admin">Administrators</option>
          {roles.map((r) => <option key={r.id} value={r.name}>{r.name}</option>)}
        </select>
        <label className="flex items-center gap-1 text-sm text-slate-600">
          <input type="checkbox" checked={showBlocked} onChange={(e) => setShowBlocked(e.target.checked)} /> Show blocked
        </label>
        <span className="text-sm text-slate-500">{shown.length} users</span>
      </div>

      <div className="card overflow-auto">
        <table className="data-table text-sm">
          <thead>
            <tr><th>Name</th><th>Username</th><th>Role</th><th>Branch</th><th>Phone</th><th>Last sign-in</th><th>Status</th><th /></tr>
          </thead>
          <tbody>
            {shown.map((u) => (
              <tr key={u.id} className={u.is_active ? '' : 'text-slate-400'}>
                <td className="whitespace-nowrap font-medium">{`${u.first_name} ${u.last_name}`.trim() || '—'}</td>
                <td className="font-mono text-xs">{u.username}</td>
                <td className="whitespace-nowrap">
                  {u.roles.join(', ') || '—'}
                  {u.is_admin && <span className="badge bg-brand-100 text-brand-700 ml-1">Admin</span>}
                  {!u.is_admin && u.can_manage_products && <span className="badge bg-amber-100 text-amber-700 ml-1">Products &amp; rates</span>}
                  {u.profile?.dr_code && <div className="text-xs text-slate-400">{u.profile.dr_code}</div>}
                </td>
                <td className="whitespace-nowrap">{whName(u.profile?.warehouse ?? null)}</td>
                <td className="whitespace-nowrap">{u.profile?.phone || ''}</td>
                <td className="whitespace-nowrap">{when(u.last_login)}</td>
                <td className="whitespace-nowrap">
                  {!u.is_active ? <span className="badge bg-red-100 text-red-700">Blocked</span>
                    : !u.has_password ? <span className="badge bg-slate-100 text-slate-600">No sign-in yet</span>
                    : u.profile?.must_change_password ? <span className="badge bg-amber-100 text-amber-800">Temporary password</span>
                    : <span className="badge bg-emerald-100 text-emerald-700">Active</span>}
                  {u.profile?.reset_requested_at && u.is_active && <span className="badge bg-amber-100 text-amber-800 ml-1">Forgot password</span>}
                </td>
                <td className="whitespace-nowrap text-right space-x-2">
                  <button className="text-brand-600 hover:underline" onClick={() => open(u)}>Edit</button>
                  {u.is_active && (
                    <button className="text-brand-600 hover:underline" onClick={() => resetPassword(u)}>
                      {u.has_password ? 'Reset password' : 'Give sign-in'}
                    </button>
                  )}
                  {u.id !== me?.id && (
                    <button className={u.is_active ? 'text-red-600 hover:underline' : 'text-emerald-700 hover:underline'} onClick={() => toggleBlock(u)}>
                      {u.is_active ? 'Block' : 'Unblock'}
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="text-xs text-slate-500">
        Users are never deleted, so their sales, settlements and entries keep their name: block them instead.
        A reset signs the person out everywhere. &ldquo;No sign-in yet&rdquo; = loaded from BIZOM without a password;
        use &ldquo;Give sign-in&rdquo; when they need to use the system.
      </p>
    </div>
  )
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <label className="block text-sm font-medium mb-1">{label}</label>
      {children}
    </div>
  )
}
