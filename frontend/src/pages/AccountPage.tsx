import { useState, type FormEvent } from 'react'
import axios from 'axios'
import api, { setTokens } from '../api/client'
import { useAuth } from '../context/AuthContext'

function errorText(err: unknown) {
  if (axios.isAxiosError(err) && err.response?.data && typeof err.response.data === 'object') {
    return Object.values(err.response.data as Record<string, string | string[]>).flat().join(' ')
  }
  return 'Something went wrong. Please try again.'
}

/** My account: every user changes their own password and can sign out other devices. */
export default function AccountPage() {
  const { me, refreshMe } = useAuth()
  const [current, setCurrent] = useState('')
  const [next, setNext] = useState('')
  const [confirm, setConfirm] = useState('')
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const mustChange = !!me?.profile?.must_change_password

  async function changePassword(e: FormEvent) {
    e.preventDefault()
    setMessage('')
    setError('')
    if (next !== confirm) {
      setError('The new password and its confirmation do not match.')
      return
    }
    setBusy(true)
    try {
      const res = await api.post('me/change-password/', { current_password: current, new_password: next })
      setTokens(res.data.access, res.data.refresh)
      setCurrent(''); setNext(''); setConfirm('')
      await refreshMe()
      setMessage('Password changed. You have been signed out on every other device.')
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }

  async function signOutOthers() {
    setMessage('')
    setError('')
    try {
      const res = await api.post('me/sign-out-everywhere/')
      setTokens(res.data.access, res.data.refresh)
      setMessage('Signed out on every other device.')
    } catch (err) {
      setError(errorText(err))
    }
  }

  return (
    <div className="space-y-4 max-w-xl">
      <h1 className="text-xl font-semibold">My account</h1>
      {mustChange && (
        <div className="rounded-lg bg-amber-50 text-amber-900 text-sm px-3 py-2">
          You signed in with a temporary password. Please choose your own password to continue.
        </div>
      )}
      {message && <div className="rounded-lg bg-emerald-50 text-emerald-800 text-sm px-3 py-2">{message}</div>}
      {error && <div className="rounded-lg bg-red-50 text-red-700 text-sm px-3 py-2">{error}</div>}

      <div className="card p-5 text-sm grid grid-cols-[8rem_1fr] gap-y-1">
        <div className="text-slate-500">Name</div><div>{me?.first_name} {me?.last_name}</div>
        <div className="text-slate-500">Username</div><div>{me?.username}</div>
        <div className="text-slate-500">Role</div><div>{me?.roles.join(', ') || (me?.is_superuser ? 'Owner' : '—')}</div>
        {me?.is_staff && <><div className="text-slate-500">Access</div><div>Administrator (manages users)</div></>}
      </div>

      <form onSubmit={changePassword} className="card p-5 space-y-3">
        <h2 className="font-medium">Change password</h2>
        <div>
          <label className="block text-sm font-medium mb-1" htmlFor="current">
            {mustChange ? 'Temporary password' : 'Current password'}
          </label>
          <input id="current" type="password" className="input" value={current} onChange={(e) => setCurrent(e.target.value)}
            autoComplete="current-password" required />
        </div>
        <div>
          <label className="block text-sm font-medium mb-1" htmlFor="new">New password</label>
          <input id="new" type="password" className="input" value={next} onChange={(e) => setNext(e.target.value)}
            autoComplete="new-password" minLength={8} required />
          <p className="text-xs text-slate-500 mt-1">At least 8 characters, not only numbers, not a common password and not like your name.</p>
        </div>
        <div>
          <label className="block text-sm font-medium mb-1" htmlFor="confirm">Confirm new password</label>
          <input id="confirm" type="password" className="input" value={confirm} onChange={(e) => setConfirm(e.target.value)}
            autoComplete="new-password" required />
        </div>
        <button type="submit" className="btn-primary" disabled={busy}>{busy ? 'Saving...' : 'Change password'}</button>
      </form>

      {!mustChange && (
        <div className="card p-5 space-y-2">
          <h2 className="font-medium">Other devices</h2>
          <p className="text-sm text-slate-600">
            Lost a phone, or signed in on someone else&rsquo;s computer? Sign out everywhere except here.
          </p>
          <button className="btn-secondary" onClick={signOutOthers}>Sign out all other devices</button>
        </div>
      )}
    </div>
  )
}
