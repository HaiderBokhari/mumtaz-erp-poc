/**
 * Excel (.xlsx) download for the report pages (client request 16 Dec 2026:
 * "how can I download this report in Excel?"). Written by hand, with no
 * library: an .xlsx file is a zip of a few XML files, stored uncompressed.
 */

export type CellValue = string | number | null | undefined
export interface Sheet {
  name: string
  rows: CellValue[][]
  /** Rows (0-based) shown bold, e.g. headers and totals. */
  boldRows?: number[]
  merges?: { r: number; c: number; rows: number; cols: number }[]
  /** Rows / columns kept in view when scrolling (header rows, name column). */
  freeze?: { rows: number; cols: number }
}

const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
    // Characters XML does not allow.
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')

function colName(i: number) {
  let s = ''
  for (i += 1; i > 0; i = Math.floor((i - 1) / 26)) s = String.fromCharCode(65 + ((i - 1) % 26)) + s
  return s
}

/** A number as shown on screen ("1,23,456.50", "-1,200", "(300)", "95%") or null if it is text. */
export function parseNumber(text: string): number | null {
  let t = text.trim().replace(/−/g, '-').replace(/^Rs\.?\s*/i, '')
  let neg = false
  if (/^\(.*\)$/.test(t)) { neg = true; t = t.slice(1, -1) }
  if (!/^-?[\d,]*\.?\d+$/.test(t) || !/\d/.test(t)) return null
  const n = Number(t.replace(/,/g, ''))
  return Number.isFinite(n) ? (neg ? -n : n) : null
}

function sheetXml(sheet: Sheet) {
  const bold = new Set(sheet.boldRows ?? [])
  const widths: number[] = []
  const rows = sheet.rows.map((row, r) => {
    const cells = row.map((v, c) => {
      if (v === null || v === undefined || v === '') return ''
      const ref = `${colName(c)}${r + 1}`
      const style = bold.has(r) ? ' s="1"' : ''
      const len = typeof v === 'number' ? String(v).length + 2 : Math.min(String(v).length, 40)
      widths[c] = Math.max(widths[c] ?? 6, len + 1)
      if (typeof v === 'number') return `<c r="${ref}"${style}><v>${v}</v></c>`
      return `<c r="${ref}" t="inlineStr"${style}><is><t xml:space="preserve">${esc(v)}</t></is></c>`
    }).join('')
    return `<row r="${r + 1}">${cells}</row>`
  }).join('')
  const cols = widths.length
    ? `<cols>${widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w ?? 8}" customWidth="1"/>`).join('')}</cols>`
    : ''
  const f = sheet.freeze
  const pane = f && (f.rows || f.cols)
    ? `<sheetViews><sheetView workbookViewId="0"><pane${f.cols ? ` xSplit="${f.cols}"` : ''}${f.rows ? ` ySplit="${f.rows}"` : ''} topLeftCell="${colName(f.cols)}${f.rows + 1}" state="frozen"/></sheetView></sheetViews>`
    : ''
  const merges = (sheet.merges ?? []).filter((m) => m.rows > 1 || m.cols > 1)
  const mergeXml = merges.length
    ? `<mergeCells count="${merges.length}">${merges.map((m) =>
      `<mergeCell ref="${colName(m.c)}${m.r + 1}:${colName(m.c + m.cols - 1)}${m.r + m.rows}"/>`).join('')}</mergeCells>`
    : ''
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${pane}${cols}<sheetData>${rows}</sheetData>${mergeXml}</worksheet>`
}

function sheetNames(sheets: Sheet[]) {
  const used = new Set<string>()
  return sheets.map((s, i) => {
    const base = (s.name || `Sheet${i + 1}`).replace(/[\\/?*[\]:]/g, ' ').trim().slice(0, 28) || `Sheet${i + 1}`
    let name = base
    for (let n = 2; used.has(name.toLowerCase()); n++) name = `${base} ${n}`
    used.add(name.toLowerCase())
    return name
  })
}

// ---- zip (stored, no compression) ----
const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()

