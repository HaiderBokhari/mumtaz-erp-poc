import { downloadXlsx, pageSheet, type Sheet } from '../utils/excel'

/**
 * "Excel" next to "Print" on every report (client request 16 Dec 2026).
 * By default it downloads the tables on the page exactly as shown (with the
 * filters picked); a page can pass ``sheets`` to lay the file out itself.
 */
export default function ExcelButton({ filename, sheets, className = 'btn-secondary' }: {
  filename: string
  sheets?: () => Sheet[]
  className?: string
}) {
  function download() {
    const root = document.querySelector('main') ?? document.body
    downloadXlsx(filename, sheets ? sheets() : [pageSheet(root as HTMLElement, filename)])
  }
  return <button type="button" className={className} onClick={download}>Excel</button>
}
