export interface Paginated<T> {
  count: number
  next: string | null
  previous: string | null
  results: T[]
}

export interface Me {
  id: number
  username: string
  first_name: string
  last_name: string
  email: string
  is_superuser: boolean
  is_staff: boolean
  roles: string[]
  can_manage_products?: boolean
  can_view_targets?: boolean
  can_upload_expenses?: boolean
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

export interface Brand {
  id: number
  name: string
  code: string
  status: 'ACTIVE' | 'DISCONTINUED'
  sku_count: number
}

export interface SKU {
  id: number
  code: string
  name: string
  brand: number
  brand_name: string
  variant: string
  pack_size: string
  sticks_per_pack: number
  barcode: string
  current_cost_price: string
  status: 'ACTIVE' | 'DISCONTINUED'
}

export interface Channel {
  id: number
  name: string
  channel_type: 'DD' | 'VDD' | 'WS' | 'VWS' | 'MANDI'
  filer_status: 'FILER' | 'NON_FILER'
  status: 'ACTIVE' | 'DORMANT' | 'CLOSED'
  opened_on: string
  closed_on: string | null
}

export interface Warehouse {
  id: number
  name: string
  code: string
  location: string
  is_head_office: boolean
  requires_po_approval: boolean
  is_active: boolean
}

export interface StockLevel {
  id: number
  warehouse: number
  warehouse_name: string
  sku: number
  sku_code: string
  sku_name: string
  brand_name: string
  quantity: string
}

export interface PurchaseOrderLine {
  id?: number
  sku: number
  sku_code?: string
  sku_name?: string
  quantity: string
  unit_cost: string
  line_total?: string
}

export interface PurchaseOrder {
  id: number
  po_number: string
  ptc_reference_number: string
  warehouse: number
  warehouse_name: string
  supplier: number
  supplier_name: string
  status: 'DRAFT' | 'PENDING_APPROVAL' | 'SUBMITTED_TO_PTC' | 'RECEIVED' | 'CANCELLED'
  order_date: string
  notes: string
  total_value: string
  lines: PurchaseOrderLine[]
}

export interface Shop {
  id: number
  name: string
  channel: number
  channel_name: string
  address: string
  locality: string
  contact_name: string
  contact_phone: string
  credit_limit: string
  status: 'ACTIVE' | 'CLOSED'
  outstanding_balance: string
  bizom_outlet_id?: string
  dr?: number | null
  dr_name?: string
  beat?: string
  visit_days?: string
  area_type?: string
  latitude?: string | null
  longitude?: string | null
  filer_status?: 'FILER' | 'NON_FILER'
}

export interface SalesOrderLine {
  id?: number
  sku: number
  sku_code?: string
  sku_name?: string
  quantity: string
  unit_price: string
  line_total?: string
}

export interface SalesOrder {
  id: number
  so_number: string
  ptc_reference_number: string
  shop: number
  shop_name: string
  channel: number
  channel_name: string
  warehouse: number
  warehouse_name: string
  dr: number
  dr_name: string
  order_date: string
  timestamp: string
  status: 'DRAFT' | 'CONFIRMED' | 'CANCELLED'
  source: 'MANUAL' | 'BIZOM_UPLOAD'
  total_value: string
}

export interface PartyPeriod {
  id: number
  name: string
  party_type: Party['party_type']
  opening: string
  debit: string
  credit: string
  closing: string
}

export interface Party {
  id: number
  name: string
  party_type: 'SUPPLIER' | 'RETAILER' | 'WHOLESALER'
  contact_phone: string
  address: string
  credit_limit: string
  is_active: boolean
  balance: string
  created_at: string
}

export interface ChartOfAccount {
  id: number
  code: string
  name: string
  account_type: 'ASSET' | 'LIABILITY' | 'EQUITY' | 'INCOME' | 'EXPENSE'
  group: number | null
  group_name: string
  is_active: boolean
  balance: string
}

export interface VoucherLine {
  id?: number
  account: number
  account_code?: string
  party?: number | null
  party_name?: string
  debit: string
  credit: string
}

export interface Voucher {
  id: number
  voucher_number: string
  voucher_type: 'PAYMENT' | 'JOURNAL' | 'EXPENSE'
  date: string
  narration: string
  party: number | null
  party_name: string
  payment_mode: 'CASH' | 'BANK' | ''
  amount: string | null
  debit_account: number | null
  debit_account_code: string
  debit_account_name?: string
  warehouse: number | null
  warehouse_name?: string
  status: 'DRAFT' | 'POSTED'
  journal_entry_id: number | null
  lines: VoucherLine[]
}

export interface PartyLedgerRow {
  date: string
  narration: string
  reference: string
  account_code: string
  debit: string
  credit: string
  balance: string
}

export interface PartyLedger {
  party: Party
  opening_balance: string
  lines: PartyLedgerRow[]
  closing_balance: string
}

export interface AgedRow {
  party_id: number
  party_name: string
  balance: string
  days_outstanding: number
  bucket: '0-30' | '31-60' | '61-90' | '90+'
}

export interface IncomeStatement {
  date_from: string
  date_to: string
  income: { code: string; name: string; amount: string }[]
  expenses: { code: string; name: string; amount: string }[]
  total_income: string
  total_expenses: string
  net_income: string
}

export interface BalanceSheet {
  as_of: string
  assets: { code: string; name: string; amount: string }[]
  liabilities: { code: string; name: string; amount: string }[]
  equity: { code: string; name: string; amount: string }[]
  total_assets: string
  total_liabilities: string
  total_equity: string
}

export interface CashflowStatement {
  date_from: string
  date_to: string
  opening_cash: string
  total_inflows: string
  total_outflows: string
  closing_cash: string
  by_source: { source: string; inflow: string; outflow: string }[]
}

export interface Employee {
  id: number
  employee_number: string
  full_name: string
  cnic: string
  address: string
  role: string
  warehouse: number | null
  warehouse_name: string
  user: number | null
  monthly_salary: string
  commission_rate: string
  hire_date: string
  status: 'ACTIVE' | 'TERMINATED'
  termination_date: string | null
}

export interface SalaryPayment {
  id: number
  employee: number
  employee_name: string
  employee_number: string
  year: number
  month: number
  salary_paid: string
  commission_amount: string
  total_paid: string
  paid_on: string
}

export interface LeaveRequest {
  id: number
  employee: number
  employee_name: string
  leave_type: 'CASUAL' | 'SICK' | 'ANNUAL' | 'UNPAID'
  start_date: string
  end_date: string
  days: number
  reason: string
  status: 'PENDING' | 'APPROVED' | 'REJECTED'
  requested_at: string
}

export interface DashboardData {
  month: string
  months: string[]
  date: string
  latest_day: string
  actual_fmc_m: number
  actual_nc_m: number
  company_fmc_m: number
  company_nc_m: number
  stock_fmc_m: number
  stock_nc_m: number
  actual_sales_value: number
  actual_sales_m: number
  company_sales_value: number
  company_sales_m: number
  gap_value: number
  gap_m: number
  gross_profit: number
  gross_margin_pct: number
  net_profit: number
  stock_value: number
  adjusted_stock_value: number
  stock_by_warehouse: { warehouse: string; code: string; m: number; value: number }[]
  settlements: Partial<Record<'cash' | 'bank' | 'market_credit' | 'fbr' | 'banam' | 'wasooli' | 'short' | 'count', number>>
  outstanding_receivables: number
  open_purchase_orders: number
  low_stock_alerts: number
  low_stock: { sku: string; code: string; category: string; warehouse: string; on_hand: number; minimum: number; short: number; days_left: number | null }[]
  daily: { day: string; actual_value: number; company_value: number; actual_m: number; company_m: number }[]
  brands: { brand: string; actual_m: number; company_m: number; actual_value: number; company_value: number }[]
  channels: { channel: string; m: number; value: number }[]
}

export interface ComparisonRow {
  key: string
  label: string
  company_m: number
  company_value: number
  actual_m: number
  actual_value: number
  gap_m: number
  gap_value: number
  gap_pct: number | null
  assumed: boolean
}

export interface DRSettlement {
  id: number
  date: string
  dr: number
  dr_name: string
  dr_code: string
  warehouse: number
  total_sale: string
  fbr: string
  scattered_wholesale: string
  madam_banam_fmc: string
  madam_banam_nc: string
  madam_wasooli: string
  notes_5000: number
  notes_1000: number
  notes_500: number
  notes_100: number
  notes_50: number
  notes_20: number
  notes_10: number
  bank_transfer_1: string
  bank_transfer_2: string
  bank_transfer_3: string
  expense: string
  market_credit: string
  remarks: string
  total_cash: string
  total_bank: string
  total_banam: string
  total_accounted: string
  difference: string
  is_posted: boolean
}

export interface PayoutRow {
  dr_id: number
  dr_code: string
  name: string
  grade: string
  retail_m: number
  scattered_m: number
  actual_m: number
  actual_value: number
  target_m: number
  achievement_pct: number | null
  target_achieved: boolean
  fixed: number
  attendance: number
  target_bonus: number
  vr_allowance: number
  rtm_allowance: number
  salary_total: number
  commission: number
  total_payable: number
  assumed: boolean
}
