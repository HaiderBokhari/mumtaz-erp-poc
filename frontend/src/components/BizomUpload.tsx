import { ChangeEvent, useState } from 'react'
import api from '../api/client'

interface SkuOption { id: number; name: string }
interface UnknownSku { name: string; m: string }
interface Result {
  file: string
  kind: 'orders' | 'outlets'
  // orders
  rows_in_file?: number
  orders_in_file?: number
  orders_added?: number
  volume_added_m?: string
  orders_already_in?: number
  orders_cancelled?: number
  orders_held?: number
  dates?: string[]
  unknown_skus?: UnknownSku[]
  bad_dates?: number
  // both
  outlets_added?: number
  unknown_drs?: ({ code: string; orders: number } | string)[]
  // outlets
  outlets_in_file?: number
  outlets_updated?: number
}
interface FileState { name: string; status: 'waiting' | 'uploading' | 'done' | 'failed'; result?: Result; error?: string }

const fmt = (v: string | number | undefined) => Number(v || 0).toLocaleString('en-PK', { maximumFractionDigits: 2 })

/**
 * Upload BIZOM's own reports as downloaded (team request 12 Dec 2026): the Outlet Order By SKU
 * Report (.zip or .csv) for invoices and the Customer List Report (.csv) for outlets. Several files
 * can be picked at once; invoices already in the system are skipped.
 */
