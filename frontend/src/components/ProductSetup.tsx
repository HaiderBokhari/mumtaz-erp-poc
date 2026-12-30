import { useEffect, useState, type FormEvent } from 'react'
import api from '../api/client'

/**
 * New product and rates (Hamza, 28 Dec 2026: a new Velo 8 mg, with its rates and commission).
 * A new Velo, or new rates / cost / DR commission for any product from a date. The owner and
 * anyone given "Can add products and rates" on the Users screen. Backend: catalog/products.py.
 */

interface ChannelType { key: string; label: string }
interface Product { id: number; code: string; name: string; category: string }
interface Detail {
  id: number; code: string; name: string; cost_price: string
  rates: Record<string, { non_filer?: string; filer?: string }>
  commission: { retail: string; scattered: string }
}
type Rates = Record<string, { non_filer: string; filer: string }>

const today = () => new Date().toLocaleDateString('en-CA')

function velo(flavour: string, mg: string, nano: boolean) {
  const f = flavour.trim().split(/\s+/).filter(Boolean)
  const name = `VELO ${f.join(' ')} ${mg}MG${nano ? ' - Nano - 15s' : ''}`
  const code = `VELO-${f.map((w) => w[0]?.toUpperCase() ?? '').join('') || 'X'}${mg}M${nano ? 'N15S' : ''}`
  const column = `${f.map((w) => w[0].toUpperCase() + w.slice(1).toLowerCase()).join(' ')}${nano ? ' Nano' : ''} ${mg}mg`
  return { name, code, column }
}

