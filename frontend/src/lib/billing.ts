import { api } from '@/lib/api'
import type { Paginated } from '@/lib/organization'

/**
 * API client for billing (Spec 008, M8).
 *
 * The backend is authoritative on validation and permissions
 * (B-01–B-12): Billing/Admin only, refund Admin-only (B-07), no
 * standalone invoices (B-09), prices snapshotted server-side from
 * the Admin-set catalog price (B-12), discount authorisation on the
 * computed total (B-05), overpayment/backdating refused (B-04/B-10).
 * The frontend only hides controls, previews totals, and shows the
 * field errors the backend returns verbatim.
 *
 * Money is PKR decimal strings end to end (B-03). This client never
 * does float arithmetic on money: formatting groups the string, and
 * the create-form preview totals are computed in integer paisa.
 * The server total is authoritative and is what the UI displays
 * after creation (tasks.md M8-T04).
 *
 * Patient identity is id + MRN + name only and linked
 * appointment/encounter context is id + date + status only — the
 * backend never sends national_id or clinical content to Billing
 * (FR-012). The narrow MRN lookup (B-12) is exact-match only and
 * audited server-side.
 *
 * Judgement calls (for the M8-T06 review):
 * 1. Preview totals use integer-paisa arithmetic with the same
 *    ROUND_HALF_UP percentage rule as the backend, so the preview
 *    matches the server total for valid input; it is still labelled
 *    a preview because catalog prices can change between page load
 *    and creation.
 * 2. `karachiToday()` derives the Asia/Karachi calendar date for
 *    payment/refund date defaults and backdate detection (B-10 is
 *    judged against Karachi today server-side), instead of trusting
 *    the browser's local timezone.
 */

export type InvoiceStatus =
  | 'Unpaid'
  | 'Partially paid'
  | 'Paid'
  | 'Voided'
  | 'Refunded'

export const INVOICE_STATUSES: InvoiceStatus[] = [
  'Unpaid',
  'Partially paid',
  'Paid',
  'Voided',
  'Refunded',
]

export type PaymentMethod =
  | 'Cash'
  | 'Card'
  | 'Bank Transfer'
  | 'Easypaisa'
  | 'JazzCash'

export const PAYMENT_METHODS: PaymentMethod[] = [
  'Cash',
  'Card',
  'Bank Transfer',
  'Easypaisa',
  'JazzCash',
]

export type DiscountType = 'fixed' | 'percentage'

export interface BillingPatientRef {
  id: string
  mrn: string
  full_name: string
}

export interface BillingLinkRef {
  id: string
  /** Asia/Karachi calendar date, YYYY-MM-DD. */
  date: string
  status: string
}

export interface BillingLookup {
  patient: BillingPatientRef
  appointments: BillingLinkRef[]
  encounters: BillingLinkRef[]
}

export interface InvoiceLine {
  id: string
  service: string | number
  service_code: string
  description: string
  quantity: number
  unit_price: string
  line_total: string
}

export interface Payment {
  id: string
  invoice: string
  invoice_number: string
  amount: string
  currency: string
  method: PaymentMethod
  reference: string
  date: string
  backdate_reason: string
  receipt_reference: string
  recorded_by: string | null
  recorded_at: string
}

export interface Refund {
  id: string
  amount: string
  currency: string
  method: PaymentMethod
  date: string
  reference: string
  reason: string
  processed_by: string | null
  processed_at: string
}

export interface InvoiceHistoryEntry {
  action: string
  actor: string | null
  timestamp: string
}

export interface Invoice {
  id: string
  invoice_number: string
  patient: BillingPatientRef
  appointment: BillingLinkRef | null
  encounter: BillingLinkRef | null
  status: InvoiceStatus
  currency: string
  subtotal: string
  discount_type: DiscountType | null
  discount_value: string | null
  discount_total: string
  discount_reason: string
  discount_authorised_by: string | null
  tax_total: string
  total: string
  amount_paid: string
  balance: string
  lines: InvoiceLine[]
  payments: Payment[]
  refund: Refund | null
  created_by: string | null
  created_at: string
  updated_at: string
  voided_by: string | null
  voided_at: string | null
  void_reason: string
  history: InvoiceHistoryEntry[]
}

export type InvoiceListItem = Invoice

export interface InvoiceCreateInput {
  patient: string
  appointment?: string
  encounter?: string
  lines: { service: number; quantity: number }[]
  discount?: { type: DiscountType; value: string; reason: string }
}

export interface PaymentCreateInput {
  invoice: string
  amount: string
  method: PaymentMethod
  reference?: string
  date?: string
  backdate_reason?: string
}

export interface RefundInput {
  method: PaymentMethod
  date?: string
  reference: string
  reason: string
}

// --- Role gates (Spec 008 permissions table) --------------------------
// Role values are the stored lowercase values ('admin', 'billing',
// …); compare case-insensitively so a display-case value still
// gates correctly (prescriptions precedent).

/** May use billing at all — Billing or Admin. Every other role has
 * no billing access and must make no billing API call. */
export function canViewBilling(role: string | null | undefined): boolean {
  return (
    typeof role === 'string' &&
    ['billing', 'admin'].includes(role.toLowerCase())
  )
}

/** May refund — Admin only (B-07). Billing never sees refund
 * controls; the backend also refuses with 403. */