export default function BizomUpload({ skus, onDone }: { skus: SkuOption[]; onDone: () => void }) {
  const [files, setFiles] = useState<FileState[]>([])
  const [mapping, setMapping] = useState<Record<string, string>>({})
  const [mapped, setMapped] = useState<Record<string, string>>({})
  const busy = files.some((f) => f.status === 'uploading' || f.status === 'waiting')

  async function upload(e: ChangeEvent<HTMLInputElement>) {
    const picked = Array.from(e.target.files ?? [])
    e.target.value = ''
    if (!picked.length) return
    // Outlets first, so outlets new in BIZOM get their full details before their invoices come in.
    picked.sort((a, b) => Number(!/customer/i.test(a.name)) - Number(!/customer/i.test(b.name)))
    setFiles(picked.map((f) => ({ name: f.name, status: 'waiting' })))
    for (let i = 0; i < picked.length; i++) {
      setFiles((xs) => xs.map((x, j) => (j === i ? { ...x, status: 'uploading' } : x)))
      const data = new FormData()
      data.append('file', picked[i])
      try {
        const res = await api.post<Result>('sales-orders/upload_bizom/', data, {
          headers: { 'Content-Type': 'multipart/form-data' }, timeout: 0,
        })
        setFiles((xs) => xs.map((x, j) => (j === i ? { ...x, status: 'done', result: res.data } : x)))
      } catch (err: any) {
        const msg = err?.response?.data?.detail || 'Upload failed. Check it is the BIZOM report as downloaded.'
        setFiles((xs) => xs.map((x, j) => (j === i ? { ...x, status: 'failed', error: msg } : x)))
      }
    }
    onDone()
  }

  async function mapSku(name: string) {
    const sku = mapping[name]
    if (!sku) return
    const res = await api.post('sales-orders/map_bizom_sku/', { name, sku })
    setMapped((m) => ({ ...m, [name]: res.data.sku_name }))
  }

  const unknownSkus = files.flatMap((f) => f.result?.unknown_skus ?? [])
  const pendingMaps = unknownSkus.filter((u) => !mapped[u.name])

  return (
    <div className="card p-4 space-y-3">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="font-medium">Upload BIZOM reports</h2>
          <p className="text-sm text-slate-500 max-w-2xl">
            Upload the reports exactly as downloaded from BIZOM, no editing needed:
            <b> Outlet Order By SKU Report</b> (the .zip or .csv) for invoices, and <b>Customer List Report</b> (.csv) when
            outlets are added or changed. You can pick several files together. Invoices already in the system are skipped,
            so uploading the same file twice is safe. RTM, Scorecard and Company vs Actual update straight away.
          </p>
        </div>
        <label className={`btn-primary cursor-pointer ${busy ? 'opacity-60 pointer-events-none' : ''}`}>
          {busy ? 'Uploading...' : 'Choose BIZOM files'}
          <input type="file" multiple accept=".csv,.zip" className="hidden" onChange={upload} />
        </label>
      </div>

      {files.map((f, i) => (
        <div key={i} className="rounded-lg border border-slate-200 px-3 py-2 text-sm">
          <div className="flex items-center justify-between gap-2">
            <span className="font-medium truncate">{f.name}</span>
            <span className={f.status === 'failed' ? 'text-red-600' : f.status === 'done' ? 'text-emerald-700' : 'text-slate-500'}>
              {f.status === 'waiting' ? 'Waiting' : f.status === 'uploading' ? 'Uploading…' : f.status === 'failed' ? 'Failed' : 'Done'}
            </span>
          </div>
          {f.error && <div className="text-red-600 mt-1">{f.error}</div>}
          {f.result?.kind === 'orders' && (
            <div className="text-slate-600 mt-1">
              {fmt(f.result.orders_added)} new invoice{f.result.orders_added === 1 ? '' : 's'} added ({fmt(f.result.volume_added_m)} M
              {f.result.dates?.length ? `, ${f.result.dates.join(' to ')}` : ''}); {fmt(f.result.orders_already_in)} already in.
              {!!f.result.orders_cancelled && ` ${f.result.orders_cancelled} cancelled in BIZOM, cancelled here too.`}
              {!!f.result.outlets_added && ` ${f.result.outlets_added} new outlet(s) added from the invoices; upload the Customer List Report to fill in their details.`}
 {!!f.result.orders_held && ` ${fmt(f.result.orders_held)} invoice(s) held back: they have a SKU not in the system (see below).`}
              {!!f.result.bad_dates && ` ${f.result.bad_dates} invoice(s) skipped: date not readable.`}
            </div>
          )}
          {f.result?.kind === 'outlets' && (
            <div className="text-slate-600 mt-1">
              {fmt(f.result.outlets_in_file)} outlets in the file: {fmt(f.result.outlets_added)} added, {fmt(f.result.outlets_updated)} updated.
            </div>
          )}
          {!!f.result?.unknown_drs?.length && (
            <div className="text-amber-700 mt-1">
              DR code not in the system, left out:{' '}
              {f.result.unknown_drs.map((d) => (typeof d === 'string' ? d : `${d.code} (${d.orders} invoices)`)).join(', ')}.
              Add the DR (or tell Haider), then upload the file again.
            </div>
          )}
        </div>
      ))}

      {unknownSkus.length > 0 && (
        <div className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm space-y-2">
          <div className="text-amber-900">
            These BIZOM SKU names are not in the system, so the invoices with them were held back. Pick the SKU each one counts under
            (for example a Music Edition pack under its normal variant), then upload the same file again: the held invoices
            are added complete.
          </div>
          {unknownSkus.map((u) => (
            <div key={u.name} className="flex flex-wrap items-center gap-2">
              <span className="min-w-[16rem] font-medium">{u.name}</span>
              <span className="text-slate-500 w-20">{fmt(u.m)} M</span>
              {mapped[u.name] ? (
                <span className="text-emerald-700">Counts as {mapped[u.name]}</span>
              ) : (
                <>
                  <select className="input w-auto py-1" value={mapping[u.name] ?? ''}
                    onChange={(e) => setMapping((m) => ({ ...m, [u.name]: e.target.value }))}>
                    <option value="">Count it as…</option>
                    {skus.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                  </select>
                  <button className="btn-secondary py-1" disabled={!mapping[u.name]} onClick={() => mapSku(u.name)}>Save</button>
                </>
              )}
            </div>
          ))}
          {unknownSkus.length > 0 && pendingMaps.length === 0 && (
            <div className="text-emerald-800">All mapped. Upload the same order file again to add the held invoices.</div>
          )}
          <div className="text-xs text-amber-800">If it is a brand-new SKU, add it under Brands &amp; SKUs first (or tell Haider).</div>
        </div>
      )}
    </div>
  )
}
