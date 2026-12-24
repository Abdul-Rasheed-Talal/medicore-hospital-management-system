import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { Link } from 'react-router-dom'
import { ApiError } from '@/lib/api'
import { useAuth } from '@/context/AuthContext'
import { Button } from '@/components/ui/button'
import { formatBillingDateTime, formatPKR } from '@/lib/billing'
import {
  GATEWAYS, ONLINE_PAYMENT_STATUSES, canRefundOnlinePayment, canViewOnlinePayments,
  listOnlinePayments, refundOnlinePayment,
  type Gateway, type OnlinePayment, type OnlinePaymentStatus,
} from '@/lib/onlinePayments'
import { FieldError, firstError, inputClassName } from '@/pages/setup/common'

/** Online payments list (Spec 010, M9-T04). Billing/Admin only. */
export default function OnlinePaymentsPage() {
  const { user } = useAuth()
  const canView = canViewOnlinePayments(user?.role)
  const admin = canRefundOnlinePayment(user?.role)
  const [items, setItems] = useState<OnlinePayment[]>([])
  const [status, setStatus] = useState<OnlinePaymentStatus | ''>('')
  const [gateway, setGateway] = useState<Gateway | ''>('')
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [refundId, setRefundId] = useState<string | null>(null)
  const [reason, setReason] = useState('')
  const [fieldErrors, setFieldErrors] = useState<Record<string, string[]> | undefined>()

  const load = useCallback(async () => {
    if (!canView) return
    try {
      const page = await listOnlinePayments({ status: status || undefined, gateway: gateway || undefined })
      setItems(page.results)
    } catch (err) {
      setError(err instanceof ApiError ? err.detail : 'Could not load online payments.')
    }
  }, [canView, status, gateway])

  useEffect(() => { void load() }, [load])

  if (!canView) {
    return (<div><h1 className="text-2xl font-semibold">Online payments</h1>
      <p className="mt-4 text-sm text-muted-foreground">Your role has no billing access in v1.</p></div>)
  }

  async function handleRefund(event: FormEvent) {
    event.preventDefault()
    if (!refundId) return
    setFieldErrors(undefined); setError(null)
    if (!reason.trim()) { setFieldErrors({ reason: ['A refund reason is required.'] }); return }
    try {
      await refundOnlinePayment(refundId, { reason: reason.trim() })
      setRefundId(null); setReason(''); setNotice('Online payment refunded in full.')
      await load()
    } catch (err) {
      if (err instanceof ApiError && err.fieldErrors) setFieldErrors(err.fieldErrors)
      else setError(err instanceof ApiError ? err.detail : 'Could not refund online payment.')
    }
  }

  return (
    <div>
      <h1 className="text-2xl font-semibold">Online payments</h1>
      {notice && <p role="status" className="mt-3 text-sm text-muted-foreground">{notice}</p>}
      {error && <p role="alert" className="mt-3 text-sm text-destructive">{error}</p>}
      <div className="mt-4 flex flex-wrap gap-4">
        <label className="flex flex-col gap-1 text-sm font-medium">Status
          <select value={status} onChange={(e) => setStatus(e.target.value as OnlinePaymentStatus | '')} className={inputClassName}>
            <option value="">All statuses</option>
            {ONLINE_PAYMENT_STATUSES.map((s) => <option key={s} value={s}>{s}</option>)}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-sm font-medium">Gateway
          <select value={gateway} onChange={(e) => setGateway(e.target.value as Gateway | '')} className={inputClassName}>
            <option value="">All gateways</option>
            {GATEWAYS.map((g) => <option key={g} value={g}>{g}</option>)}
          </select>
        </label>
      </div>

      {items.length === 0 ? <p className="mt-6 text-sm text-muted-foreground">No online payments.</p> : (
        <div className="mt-6 overflow-x-auto">
        <table className="w-full text-left text-sm">
          <thead><tr className="border-b">
            <th className="py-2 pr-4 font-medium">Invoice</th><th className="py-2 pr-4 font-medium">Patient</th>
            <th className="py-2 pr-4 font-medium">Amount</th><th className="py-2 pr-4 font-medium">Gateway</th>
            <th className="py-2 pr-4 font-medium">Status</th><th className="py-2 pr-4 font-medium">Initiated</th>
            <th className="py-2 pr-4 font-medium">Paid</th><th className="py-2 pr-4 font-medium">Action</th>
          </tr></thead>
          <tbody>
            {items.map((item) => (
              <tr key={item.id} className="border-b align-top">
                <td className="py-2 pr-4"><Link className="text-primary underline underline-offset-4" to={`/invoices/${item.invoice}`}>{item.invoice_number}</Link></td>
                <td className="py-2 pr-4">{item.patient.full_name} · {item.patient.mrn}</td>
                <td className="py-2 pr-4">{formatPKR(item.amount)}</td>
                <td className="py-2 pr-4">{item.gateway}</td>
                <td className="py-2 pr-4">{item.status}{admin && item.dispute_reported_at ? ' · Dispute reported' : ''}</td>
                <td className="py-2 pr-4">{formatBillingDateTime(item.initiated_at)}</td>
                <td className="py-2 pr-4">{item.paid_at ? formatBillingDateTime(item.paid_at) : '—'}</td>
                <td className="py-2 pr-4">
                  {admin && item.status === 'Paid' && (
                    <Button type="button" variant="outline" className="min-h-11" onClick={() => setRefundId(item.id)}>Refund</Button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        </div>
      )}

      {admin && refundId && (
        <form aria-label="Refund online payment" onSubmit={handleRefund} className="mt-6 flex max-w-md flex-col gap-4 rounded-md border p-4">
          <h2 className="text-lg font-semibold">Refund online payment</h2>
          <p className="-mt-2 text-sm text-muted-foreground">Admin only. Full refund only.</p>
          <label className="flex flex-col gap-1 text-sm font-medium">Refund reason
            <input type="text" value={reason} onChange={(e) => setReason(e.target.value)} className={inputClassName} />
            <FieldError message={firstError(fieldErrors, 'reason')} />
          </label>
          <div className="flex gap-2">
            <Button type="submit" variant="outline" className="min-h-11">Refund in full</Button>
            <Button type="button" variant="ghost" className="min-h-11" onClick={() => setRefundId(null)}>Cancel</Button>
          </div>
        </form>
      )}
    </div>
  )
}
