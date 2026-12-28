import { useEffect, useState } from 'react'
import api from '../api/client'
import { useAuth } from '../context/AuthContext'
import type { Brand, Paginated, SKU } from '../types'
import { formatMoney } from '../utils/format'
import ProductSetup from '../components/ProductSetup'

export default function CatalogPage() {
  const [brands, setBrands] = useState<Brand[]>([])
  const [skus, setSkus] = useState<SKU[]>([])
  const [brandFilter, setBrandFilter] = useState<number | ''>('')
  const [loading, setLoading] = useState(true)
  const { me } = useAuth()
  // Hamza, 28 Dec 2026: new product and rates, for the owner and whoever has "Can add products and rates".
  const canManage = !!(me?.is_superuser || me?.can_manage_products)
  const [showForm, setShowForm] = useState(false)

  async function loadBrands() {
    const res = await api.get<Paginated<Brand> | Brand[]>('brands/', { params: { page_size: 200 } })
    setBrands(Array.isArray(res.data) ? res.data : res.data.results)
  }

  async function loadSkus() {
    setLoading(true)
    try {
      const res = await api.get<Paginated<SKU> | SKU[]>('skus/', {
        params: { page_size: 200, brand: brandFilter || undefined },
      })
      setSkus(Array.isArray(res.data) ? res.data : res.data.results)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => { loadBrands() }, [])
  useEffect(() => { loadSkus() }, [brandFilter])

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-xl font-semibold">Brands &amp; SKUs</h1>
          <p className="text-sm text-slate-500">{brands.length} brands &middot; {skus.length} SKUs shown</p>
        </div>
        {canManage && <button className="btn-primary" onClick={() => setShowForm((s) => !s)}>
          {showForm ? 'Close' : '+ New product / change rates'}
        </button>}
      </div>

      {showForm && canManage && <ProductSetup onSaved={loadSkus} />}

      <div className="flex items-center gap-3">
        <select className="input max-w-xs" value={brandFilter} onChange={(e) => setBrandFilter(e.target.value ? Number(e.target.value) : '')}>
          <option value="">All brands</option>
          {brands.map((b) => <option key={b.id} value={b.id}>{b.name} ({b.sku_count})</option>)}
        </select>
      </div>

      <div className="card overflow-x-auto">
        <table className="data-table">
          <thead>
            <tr>
              <th>Code</th><th>Name</th><th>Brand</th><th>Pack</th><th>Sticks/pack</th><th>Cost price</th><th>Status</th>
            </tr>
          </thead>
          <tbody>
            {loading ? (
              <tr><td colSpan={7} className="text-center text-slate-400 py-6">Loading...</td></tr>
            ) : skus.length === 0 ? (
              <tr><td colSpan={7} className="text-center text-slate-400 py-6">No SKUs found.</td></tr>
            ) : skus.map((sku) => (
              <tr key={sku.id}>
                <td className="font-mono text-xs">{sku.code}</td>
                <td>{sku.name}</td>
                <td>{sku.brand_name}</td>
                <td>{sku.pack_size}</td>
                <td>{sku.sticks_per_pack}</td>
                <td>Rs {formatMoney(sku.current_cost_price)}</td>
                <td>
                  <span className={`badge ${sku.status === 'ACTIVE' ? 'bg-emerald-100 text-emerald-700' : 'bg-slate-200 text-slate-600'}`}>
                    {sku.status}
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}
