import { api } from '@/lib/api'
import { canRefund, canViewBilling } from '@/lib/billing'
import type { Paginated } from '@/lib/organization'

/** API client for online payments (Spec 010, M9-T04).
 * Money decimal strings PKR, no fee/settlement fields (OP-01/02).
 * Sandbox simulate only when API reports sandbox (OP-10).
 * Judgement: expiry countdown derived client-side from expires_at;
 * backend lazy expiry authoritative. */
export type Gateway = 'Easypaisa' | 'JazzCash' | 'Bank Transfer' | 'Card'
export const GATEWAYS: Gateway[] = ['Easypaisa', 'JazzCash', 'Bank Transfer', 'Card']
export type OnlinePaymentStatus = 'Initiated' | 'Paid' | 'Failed' | 'Refunded' | 'Expired'
export const ONLINE_PAYMENT_STATUSES: OnlinePaymentStatus[] = ['Initiated', 'Paid', 'Failed', 'Refunded', 'Expired']

export interface OnlinePayment {
  id: string
  invoice: string
  invoice_number: string
  invoice_status: string
  patient: { id: string; mrn: string; full_name: string }
  amount: string
  currency: string
  gateway: Gateway
  status: OnlinePaymentStatus
  gateway_reference: string
  payment_link: string
  expires_at: string
  failure_reason: string
  dispute_reported_at: string | null
  sandbox: boolean
  initiated_by: string | null
  initiated_at: string
  paid_at: string | null
  payment: { id: string; amount: string; method: string; reference: string; date: string; receipt_reference: string; recorded_by: string | null } | null
  history: { action: string; actor: string | null; created_at: string }[]
  created_at: string
  updated_at: string
}

export const canViewOnlinePayments = canViewBilling
export const canRefundOnlinePayment = canRefund

export function expiryLabel(expiresAt: string, now: Date = new Date()): string {
  const ms = new Date(expiresAt).getTime() - now.getTime()
  if (ms <= 0) return 'Expired'
  const hours = Math.floor(ms / 3600000)
  const minutes = Math.floor((ms % 3600000) / 60000)
  return hours > 0 ? `Expires in ${hours}h ${minutes}m` : `Expires in ${minutes}m`
}

function query(params: Record<string, string | number | undefined>): string {
  const s = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) if (v !== undefined) s.set(k, String(v))
  const t = s.toString()
  return t ? `?${t}` : ''
}

export function listOnlinePayments(params?: { invoice?: string; status?: OnlinePaymentStatus; gateway?: Gateway; page?: number }) {
  return api<Paginated<OnlinePayment>>(`/api/online-payments/${query({ invoice: params?.invoice, status: params?.status, gateway: params?.gateway, page: params?.page })}`)
}
export function getOnlinePayment(id: string) {
  return api<OnlinePayment>(`/api/online-payments/${id}/`)
}
export function initiateOnlinePayment(data: { invoice: string; amount: string; gateway: Gateway }) {
  return api<OnlinePayment>('/api/online-payments/', { method: 'POST', body: JSON.stringify(data) })
}
export function simulateOnlinePayment(id: string, outcome: 'succeeded' | 'failed' | 'dispute') {
  return api<OnlinePayment>(`/api/online-payments/${id}/simulate/`, { method: 'POST', body: JSON.stringify({ outcome }) })
}
export function refundOnlinePayment(id: string, data: { reason: string; reference?: string }) {
  return api<OnlinePayment>(`/api/online-payments/${id}/refund/`, { method: 'POST', body: JSON.stringify(data) })
}
