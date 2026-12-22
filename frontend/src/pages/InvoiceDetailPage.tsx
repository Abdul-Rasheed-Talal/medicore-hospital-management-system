import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { Link, useParams } from 'react-router-dom'
import { ApiError } from '@/lib/api'
import { useAuth } from '@/context/AuthContext'
import { Button } from '@/components/ui/button'
import {
  PAYMENT_METHODS,
  canRefund,
  canViewBilling,
  createPayment,
  formatBillingDate,
  formatBillingDateTime,
  formatPKR,
  getInvoice,
  karachiToday,
  refundInvoice,
  voidInvoice,
  type Invoice,
  type PaymentMethod,
} from '@/lib/billing'
import OnlinePaymentsSection from '@/pages/OnlinePaymentsSection'
import {
  FieldError,
  firstError,
  inputClassName,
} from '@/pages/setup/common'

/** Invoice detail (Spec 008 US2–US4, M8): lines with snapshot
 * prices, payments with receipt references, balance, state-change
 * history, and — by status and role — record payment (B-04/B-10),
 * void with reason (Unpaid only, FR-008), refund (Admin only,
 * Paid only, full amount B-07). The receipt view (B-02) renders
 * from this same data with print-friendly CSS; there is no PDF
 * and no extra backend endpoint.
 *
 * Billing/Admin only; every other role sees a no-access message
 * and makes no billing API call. Refund controls are absent for
 * Billing (the backend also refuses with 403). The backend is
 * authoritative on every rule; field errors are shown verbatim.
 *
 * Judgement calls (for the M8-T06 review):
 * 1. The payment amount prefills with the outstanding balance, but
 *    the sync runs only when a DIFFERENT invoice loads — a refetch
 *    of the same invoice must not wipe typed edits (M5–M7
 *    form-sync discipline). After a successful payment the form is
 *    reset explicitly to the new balance.
 * 2. Payment/refund dates default to Asia/Karachi today and the
 *    backdate-reason field appears as soon as the payment date is
 *    before Karachi today (B-10); future/>7-day dates are left for
 *    the backend to refuse so its message is the one shown.
 * 3. The receipt is a toggleable section on this page with a
 *    Print button (browser print, print CSS hides the app chrome
 *    and forms) rather than a separate route — it is a view over
 *    the detail data (B-02), not a record of its own.
 */

const HISTORY_LABELS: Record<string, string> = {
  'invoice.create': 'Invoice created',
  'payment.create': 'Payment recorded',
  'invoice.void': 'Invoice voided',
  'invoice.refund': 'Invoice refunded',
  'invoice.repointed': 'Invoice re-pointed (patient merge)',
}