function crc32(data: Uint8Array) {
  let c = 0xffffffff
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function zip(files: { name: string; data: string }[]): Blob {
  const enc = new TextEncoder()
  const parts: Uint8Array[] = []
  const central: Uint8Array[] = []
  let offset = 0
  const now = new Date()
  const time = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1)
  const date = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate()
  for (const f of files) {
    const name = enc.encode(f.name)
    const data = enc.encode(f.data)
    const crc = crc32(data)
    const local = new DataView(new ArrayBuffer(30))
    local.setUint32(0, 0x04034b50, true)
    local.setUint16(4, 20, true)
    local.setUint16(6, 0x0800, true)
    local.setUint16(8, 0, true)
    local.setUint16(10, time, true)
    local.setUint16(12, date, true)
    local.setUint32(14, crc, true)
    local.setUint32(18, data.length, true)
    local.setUint32(22, data.length, true)
    local.setUint16(26, name.length, true)
    local.setUint16(28, 0, true)
    const cd = new DataView(new ArrayBuffer(46))
    cd.setUint32(0, 0x02014b50, true)
    cd.setUint16(4, 20, true)
    cd.setUint16(6, 20, true)
    cd.setUint16(8, 0x0800, true)
    cd.setUint16(10, 0, true)
    cd.setUint16(12, time, true)
    cd.setUint16(14, date, true)
    cd.setUint32(16, crc, true)
    cd.setUint32(20, data.length, true)
    cd.setUint32(24, data.length, true)
    cd.setUint16(28, name.length, true)
    cd.setUint32(42, offset, true)
    parts.push(new Uint8Array(local.buffer), name, data)
    central.push(new Uint8Array(cd.buffer), name)
    offset += 30 + name.length + data.length
  }
  const cdSize = central.reduce((s, p) => s + p.length, 0)
  const end = new DataView(new ArrayBuffer(22))
  end.setUint32(0, 0x06054b50, true)
  end.setUint16(8, files.length, true)
  end.setUint16(10, files.length, true)
  end.setUint32(12, cdSize, true)
  end.setUint32(16, offset, true)
  return new Blob([...parts, ...central, new Uint8Array(end.buffer)] as BlobPart[],
    { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' })
}

export function workbookBlob(sheets: Sheet[]): Blob {
  const names = sheetNames(sheets)
  const files = [
    {
      name: '[Content_Types].xml',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${
  sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')}</Types>`,
    },
    {
      name: '_rels/.rels',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    },
    {
      name: 'xl/workbook.xml',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${
  names.map((n, i) => `<sheet name="${esc(n)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>`,
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${
  sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')
}<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`,
    },
    {
      name: 'xl/styles.xml',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`,
    },
    ...sheets.map((s, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, data: sheetXml(s) })),
  ]
  return zip(files)
}

export function downloadXlsx(filename: string, sheets: Sheet[]) {
  const blob = workbookBlob(sheets)
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = `${filename.replace(/[\\/:*?"<>|]/g, ' ').trim() || 'report'}.xlsx`
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

/** The text of a cell as the user sees it: typed values for inputs, lines joined with a space. */
function cellText(el: HTMLElement): string {
  const clone = el.cloneNode(true) as HTMLElement
  const inputs = el.querySelectorAll('input, select, textarea')
  clone.querySelectorAll('input, select, textarea').forEach((node, i) => {
    const src = inputs[i] as HTMLInputElement
    node.replaceWith(document.createTextNode(src.value ?? ''))
  })
  clone.querySelectorAll('.no-print, button').forEach((n) => n.remove())
  // Block children (e.g. a DR's name over their code) become separate words.
  clone.querySelectorAll('div, br, p').forEach((n) => n.prepend(document.createTextNode(' ')))
  return (clone.textContent ?? '').replace(/\s+/g, ' ').trim()
}

/**
 * Appends an HTML table to ``sheet`` as it appears on screen: spanned header
 * cells become merged cells, numbers become numbers (so they can be summed),
 * header and footer rows are bold.
 */
export function appendTable(sheet: Sheet, table: HTMLTableElement, opts: { numbers?: boolean } = {}) {
  const start = sheet.rows.length
  const taken: boolean[][] = []
  const bold = (sheet.boldRows = sheet.boldRows ?? [])
  const merges = (sheet.merges = sheet.merges ?? [])
  let headerRows = 0
  Array.from(table.rows).forEach((tr, ri) => {
    if (tr.classList.contains('no-print')) return
    const r = start + ri
    const row: CellValue[] = (sheet.rows[r] = sheet.rows[r] ?? [])
    const section = tr.parentElement?.tagName
    if (section === 'THEAD') headerRows = ri + 1
    if (section === 'THEAD' || section === 'TFOOT' || tr.classList.contains('font-semibold')) bold.push(r)
    let c = 0
    for (const cell of Array.from(tr.cells)) {
      if (cell.classList.contains('no-print')) continue
      while (taken[ri]?.[c]) c++
      const text = cellText(cell)
      const n = opts.numbers === false ? null : parseNumber(text)
      row[c] = n ?? text
      const rs = Math.max(cell.rowSpan || 1, 1)
      const cs = Math.max(cell.colSpan || 1, 1)
      if (rs > 1 || cs > 1) merges.push({ r, c, rows: rs, cols: cs })
      for (let y = 0; y < rs; y++) for (let x = 0; x < cs; x++) {
        taken[ri + y] = taken[ri + y] ?? []
        taken[ri + y][c + x] = true
      }
      c += cs
    }
  })
  return { start, headerRows }
}

/** Every table in ``root`` (one sheet, tables one under the other, each with its heading). */
export function pageSheet(root: HTMLElement, name: string): Sheet {
  const sheet: Sheet = { name, rows: [], boldRows: [] }
  const title = root.querySelector('h1')?.textContent?.trim()
  if (title) { sheet.rows.push([title]); sheet.boldRows!.push(0) }
  const tables = Array.from(root.querySelectorAll<HTMLTableElement>('table'))
    .filter((t) => !t.closest('.no-print') && !t.parentElement?.closest('table'))
  tables.forEach((table, i) => {
    if (sheet.rows.length) sheet.rows.push([])
    const box = table.closest('.card') ?? table.parentElement
    const heading = box?.querySelector('h2, h3')?.textContent?.trim()
    if (heading && !(i > 0 && heading === title)) {
      sheet.boldRows!.push(sheet.rows.length)
      sheet.rows.push([heading])
    }
    const { start, headerRows } = appendTable(sheet, table)
    if (tables.length === 1 && headerRows) sheet.freeze = { rows: start + headerRows, cols: 1 }
  })
  return sheet
}
