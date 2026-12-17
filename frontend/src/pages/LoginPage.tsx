import { useState, type FormEvent } from 'react'
import { useNavigate } from 'react-router-dom'
import axios from 'axios'
import api from '../api/client'
import { useAuth } from '../context/AuthContext'

export default function LoginPage() {
  const { login } = useAuth()
  const navigate = useNavigate()
  const [mode, setMode] = useState<'login' | 'forgot'>('login')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [submitting, setSubmitting] = useState(false)

  async function handleSubmit(e: FormEvent) {
    e.preventDefault()
    setError('')
    setSubmitting(true)
    try {
      await login(username.trim(), password)
      navigate('/')
    } catch (err) {
      setError(axios.isAxiosError(err) && err.response?.status === 429
        ? 'Too many attempts. Please wait a minute and try again.'
        : 'Invalid username or password.')
    } finally {
      setSubmitting(false)
    }
  }

  async function handleForgot(e: FormEvent) {
    e.preventDefault()
    setError('')
    setSubmitting(true)
    try {
      const res = await api.post('auth/password-reset-request/', { username: username.trim() })
      setNotice(res.data.detail)
      setMode('login')
    } catch (err) {
      setError(axios.isAxiosError(err) && err.response?.status === 429
        ? 'Too many requests. Please contact the administrator directly.'
        : 'Could not send the request. Please contact the administrator.')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="min-h-screen flex items-center justify-center bg-slate-100 px-4">
      <div className="card w-full max-w-sm p-8">
        <div className="text-center mb-6">
          <div className="text-xl font-semibold">Mumtaz &amp; Co</div>
          <div className="text-sm text-slate-500">Distribution ERP</div>
        </div>
        {notice && <div className="mb-4 rounded-lg bg-emerald-50 text-emerald-800 text-sm px-3 py-2">{notice}</div>}
        {mode === 'login' ? (
          <form onSubmit={handleSubmit} className="space-y-4">
            <div>
              <label className="block text-sm font-medium mb-1" htmlFor="username">Username</label>
              <input id="username" className="input" value={username} onChange={(e) => setUsername(e.target.value)}
                autoComplete="username" autoCapitalize="none" required />
            </div>
            <div>
              <label className="block text-sm font-medium mb-1" htmlFor="password">Password</label>
              <input id="password" type="password" className="input" value={password}
                onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" required />
            </div>
            {error && <div className="text-sm text-red-600">{error}</div>}
            <button type="submit" className="btn-primary w-full" disabled={submitting}>
              {submitting ? 'Signing in...' : 'Sign in'}
            </button>
            <button type="button" className="w-full text-sm text-brand-600 hover:underline"
              onClick={() => { setMode('forgot'); setError(''); setNotice('') }}>
              Forgot password?
            </button>
          </form>
        ) : (
          <form onSubmit={handleForgot} className="space-y-4">
            <p className="text-sm text-slate-600">
              Enter your username. The administrator will be told and will give you a temporary password;
              you then choose your own when you sign in.
            </p>
            <div>
              <label className="block text-sm font-medium mb-1" htmlFor="forgot-username">Username</label>
              <input id="forgot-username" className="input" value={username} onChange={(e) => setUsername(e.target.value)}
                autoComplete="username" autoCapitalize="none" required />
            </div>
            {error && <div className="text-sm text-red-600">{error}</div>}
            <button type="submit" className="btn-primary w-full" disabled={submitting}>
              {submitting ? 'Sending...' : 'Ask the administrator to reset it'}
            </button>
            <button type="button" className="w-full text-sm text-slate-500 hover:underline"
              onClick={() => { setMode('login'); setError('') }}>
              Back to sign in
            </button>
          </form>
        )}
      </div>
    </div>
  )
}