export function canRefund(role: string | null | undefined): boolean {
  return typeof role === 'string' && role.toLowerCase() === 'admin'
}

// --- Money formatting / preview arithmetic (never floats) ------------

/** Parse a decimal string ("1500.00", "10.5", "7") into integer
 * paisa (hundredths). Returns null for anything that is not a
 * plain non-negative decimal with at most 2dp. */
export function parseMoneyToPaisa(value: string): number | null {
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(value.trim())
  if (!match) return null
  const whole = Number(match[1])
  const fraction = Number((match[2] ?? '').padEnd(2, '0') || '0')
  return whole * 100 + fraction
}

/** Format integer paisa as a grouped decimal string, e.g.
 * 123456789 -> "1,234,567.89". String arithmetic only. */
export function formatPaisa(paisa: number): string {
  const sign = paisa < 0 ? '-' : ''
  const absolute = Math.abs(paisa)
  const whole = Math.floor(absolute / 100)
  const fraction = String(absolute % 100).padStart(2, '0')
  const grouped = String(whole).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  return `${sign}${grouped}.${fraction}`
}

/** Display a backend decimal-string amount as "PKR 1,500.00".
 * Unparseable values are shown verbatim rather than guessed at. */
export function formatPKR(value: string | null | undefined): string {
  if (value === null || value === undefined) return 'PKR —'
  const paisa = parseMoneyToPaisa(value)
  if (paisa === null) return `PKR ${value}`
  return `PKR ${formatPaisa(paisa)}`
}

export interface PreviewLine {
  unitPrice: string
  quantity: number
}

export interface PreviewTotals {
  subtotalPaisa: number
  discountPaisa: number
  totalPaisa: number
}

/** Create-form preview totals in integer paisa (judgement call #1).
 * Percentage discounts round half-up to the paisa, matching the
 * backend's Decimal quantisation. Invalid discount input previews
 * as no discount — the backend error is what the user sees on
 * submit. */
export function previewTotals(
  lines: PreviewLine[],
  discount?: { type: DiscountType; value: string } | null,
): PreviewTotals {
  const subtotalPaisa = lines.reduce((sum, line) => {
    const unit = parseMoneyToPaisa(line.unitPrice) ?? 0
    return sum + unit * line.quantity
  }, 0)
  let discountPaisa = 0
  if (discount) {
    if (discount.type === 'fixed') {
      discountPaisa = parseMoneyToPaisa(discount.value) ?? 0
    } else {
      // Percent with up to 2dp -> hundredths of a percent; discount
      // = subtotal * percent / 100, half-up to the paisa.
      const hundredths = parseMoneyToPaisa(discount.value)
      if (hundredths !== null) {
        discountPaisa = Math.floor(
          (subtotalPaisa * hundredths + 5000) / 10000,
        )
      }
    }
  }
  return {
    subtotalPaisa,
    discountPaisa,
    totalPaisa: subtotalPaisa - discountPaisa,
  }
}

// --- Dates -------------------------------------------------------------

/** Display a stored UTC datetime in Asia/Karachi (ADR-001). */
export function formatBillingDateTime(iso: string): string {
  return new Date(iso).toLocaleString('en-GB', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Asia/Karachi',
  })
}

/** Display a YYYY-MM-DD calendar date without timezone shifting. */
export function formatBillingDate(date: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date)
  if (!match) return date
  const parsed = new Date(
    Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])),
  )
  return parsed.toLocaleDateString('en-GB', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  })
}

/** Today's date in Asia/Karachi as YYYY-MM-DD (judgement call #2). */
export function karachiToday(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    timeZone: 'Asia/Karachi',
  }).format(now)
}

function query(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) search.set(key, String(value))
  }
  const text = search.toString()
  return text ? `?${text}` : ''
}

// --- Billing API (api-contract §12) ------------------------------------

export function lookupPatientByMrn(mrn: string) {
  return api<BillingLookup>(
    `/api/invoices/lookup/${query({ mrn })}`,
  )
}

export function listInvoices(params?: {
  status?: InvoiceStatus
  patient?: string
  page?: number
}) {
  return api<Paginated<InvoiceListItem>>(
    `/api/invoices/${query({
      status: params?.status,
      patient: params?.patient,
      page: params?.page,
    })}`,
  )
}

export function getInvoice(id: string) {
  return api<Invoice>(`/api/invoices/${id}/`)
}

export function createInvoice(data: InvoiceCreateInput) {
  return api<Invoice>('/api/invoices/', {
    method: 'POST',
    body: JSON.stringify(data),
  })
}

export function voidInvoice(id: string, reason: string) {
  return api<Invoice>(`/api/invoices/${id}/void/`, {
    method: 'POST',
    body: JSON.stringify({ reason }),
  })
}

export function refundInvoice(id: string, data: RefundInput) {
  return api<Invoice>(`/api/invoices/${id}/refund/`, {
    method: 'POST',
    body: JSON.stringify(data),
  })
}

export function createPayment(data: PaymentCreateInput) {
  return api<Payment>('/api/payments/', {
    method: 'POST',
    body: JSON.stringify(data),
  })
}

export function listPayments(params?: { invoice?: string; page?: number }) {
  return api<Paginated<Payment>>(
    `/api/payments/${query({
      invoice: params?.invoice,
      page: params?.page,
    })}`,
  )
}