export default function ProductSetup({ onSaved }: { onSaved: () => void }) {
  const [mode, setMode] = useState<'new' | 'fmc' | 'change'>('new')
  // New cigarette (Hamza, 30 Dec 2026).
  const [brands, setBrands] = useState<string[]>([])
  const [brand, setBrand] = useState('')
  const [column, setColumn] = useState('')
  const [types, setTypes] = useState<ChannelType[]>([])
  const [products, setProducts] = useState<Product[]>([])
  const [skuId, setSkuId] = useState('')
  const [flavour, setFlavour] = useState('')
  const [mg, setMg] = useState('')
  const [nano, setNano] = useState(false)
  const [bizomName, setBizomName] = useState('')
  const [code, setCode] = useState('')
  const [from, setFrom] = useState(today())
  const [cost, setCost] = useState('')
  const [rates, setRates] = useState<Rates>({})
  const [retail, setRetail] = useState('')
  const [scattered, setScattered] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')

  const load = () => api.get<{ channel_types: ChannelType[]; products: Product[]; brands?: string[] }>('product-setup/').then((r) => {
    setTypes(r.data.channel_types)
    setBrands(r.data.brands ?? [])
    setProducts(r.data.products)
  })
  useEffect(() => { load().catch(() => setError('Could not load the product list.')) }, [])

  const blankRates = (): Rates => Object.fromEntries(types.map((t) => [t.key, { non_filer: '', filer: '' }]))
  function reset(next: 'new' | 'fmc' | 'change') {
    setMode(next); setError(''); setMessage(''); setSkuId(''); setFlavour(''); setMg(''); setNano(false); setBrand(''); setColumn('')
    setBizomName(''); setCode(''); setCost(''); setRates(blankRates()); setRetail(''); setScattered(''); setFrom(today())
  }
  useEffect(() => { setRates(blankRates()) }, [types])  // eslint-disable-line react-hooks/exhaustive-deps

  // Changing rates: start from the product's current figures.
  useEffect(() => {
    if (mode !== 'change' || !skuId) return
    api.get<Detail>('product-setup/', { params: { sku: skuId, date: from } }).then((r) => {
      const d = r.data
      setCost(d.cost_price)
      setRates(Object.fromEntries(types.map((t) => [t.key, {
        non_filer: d.rates[t.key]?.non_filer ?? '', filer: d.rates[t.key]?.filer ?? '',
      }])))
      setRetail(d.commission.retail); setScattered(d.commission.scattered)
    }).catch(() => setError('Could not load that product.'))
  }, [mode, skuId]) // eslint-disable-line react-hooks/exhaustive-deps

  const auto = mg && flavour.trim() ? velo(flavour, mg, nano) : null
  const setRate = (k: string, side: 'non_filer' | 'filer', v: string) => setRates((r) => ({ ...r, [k]: { ...r[k], [side]: v } }))

  async function save(e: FormEvent) {
    e.preventDefault()
    setBusy(true); setError(''); setMessage('')
    try {
      const body: Record<string, unknown> = {
        effective_from: from, cost_price: cost, rates,
        commission: { retail, scattered },
        ...(mode === 'new'
          ? { new: { flavour, mg, nano, bizom_name: bizomName.trim(), code: code.trim() } }
          : mode === 'fmc'
            ? { new: { kind: 'fmc', brand, bizom_name: bizomName.trim(), column: column.trim(), code: code.trim() } }
            : { sku: Number(skuId) }),
      }
      const r = await api.post<{ product: Detail; changes: string[] }>('product-setup/', body)
      setMessage(r.data.changes.length
        ? `Saved ${r.data.product.name}: ${r.data.changes.join('; ')}.`
        : `Nothing changed for ${r.data.product.name}.`)
      await load()
      onSaved()
      if (mode !== 'change') { setMode('change'); setSkuId(String(r.data.product.id)) }
    } catch (err: any) {
      setError(err?.response?.data?.detail ?? 'Could not save.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <form onSubmit={save} className="card p-4 space-y-4">
      <div className="flex gap-2">
        <button type="button" className={mode === 'new' ? 'btn-primary' : 'btn-secondary'} onClick={() => reset('new')}>New Velo product</button>
        <button type="button" className={mode === 'fmc' ? 'btn-primary' : 'btn-secondary'} onClick={() => reset('fmc')}>New cigarette product</button>
        <button type="button" className={mode === 'change' ? 'btn-primary' : 'btn-secondary'} onClick={() => reset('change')}>Change rates / commission</button>
      </div>

      {mode === 'new' ? (
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3 items-end">
          <label className="text-sm">Flavour<input className="input" value={flavour} onChange={(e) => setFlavour(e.target.value)} placeholder="e.g. Polar Mint" required /></label>
          <label className="text-sm">Strength (mg)<input className="input" type="number" min="1" value={mg} onChange={(e) => setMg(e.target.value)} placeholder="e.g. 8" required /></label>
          <label className="text-sm flex items-center gap-2 pb-2"><input type="checkbox" checked={nano} onChange={(e) => setNano(e.target.checked)} /> Nano (15 pouches a can)</label>
          <div className="text-sm text-slate-500 pb-2">{auto ? <>Sale File column: <b className="text-slate-800">{auto.column}</b></> : 'Type the flavour and mg'}</div>
          <label className="text-sm md:col-span-2">Name in BIZOM<input className="input" value={bizomName} onChange={(e) => setBizomName(e.target.value)} placeholder={auto?.name ?? 'VELO Polar Mint 8MG'} />
            <span className="text-xs text-slate-500">Leave blank to use {auto ? `"${auto.name}"` : 'the usual BIZOM form'}; type it exactly as BIZOM shows it if different.</span></label>
          <label className="text-sm">Code<input className="input" value={code} onChange={(e) => setCode(e.target.value)} placeholder={auto?.code ?? 'VELO-PM8M'} /></label>
        </div>
      ) : mode === 'fmc' ? (
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3 items-end">
          <label className="text-sm">Brand
            <input className="input" list="fmc-brands" value={brand} onChange={(e) => setBrand(e.target.value)} placeholder="e.g. Lucky Strike" required />
            <datalist id="fmc-brands">{brands.map((b) => <option key={b} value={b} />)}</datalist>
          </label>
          <label className="text-sm md:col-span-2">Name in BIZOM<input className="input" value={bizomName} onChange={(e) => setBizomName(e.target.value)} placeholder="e.g. Lucky Strike Berry KS 20/200" required />
            <span className="text-xs text-slate-500">Type it exactly as BIZOM shows it, so BIZOM invoices match.</span></label>
          <label className="text-sm">Sale File column name<input className="input" value={column} onChange={(e) => setColumn(e.target.value)} placeholder="e.g. Lucky Strike Berry" />
            <span className="text-xs text-slate-500">Short name; blank = the BIZOM name.</span></label>
          <label className="text-sm">Code (PTC code, optional)<input className="input" value={code} onChange={(e) => setCode(e.target.value)} placeholder="made from the name" /></label>
        </div>
      ) : (
        <label className="text-sm block max-w-xl">Product
          <select className="input" value={skuId} onChange={(e) => setSkuId(e.target.value)} required>
            <option value="">Pick a product…</option>
            {['FMC', 'NC'].map((cat) => (
              <optgroup key={cat} label={cat === 'FMC' ? 'Cigarettes' : 'Velo'}>
                {products.filter((p) => p.category === cat).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </optgroup>
            ))}
          </select>
        </label>
      )}

      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <label className="text-sm">From date<input className="input" type="date" value={from} onChange={(e) => setFrom(e.target.value)} required /></label>
        <label className="text-sm">Cost (PTC invoice rate per M)<input className="input" type="number" step="0.01" min="0" value={cost} onChange={(e) => setCost(e.target.value)} required={mode !== 'change'} /></label>
        <label className="text-sm">DR commission per M, retail<input className="input" type="number" step="0.01" min="0" value={retail} onChange={(e) => setRetail(e.target.value)} /></label>
        <label className="text-sm">DR commission per M, scattered<input className="input" type="number" step="0.01" min="0" value={scattered} onChange={(e) => setScattered(e.target.value)} /></label>
      </div>

      <table className="data-table max-w-2xl">
        <thead><tr><th>BIZOM rate per M</th><th className="text-right">Non-filer</th><th className="text-right">Filer</th></tr></thead>
        <tbody>
          {types.map((t) => (
            <tr key={t.key}>
              <td>{t.label}</td>
              <td className="px-1"><input className="input text-right" type="number" step="0.01" min="0" value={rates[t.key]?.non_filer ?? ''}
                onChange={(e) => setRate(t.key, 'non_filer', e.target.value)} required={mode !== 'change'} /></td>
              <td className="px-1"><input className="input text-right" type="number" step="0.01" min="0" value={rates[t.key]?.filer ?? ''}
                onChange={(e) => setRate(t.key, 'filer', e.target.value)} placeholder="same" /></td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="text-xs text-slate-500 max-w-3xl">
        The Sale File prices each sale from the non-filer rate (DD / VDD for retail, UWS / RWS for scattered); a blank filer rate
        is the same as non-filer. Rates apply from the date chosen; earlier days keep their old rates. A new Velo or cigarette appears
        in the Sale File, Closing DSR, godown sheet and the BIZOM closing on hand list by itself, as its own column.
      </p>

      {error && <div className="rounded-lg bg-red-50 text-red-700 text-sm px-3 py-2">{error}</div>}
      {message && <div className="rounded-lg bg-emerald-50 text-emerald-700 text-sm px-3 py-2">{message}</div>}
      <button type="submit" className="btn-primary" disabled={busy}>{busy ? 'Saving…' : mode !== 'change' ? 'Add product' : 'Save rates'}</button>
    </form>
  )
}