export default function InvoiceDetailPage() {
  const { id } = useParams()
  const { user } = useAuth()
  const canView = canViewBilling(user?.role)
  const admin = canRefund(user?.role)

  const [invoice, setInvoice] = useState<Invoice | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [showReceipt, setShowReceipt] = useState(false)

  const [payAmount, setPayAmount] = useState('')
  const [payMethod, setPayMethod] = useState<PaymentMethod>('Cash')
  const [payReference, setPayReference] = useState('')
  const [payDate, setPayDate] = useState(() => karachiToday())
  const [payBackdateReason, setPayBackdateReason] = useState('')
  const [payFieldErrors, setPayFieldErrors] = useState<
    Record<string, string[]> | undefined
  >()
  const [payError, setPayError] = useState<string | null>(null)
  const [paying, setPaying] = useState(false)

  const [voidReason, setVoidReason] = useState('')
  const [voidError, setVoidError] = useState<string | null>(null)
  const [voiding, setVoiding] = useState(false)

  const [refundMethod, setRefundMethod] = useState<PaymentMethod>('Cash')
  const [refundDate, setRefundDate] = useState(() => karachiToday())
  const [refundReference, setRefundReference] = useState('')
  const [refundReason, setRefundReason] = useState('')
  const [refundFieldErrors, setRefundFieldErrors] = useState<
    Record<string, string[]> | undefined
  >()
  const [refundError, setRefundError] = useState<string | null>(null)
  const [refunding, setRefunding] = useState(false)

  const load = useCallback(async () => {
    if (!id || !canView) return
    setLoading(true)
    setError(null)
    try {
      setInvoice(await getInvoice(id))
    } catch (err) {
      setError(
        err instanceof ApiError ? err.detail : 'Could not load the invoice.',
      )
    } finally {
      setLoading(false)
    }
  }, [id, canView])

  useEffect(() => {
    void load()
  }, [load])

  // Prefill the payment amount with the balance — only when a
  // DIFFERENT invoice loads (judgement call #1).
  const syncedInvoiceId = useRef<string | null>(null)
  useEffect(() => {
    if (!invoice) return
    if (syncedInvoiceId.current === invoice.id) return
    syncedInvoiceId.current = invoice.id
    setPayAmount(invoice.balance)
  }, [invoice])

  if (!canView) {
    return (
      <div>
        <h1 className="text-2xl font-semibold">Invoice</h1>
        <p className="mt-4 text-sm text-muted-foreground">
          Your role has no billing access in v1.
        </p>
      </div>
    )
  }

  if (loading && !invoice) {
    return <p className="text-sm text-muted-foreground">Loading…</p>
  }

  if (error && !invoice) {
    return (
      <div>
        <h1 className="text-2xl font-semibold">Invoice</h1>
        <p role="alert" className="mt-4 text-sm text-destructive">
          {error}
        </p>
      </div>
    )
  }

  if (!invoice) return null

  const canPay =
    invoice.status === 'Unpaid' || invoice.status === 'Partially paid'
  const canVoid = invoice.status === 'Unpaid' && invoice.payments.length === 0
  // Zero-total Paid (B-11) has no payment to refund (M8-T05).
  const showRefund =
    admin && invoice.status === 'Paid' && invoice.total !== '0.00'
  const isBackdated = payDate !== '' && payDate < karachiToday()

  async function handlePayment(event: FormEvent) {
    event.preventDefault()
    if (!invoice) return
    setPayFieldErrors(undefined)
    setPayError(null)
    setNotice(null)
    setPaying(true)
    try {
      const payment = await createPayment({
        invoice: invoice.id,
        amount: payAmount.trim(),
        method: payMethod,
        ...(payReference.trim() === ''
          ? {}
          : { reference: payReference.trim() }),
        date: payDate,
        ...(payBackdateReason.trim() === ''
          ? {}
          : { backdate_reason: payBackdateReason.trim() }),
      })
      const refreshed = await getInvoice(invoice.id)
      setInvoice(refreshed)
      setPayAmount(refreshed.balance)
      setPayReference('')
      setPayBackdateReason('')
      setPayDate(karachiToday())
      setNotice(
        `Payment recorded — receipt ${payment.receipt_reference}. Balance ${formatPKR(refreshed.balance)} (${refreshed.status}).`,
      )
    } catch (err) {
      if (err instanceof ApiError && err.fieldErrors) {
        setPayFieldErrors(err.fieldErrors)
      } else {
        setPayError(
          err instanceof ApiError
            ? err.detail
            : 'Could not record the payment.',
        )
      }
    } finally {
      setPaying(false)
    }
  }

  async function handleVoid(event: FormEvent) {
    event.preventDefault()
    if (!invoice) return
    setVoidError(null)
    setNotice(null)
    if (voidReason.trim() === '') {
      setVoidError('A reason is required to void an invoice.')
      return
    }
    setVoiding(true)
    try {
      setInvoice(await voidInvoice(invoice.id, voidReason.trim()))
      setVoidReason('')
      setNotice('Invoice voided. The record is kept, never deleted.')
    } catch (err) {
      setVoidError(
        err instanceof ApiError ? err.detail : 'Could not void the invoice.',
      )
    } finally {
      setVoiding(false)
    }
  }

  async function handleRefund(event: FormEvent) {
    event.preventDefault()
    if (!invoice) return
    setRefundFieldErrors(undefined)
    setRefundError(null)
    setNotice(null)
    setRefunding(true)
    try {
      setInvoice(
        await refundInvoice(invoice.id, {
          method: refundMethod,
          date: refundDate,
          reference: refundReference.trim(),
          reason: refundReason.trim(),
        }),
      )
      setRefundReference('')
      setRefundReason('')
      setNotice('Invoice refunded in full. Payments and history are kept.')
    } catch (err) {
      if (err instanceof ApiError && err.fieldErrors) {
        setRefundFieldErrors(err.fieldErrors)
      } else {
        setRefundError(
          err instanceof ApiError
            ? err.detail
            : 'Could not refund the invoice.',
        )
      }
    } finally {
      setRefunding(false)
    }
  }

  const totals = (
    <dl className="grid max-w-sm grid-cols-2 gap-x-8 gap-y-1 text-sm">
      <dt>Subtotal</dt>
      <dd className="text-right">{formatPKR(invoice.subtotal)}</dd>
      <dt>
        Discount
        {invoice.discount_type
          ? ` (${invoice.discount_type === 'percentage' ? `${invoice.discount_value}%` : formatPKR(invoice.discount_value ?? '0.00')})`
          : ''}
      </dt>
      <dd className="text-right">{formatPKR(invoice.discount_total)}</dd>
      <dt>Tax</dt>
      <dd className="text-right">{formatPKR(invoice.tax_total)}</dd>
      <dt className="font-medium">Total</dt>
      <dd className="text-right font-medium">{formatPKR(invoice.total)}</dd>
      <dt>Amount paid</dt>
      <dd className="text-right">{formatPKR(invoice.amount_paid)}</dd>
      <dt className="font-medium">Balance</dt>
      <dd className="text-right font-medium">{formatPKR(invoice.balance)}</dd>
    </dl>
  )

  const linesTable = (
    <table className="w-full text-left text-sm">
      <thead>
        <tr className="border-b">
          <th className="py-2 pr-4 font-medium">Service</th>
          <th className="py-2 pr-4 font-medium">Unit price</th>
          <th className="py-2 pr-4 font-medium">Quantity</th>
          <th className="py-2 pr-4 font-medium">Line total</th>
        </tr>
      </thead>
      <tbody>
        {invoice.lines.map((line) => (
          <tr key={line.id} className="border-b">
            <td className="py-2 pr-4">
              {line.service_code} — {line.description}
            </td>
            <td className="py-2 pr-4">{formatPKR(line.unit_price)}</td>
            <td className="py-2 pr-4">{line.quantity}</td>
            <td className="py-2 pr-4">{formatPKR(line.line_total)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  )

  const paymentsTable =
    invoice.payments.length === 0 ? (
      <p className="text-sm text-muted-foreground">No payments recorded.</p>
    ) : (
      <table className="w-full text-left text-sm">
        <thead>
          <tr className="border-b">
            <th className="py-2 pr-4 font-medium">Receipt</th>
            <th className="py-2 pr-4 font-medium">Amount</th>
            <th className="py-2 pr-4 font-medium">Method</th>
            <th className="py-2 pr-4 font-medium">Reference</th>
            <th className="py-2 pr-4 font-medium">Date</th>
            <th className="py-2 pr-4 font-medium">Recorded by</th>
          </tr>
        </thead>
        <tbody>
          {invoice.payments.map((payment) => (
            <tr key={payment.id} className="border-b">
              <td className="py-2 pr-4 font-medium">
                {payment.receipt_reference}
              </td>
              <td className="py-2 pr-4">{formatPKR(payment.amount)}</td>
              <td className="py-2 pr-4">{payment.method}</td>
              <td className="py-2 pr-4">{payment.reference || '—'}</td>
              <td className="py-2 pr-4">{formatBillingDate(payment.date)}</td>
              <td className="py-2 pr-4">{payment.recorded_by ?? 'Online gateway'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    )

  return (
    <div>
      <p className="no-print text-sm text-muted-foreground">
        <Link
          to="/invoices"
          className="text-primary underline underline-offset-4"
        >
          ← Invoices
        </Link>
      </p>
      <h1 className="mt-2 text-2xl font-semibold">{invoice.invoice_number}</h1>
      <p className="mt-1 text-sm text-muted-foreground">
        {invoice.patient.full_name} · MRN{' '}
        <span className="font-medium">{invoice.patient.mrn}</span> · Status{' '}
        <span>{invoice.status}</span> · Created by{' '}
        {invoice.created_by ?? '—'} ·{' '}
        {formatBillingDateTime(invoice.created_at)}
      </p>
      <p className="mt-1 text-sm text-muted-foreground">
        {invoice.appointment &&
          `Linked appointment — ${formatBillingDate(invoice.appointment.date)} — ${invoice.appointment.status}`}
        {invoice.appointment && invoice.encounter && ' · '}
        {invoice.encounter &&
          `Linked encounter — ${formatBillingDate(invoice.encounter.date)} — ${invoice.encounter.status}`}
      </p>

      <div className="no-print mt-4 flex gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => void load()}
        >
          Refresh
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          aria-pressed={showReceipt}
          onClick={() => setShowReceipt((current) => !current)}
        >
          {showReceipt ? 'Hide receipt' : 'View receipt'}
        </Button>
      </div>

      {notice && (
        <p role="status" className="no-print mt-4 text-sm text-muted-foreground">
          {notice}
        </p>
      )}
      {error && (
        <p role="alert" className="no-print mt-4 text-sm text-destructive">
          {error}
        </p>
      )}

      {showReceipt && (
        <section
          aria-label="Receipt"
          className="receipt mt-6 max-w-2xl rounded-md border p-6"
        >
          <h2 className="text-xl font-semibold">MediCore receipt</h2>
          <p className="mt-1 text-sm">
            Invoice {invoice.invoice_number} · {invoice.patient.full_name}{' '}
            (MRN {invoice.patient.mrn}) · {invoice.status}
          </p>
          <div className="mt-4">{linesTable}</div>
          <div className="mt-4">{totals}</div>
          <h3 className="mt-6 text-base font-semibold">Payments</h3>
          <div className="mt-2">{paymentsTable}</div>
          <p className="mt-4 text-sm font-medium">
            Outstanding balance: {formatPKR(invoice.balance)}
          </p>
          <Button
            type="button"
            className="no-print mt-4"
            onClick={() => window.print()}
          >
            Print receipt
          </Button>
        </section>
      )}

      <section aria-label="Invoice lines" className="no-print mt-6 max-w-2xl">
        <h2 className="text-lg font-semibold">Line items</h2>
        <div className="mt-2">{linesTable}</div>
        <div className="mt-4">{totals}</div>
        {invoice.discount_reason && (
          <p className="mt-2 text-sm text-muted-foreground">
            Discount reason: {invoice.discount_reason}
            {invoice.discount_authorised_by
              ? ` · authorised by ${invoice.discount_authorised_by}`
              : ''}
          </p>
        )}
        {invoice.status === 'Voided' && (
          <p className="mt-2 text-sm text-muted-foreground">
            Voided by {invoice.voided_by ?? '—'}
            {invoice.voided_at
              ? ` · ${formatBillingDateTime(invoice.voided_at)}`
              : ''}
            {invoice.void_reason ? ` · ${invoice.void_reason}` : ''}
          </p>
        )}
        {invoice.refund && (
          <p className="mt-2 text-sm text-muted-foreground">
            Refunded {formatPKR(invoice.refund.amount)} by{' '}
            {invoice.refund.method} on{' '}
            {formatBillingDate(invoice.refund.date)} · reference{' '}
            {invoice.refund.reference} · {invoice.refund.reason} · processed
            by {invoice.refund.processed_by ?? '—'}
          </p>
        )}
      </section>

      <section aria-label="Payments" className="no-print mt-6 max-w-2xl">
        <h2 className="text-lg font-semibold">Payments</h2>
        <div className="mt-2">{paymentsTable}</div>
      </section>

      <OnlinePaymentsSection invoice={invoice} onChanged={load} />

      <section aria-label="History" className="no-print mt-6 max-w-2xl">
        <h2 className="text-lg font-semibold">History</h2>
        {invoice.history.length === 0 ? (
          <p className="mt-2 text-sm text-muted-foreground">No history yet.</p>
        ) : (
          <ul className="mt-2 flex flex-col gap-1 text-sm">
            {invoice.history.map((entry, index) => (
              <li key={index}>
                {HISTORY_LABELS[entry.action] ?? entry.action} —{' '}
                {entry.actor ?? '—'} ·{' '}
                {formatBillingDateTime(entry.timestamp)}
              </li>
            ))}
          </ul>
        )}
      </section>

      {canPay && (
        <form
          aria-label="Record a payment"
          onSubmit={handlePayment}
          className="no-print mt-6 flex max-w-md flex-col gap-4 rounded-md border p-4"
        >
          <h2 className="text-lg font-semibold">Record a payment</h2>
          <p className="-mt-2 text-sm text-muted-foreground">
            Outstanding balance {formatPKR(invoice.balance)}. Overpayment
            is refused; a receipt reference is generated for each payment.
          </p>
          <label className="flex flex-col gap-1 text-sm font-medium">
            Amount (PKR)
            <input
              type="text"
              inputMode="decimal"
              value={payAmount}
              onChange={(event) => setPayAmount(event.target.value)}
              className={inputClassName}
            />
            <FieldError message={firstError(payFieldErrors, 'amount')} />
          </label>
          <label className="flex flex-col gap-1 text-sm font-medium">
            Method
            <select
              value={payMethod}
              onChange={(event) =>
                setPayMethod(event.target.value as PaymentMethod)
              }
              className={inputClassName}
            >
              {PAYMENT_METHODS.map((method) => (
                <option key={method} value={method}>
                  {method}
                </option>
              ))}
            </select>
            <FieldError message={firstError(payFieldErrors, 'method')} />
          </label>
          <label className="flex flex-col gap-1 text-sm font-medium">
            Transaction reference
            {payMethod === 'Cash' ? ' (optional for cash)' : ' (required)'}
            <input
              type="text"
              value={payReference}
              onChange={(event) => setPayReference(event.target.value)}
              className={inputClassName}
            />
            <FieldError message={firstError(payFieldErrors, 'reference')} />
          </label>
          <label className="flex flex-col gap-1 text-sm font-medium">
            Payment date
            <input
              type="date"
              value={payDate}
              onChange={(event) => setPayDate(event.target.value)}
              className={inputClassName}
            />
            <FieldError message={firstError(payFieldErrors, 'date')} />
          </label>
          {isBackdated && (
            <label className="flex flex-col gap-1 text-sm font-medium">
              Backdate reason
              <input
                type="text"
                value={payBackdateReason}
                onChange={(event) => setPayBackdateReason(event.target.value)}
                className={inputClassName}
              />
              <span className="text-xs font-normal text-muted-foreground">
                Backdated payments (up to 7 days) need a reason.
              </span>
            </label>
          )}
          <FieldError
            message={firstError(payFieldErrors, 'backdate_reason')}
          />
          <FieldError message={firstError(payFieldErrors, 'invoice')} />
          {payError && (
            <p role="alert" className="text-sm text-destructive">
              {payError}
            </p>
          )}
          <div className="flex gap-2">
            <Button type="submit" disabled={paying}>
              Record payment
            </Button>
          </div>
        </form>
      )}

      {canVoid && (
        <form
          aria-label="Void invoice"
          onSubmit={handleVoid}
          className="no-print mt-6 flex max-w-md flex-col gap-4 rounded-md border p-4"
        >
          <h2 className="text-lg font-semibold">Void invoice</h2>
          <p className="-mt-2 text-sm text-muted-foreground">
            Only an Unpaid invoice with no payments can be voided. The
            voided record is kept, never deleted.
          </p>
          <label className="flex flex-col gap-1 text-sm font-medium">
            Void reason
            <input
              type="text"
              value={voidReason}
              onChange={(event) => setVoidReason(event.target.value)}
              className={inputClassName}
            />
          </label>
          {voidError && (
            <p role="alert" className="text-sm text-destructive">
              {voidError}
            </p>
          )}
          <div className="flex gap-2">
            <Button type="submit" variant="outline" disabled={voiding}>
              Void invoice
            </Button>
          </div>
        </form>
      )}

      {showRefund && (
        <form
          aria-label="Refund invoice"
          onSubmit={handleRefund}
          className="no-print mt-6 flex max-w-md flex-col gap-4 rounded-md border p-4"
        >
          <h2 className="text-lg font-semibold">Refund invoice</h2>
          <p className="-mt-2 text-sm text-muted-foreground">
            Admin only. Full refund of {formatPKR(invoice.total)} only —
            partial refunds are not supported in v1. Payments and
            history are kept.
          </p>
          <label className="flex flex-col gap-1 text-sm font-medium">
            Refund method
            <select
              value={refundMethod}
              onChange={(event) =>
                setRefundMethod(event.target.value as PaymentMethod)
              }
              className={inputClassName}
            >
              {PAYMENT_METHODS.map((method) => (
                <option key={method} value={method}>
                  {method}
                </option>
              ))}
            </select>
            <FieldError message={firstError(refundFieldErrors, 'method')} />
          </label>
          <label className="flex flex-col gap-1 text-sm font-medium">
            Refund date
            <input
              type="date"
              value={refundDate}
              onChange={(event) => setRefundDate(event.target.value)}
              className={inputClassName}
            />
            <FieldError message={firstError(refundFieldErrors, 'date')} />
          </label>
          <label className="flex flex-col gap-1 text-sm font-medium">
            Refund reference
            <input
              type="text"
              value={refundReference}
              onChange={(event) => setRefundReference(event.target.value)}
              className={inputClassName}
            />
            <FieldError
              message={firstError(refundFieldErrors, 'reference')}
            />
          </label>
          <label className="flex flex-col gap-1 text-sm font-medium">
            Refund reason
            <input
              type="text"
              value={refundReason}
              onChange={(event) => setRefundReason(event.target.value)}
              className={inputClassName}
            />
            <FieldError message={firstError(refundFieldErrors, 'reason')} />
          </label>
          {refundError && (
            <p role="alert" className="text-sm text-destructive">
              {refundError}
            </p>
          )}
          <div className="flex gap-2">
            <Button type="submit" variant="outline" disabled={refunding}>
              Refund in full
            </Button>
          </div>
        </form>
      )}
    </div>
  )
}
