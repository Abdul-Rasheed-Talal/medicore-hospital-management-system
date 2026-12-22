import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { ApiError } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { formatBillingDateTime, formatPKR, parseMoneyToPaisa, type Invoice } from '@/lib/billing'
import {
  GATEWAYS, expiryLabel, initiateOnlinePayment, listOnlinePayments, simulateOnlinePayment,
  type Gateway, type OnlinePayment,
} from '@/lib/onlinePayments'
import { FieldError, firstError, inputClassName } from '@/pages/setup/common'

/** Online payments on invoice detail (Spec 010, M9-T04). */
export default function OnlinePaymentsSection({ invoice, onChanged }: { invoice: Invoice; onChanged: () => Promise<void> }) {
  const [items, setItems] = useState<OnlinePayment[]>([])
  const [amount, setAmount] = useState(invoice.balance)
  const [gateway, setGateway] = useState<Gateway | ''>('')
  const [errors, setErrors] = useState<Record<string, string[]> | undefined>()
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [copied, setCopied] = useState<string | null>(null)

  const load = useCallback(async () => {
    try {
      const page = await listOnlinePayments({ invoice: invoice.id })
      setItems(page.results)
    } catch (err) {
      setError(err instanceof ApiError ? err.detail : 'Could not load online payments.')
    }
  }, [invoice.id])

  useEffect(() => { void load() }, [load])
  useEffect(() => { setAmount(invoice.balance) }, [invoice.id, invoice.balance])

  const canInitiate = invoice.status === 'Unpaid' || invoice.status === 'Partially paid'
  const active = items.find((i) => i.status === 'Initiated')

  async function handleInitiate(event: FormEvent) {
    event.preventDefault()
    setErrors(undefined); setError(null)
    const paisa = parseMoneyToPaisa(amount.trim())
    const balance = parseMoneyToPaisa(invoice.balance) ?? 0
    const local: Record<string, string[]> = {}
    if (paisa === null || paisa <= 0) local.amount = ['Enter an amount greater than zero.']
    else if (paisa > balance) local.amount = [`Amount cannot exceed the outstanding balance ${formatPKR(invoice.balance)}.`]
    if (!gateway) local.gateway = ['Choose a gateway.']
    if (Object.keys(local).length) { setErrors(local); return }
    setBusy(true)
    try {
      await initiateOnlinePayment({ invoice: invoice.id, amount: amount.trim(), gateway: gateway as Gateway })
      await load()
    } catch (err) {
      if (err instanceof ApiError && err.fieldErrors) setErrors(err.fieldErrors)
      else setError(err instanceof ApiError ? err.detail : 'Could not initiate online payment.')
    } finally { setBusy(false) }
  }

  async function handleSimulate(item: OnlinePayment, outcome: 'succeeded' | 'failed') {
    setError(null); setBusy(true)
    try {
      await simulateOnlinePayment(item.id, outcome)
      await load()
      await onChanged()
    } catch (err) {
      setError(err instanceof ApiError ? err.detail : 'Sandbox simulation failed.')
    } finally { setBusy(false) }
  }

  return (
    <section aria-label="Online payments" className="no-print mt-6 max-w-2xl">
      <h2 className="text-lg font-semibold">Online payments</h2>
      {error && <p role="alert" className="mt-2 text-sm text-destructive">{error}</p>}

      {active && (
        <div className="mt-3 rounded-md border p-4">
          <p className="text-sm font-medium">Active payment link — Status: {active.status}</p>
          <p className="mt-1 text-sm">{formatPKR(active.amount)} via {active.gateway} · Reference {active.gateway_reference}</p>
          <p className="mt-1 text-sm text-muted-foreground">{expiryLabel(active.expires_at)} · {formatBillingDateTime(active.expires_at)}</p>
          <p className="mt-2 break-all text-sm">{active.payment_link}</p>
          <div className="mt-3 flex flex-wrap gap-2">
            <Button type="button" variant="outline" className="min-h-11" onClick={() => { void navigator.clipboard?.writeText(active.payment_link); setCopied(active.id) }}>
              {copied === active.id ? 'Copied' : 'Copy payment link'}
            </Button>
            {active.sandbox && (
              <>
                <Button type="button" className="min-h-11" disabled={busy} onClick={() => void handleSimulate(active, 'succeeded')}>Sandbox: simulate success</Button>
                <Button type="button" variant="outline" className="min-h-11" disabled={busy} onClick={() => void handleSimulate(active, 'failed')}>Sandbox: simulate failure</Button>
              </>
            )}
          </div>
          {active.sandbox && <p className="mt-2 text-xs text-muted-foreground">Sandbox/demo gateway — no real money moves.</p>}
        </div>
      )}

      {canInitiate && (
        <form aria-label="Initiate online payment" onSubmit={handleInitiate} className="mt-4 flex max-w-md flex-col gap-4 rounded-md border p-4">
          <h3 className="text-base font-semibold">{active ? 'Re-issue payment link' : 'Initiate online payment'}</h3>
          {active && <p className="-mt-2 text-sm text-muted-foreground">Re-issuing expires the previous active link.</p>}
          <p className="-mt-2 text-sm text-muted-foreground">Outstanding balance {formatPKR(invoice.balance)}. Partial payment is allowed.</p>
          <label className="flex flex-col gap-1 text-sm font-medium">Online amount (PKR)
            <input type="text" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} className={inputClassName} />
            <FieldError message={firstError(errors, 'amount')} />
          </label>
          <label className="flex flex-col gap-1 text-sm font-medium">Gateway
            <select value={gateway} onChange={(e) => setGateway(e.target.value as Gateway)} className={inputClassName}>
              <option value="">Choose gateway</option>
              {GATEWAYS.map((g) => <option key={g} value={g}>{g}</option>)}
            </select>
            <FieldError message={firstError(errors, 'gateway')} />
          </label>
          <FieldError message={firstError(errors, 'invoice')} />
          <Button type="submit" disabled={busy} className="min-h-11">{active ? 'Re-issue link' : 'Create payment link'}</Button>
        </form>
      )}

      {items.length > 0 && (
        <ul className="mt-4 flex flex-col gap-2 text-sm">
          {items.map((item) => (
            <li key={item.id} className="rounded-md border p-3">
              <span className="font-medium">{item.status}</span> · {formatPKR(item.amount)} via {item.gateway} · {item.gateway_reference}
              <span className="block text-muted-foreground">Initiated {formatBillingDateTime(item.initiated_at)} · Expires {formatBillingDateTime(item.expires_at)}</span>
              {item.failure_reason && <span className="block">Reason: {item.failure_reason}</span>}
              {item.payment && <span className="block">Receipt {item.payment.receipt_reference} · {item.payment.method} · reference {item.payment.reference} · recorded by online gateway</span>}
              {item.dispute_reported_at && <span className="block font-medium">Dispute reported</span>}
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
