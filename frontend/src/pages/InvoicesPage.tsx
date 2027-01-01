import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { Link } from 'react-router-dom'
import { ApiError } from '@/lib/api'
import { useAuth } from '@/context/AuthContext'
import { Button } from '@/components/ui/button'
import {
  INVOICE_STATUSES,
  canViewBilling,
  createInvoice,
  formatBillingDate,
  formatBillingDateTime,
  formatPKR,
  formatPaisa,
  lookupPatientByMrn,
  listInvoices,
  previewTotals,
  type BillingLookup,
  type DiscountType,
  type Invoice,
  type InvoiceListItem,
  type InvoiceStatus,
} from '@/lib/billing'
import { listAllServices, type Service } from '@/lib/organization'
import {
  FieldError,
  firstError,
  inputClassName,
} from '@/pages/setup/common'

/** Invoices list + create flow (Spec 008 US1, M8).
 *
 * Billing/Admin only; every other role sees a no-access message and
 * the page makes no billing API call. Creating an invoice starts
 * with the narrow exact-MRN lookup (B-12 — Billing has no patient
 * search), picks the linked appointment or encounter from that
 * result (B-09: no standalone invoices), and adds line items from
 * the active service catalog with Admin-set prices shown read-only
 * (FR-016). Totals are a preview in integer paisa; the server
 * total is authoritative and is displayed after creation.
 *
 * Judgement calls (for the M8-T06 review):
 * 1. The link picker is a single choice — one appointment OR one
 *    encounter — even though the API accepts both. One originating
 *    record is the normal counter flow (WF-04); the backend still
 *    enforces B-09 either way.
 * 2. The service picker loads the whole active catalog
 *    (listAllServices) so a service past page 1 can still be
 *    invoiced (M4-T05 reference-picker precedent). Inactive
 *    services are not offered; the backend refuses them anyway.
 * 3. Duplicate service lines are kept as separate lines, mirroring
 *    the backend (M8-T03 judgement call), rather than merged
 *    client-side.
 * 4. Required fields are not blocked client-side beyond the
 *    structural picks (patient/link/lines): discount value/reason
 *    are submitted as typed so the backend's B-05 field error is
 *    the one shown (M6-T04 judgement call #4 precedent).
 */

type StatusFilter = InvoiceStatus | ''

interface DraftLine {
  serviceId: number
  quantity: number
}

export default function InvoicesPage() {
  const { user } = useAuth()
  const canView = canViewBilling(user?.role)
  const isBilling = user?.role?.toLowerCase() === 'billing'

  const [invoices, setInvoices] = useState<InvoiceListItem[]>([])
  const [total, setTotal] = useState(0)
  const [hasNext, setHasNext] = useState(false)
  const [hasPrev, setHasPrev] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('')
  const [page, setPage] = useState(1)

  const [mrn, setMrn] = useState('')
  const [lookup, setLookup] = useState<BillingLookup | null>(null)
  const [lookupError, setLookupError] = useState<string | null>(null)
  const [lookingUp, setLookingUp] = useState(false)
  const [link, setLink] = useState<string>('')

  const [services, setServices] = useState<Service[]>([])
  const [servicesError, setServicesError] = useState<string | null>(null)
  const [pickerServiceId, setPickerServiceId] = useState('')
  const [pickerQuantity, setPickerQuantity] = useState('1')
  const [lines, setLines] = useState<DraftLine[]>([])

  const [discountOn, setDiscountOn] = useState(false)
  const [discountType, setDiscountType] = useState<DiscountType>('percentage')
  const [discountValue, setDiscountValue] = useState('')
  const [discountReason, setDiscountReason] = useState('')

  const [fieldErrors, setFieldErrors] = useState<
    Record<string, string[]> | undefined
  >()
  const [formError, setFormError] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const [created, setCreated] = useState<Invoice | null>(null)

  const loadedOnce = useRef(false)
  const lastParams = useRef<{ status?: InvoiceStatus; page?: number }>({})

  const load = useCallback(
    async (params: { status?: InvoiceStatus; page?: number }) => {
      if (!canView) return
      lastParams.current = params
      if (!loadedOnce.current) setLoading(true)
      setError(null)
      try {
        const data = await listInvoices(params)
        if (lastParams.current !== params) return
        setInvoices(data.results)
        setTotal(data.count)
        setHasNext(data.next !== null)
        setHasPrev(data.previous !== null)
      } catch (err) {
        setError(
          err instanceof ApiError ? err.detail : 'Could not load invoices.',
        )
      } finally {
        if (!loadedOnce.current) {
          setLoading(false)
          loadedOnce.current = true
        }
      }
    },
    [canView],
  )

  useEffect(() => {
    void load({ page: 1 })
  }, [load])

  useEffect(() => {
    if (!canView) return
    void (async () => {
      try {
        setServices(await listAllServices({ is_active: true }))
      } catch (err) {
        setServicesError(
          err instanceof ApiError
            ? err.detail
            : 'Could not load the service catalog.',
        )
      }
    })()
  }, [canView])

  function handleStatusFilter(value: string) {
    setStatusFilter(value as StatusFilter)
    setPage(1)
    const params: { status?: InvoiceStatus; page?: number } = { page: 1 }
    if (value !== '') params.status = value as InvoiceStatus
    void load(params)
  }

  function handlePage(nextPage: number) {
    setPage(nextPage)
    const params: { status?: InvoiceStatus; page?: number } = {
      page: nextPage,
    }
    if (statusFilter !== '') params.status = statusFilter
    void load(params)
  }

  async function handleLookup(event: FormEvent) {
    event.preventDefault()
    setLookupError(null)
    setLookup(null)
    setLink('')
    if (mrn.trim() === '') {
      setLookupError('Enter the patient MRN.')
      return
    }
    setLookingUp(true)
    try {
      setLookup(await lookupPatientByMrn(mrn.trim()))
    } catch (err) {
      setLookupError(
        err instanceof ApiError
          ? err.detail
          : 'Could not look up that MRN.',
      )
    } finally {
      setLookingUp(false)
    }
  }

  function serviceById(id: number): Service | undefined {
    return services.find((service) => service.id === id)
  }

  function handleAddLine() {
    const serviceId = Number(pickerServiceId)
    const quantity = Number(pickerQuantity)
    if (!pickerServiceId || !serviceById(serviceId)) {
      setFormError('Choose a service to add.')
      return
    }
    if (!Number.isInteger(quantity) || quantity < 1) {
      setFormError('Quantity must be a whole number of at least 1.')
      return
    }
    setFormError(null)
    setLines((current) => [...current, { serviceId, quantity }])
    setPickerServiceId('')
    setPickerQuantity('1')
  }

  const preview = previewTotals(
    lines.map((line) => ({
      unitPrice: serviceById(line.serviceId)?.price ?? '0.00',
      quantity: line.quantity,
    })),
    discountOn ? { type: discountType, value: discountValue } : null,
  )

  async function handleCreate(event: FormEvent) {
    event.preventDefault()
    setFieldErrors(undefined)
    setFormError(null)
    if (!lookup) {
      setFormError('Look up the patient by MRN first.')
      return
    }
    if (link === '') {
      setFormError(
        'Choose the linked appointment or encounter — standalone invoices are not allowed.',
      )
      return
    }
    if (lines.length === 0) {
      setFormError('Add at least one line item.')
      return
    }
    const [linkKind, linkId] = link.split(':')
    setCreating(true)
    try {
      const invoice = await createInvoice({
        patient: lookup.patient.id,
        ...(linkKind === 'appointment'
          ? { appointment: linkId }
          : { encounter: linkId }),
        lines: lines.map((line) => ({
          service: line.serviceId,
          quantity: line.quantity,
        })),
        ...(discountOn
          ? {
              discount: {
                type: discountType,
                value: discountValue.trim(),
                reason: discountReason.trim(),
              },
            }
          : {}),
      })
      setCreated(invoice)
      setLines([])
      setDiscountOn(false)
      setDiscountValue('')
      setDiscountReason('')
      void load(lastParams.current)
    } catch (err) {
      if (err instanceof ApiError && err.fieldErrors) {
        setFieldErrors(err.fieldErrors)
      } else {
        setFormError(
          err instanceof ApiError
            ? err.detail
            : 'Could not create the invoice.',
        )
      }
    } finally {
      setCreating(false)
    }
  }

  if (!canView) {
    return (
      <div>
        <h1 className="text-2xl font-semibold">Invoices</h1>
        <p className="mt-4 text-sm text-muted-foreground">
          Your role has no billing access in v1.
        </p>
      </div>
    )
  }

  return (
    <div>
      <h1 className="text-2xl font-semibold">Invoices</h1>
      <p className="mt-1 text-sm text-muted-foreground">
        Billing workspace — invoices newest first, amounts in PKR, times
        in Asia/Karachi.
      </p>

      <form
        onSubmit={(event) => event.preventDefault()}
        className="mt-4 flex flex-wrap items-end gap-2"
      >
        <label className="flex flex-col gap-1 text-sm font-medium">
          Status
          <select
            value={statusFilter}
            onChange={(event) => handleStatusFilter(event.target.value)}
            className={inputClassName}
          >
            <option value="">All</option>
            {INVOICE_STATUSES.map((status) => (
              <option key={status} value={status}>
                {status}
              </option>
            ))}
          </select>
        </label>
      </form>

      {error && (
        <p role="alert" className="mt-4 text-sm text-destructive">
          {error}
        </p>
      )}

      {created && (
        <section
          aria-label="Invoice created"
          className="mt-4 rounded-md border p-4"
        >
          <h2 className="text-lg font-semibold">Invoice created.</h2>
          <p className="mt-1 text-sm">
            {created.invoice_number} — {created.patient.full_name} (
            {created.patient.mrn}) — {created.status} — total{' '}
            {formatPKR(created.total)}, balance {formatPKR(created.balance)}.
          </p>
          <div className="mt-3 flex gap-2">
            <Button asChild>
              <Link to={`/invoices/${created.id}`}>Open invoice</Link>
            </Button>
            <Button
              type="button"
              variant="outline"
              onClick={() => setCreated(null)}
            >
              Dismiss
            </Button>
          </div>
        </section>
      )}

      <form
        aria-label="Create an invoice"
        onSubmit={handleCreate}
        className="mt-4 flex max-w-2xl flex-col gap-4 rounded-md border p-4"
      >
        <h2 className="text-lg font-semibold">Create an invoice</h2>

        <div className="flex flex-col gap-2">
          <label className="flex flex-col gap-1 text-sm font-medium">
            Patient MRN
            <span className="flex flex-wrap gap-2">
              <input
                type="text"
                value={mrn}
                onChange={(event) => setMrn(event.target.value)}
                className={inputClassName}
                placeholder="MC-YYYY-NNNNNN"
              />
              <Button
                type="button"
                variant="outline"
                disabled={lookingUp}
                onClick={(event) => void handleLookup(event)}
              >
                Look up patient
              </Button>
            </span>
          </label>
          <p className="text-xs text-muted-foreground">
            Exact MRN only — billing has no patient search in v1. Every
            lookup is audited.
          </p>
          {lookupError && (
            <p role="alert" className="text-sm text-destructive">
              {lookupError}
            </p>
          )}
          <FieldError message={firstError(fieldErrors, 'patient')} />
          {lookup && (
            <p className="text-sm">
              Patient: <span className="font-medium">
                {lookup.patient.full_name}
              </span>{' '}
              ({lookup.patient.mrn})
            </p>
          )}
        </div>

        {lookup && (
          <fieldset className="flex flex-col gap-2">
            <legend className="text-sm font-medium">
              Linked appointment or encounter
            </legend>
            {lookup.appointments.length === 0 &&
            lookup.encounters.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                This patient has no appointments or encounters to bill
                against yet.
              </p>
            ) : (
              <>
                {lookup.appointments.map((appointment) => (
                  <label
                    key={appointment.id}
                    className="flex items-center gap-2 text-sm"
                  >
                    <input
                      type="radio"
                      name="invoice-link"
                      value={`appointment:${appointment.id}`}
                      checked={link === `appointment:${appointment.id}`}
                      onChange={(event) => setLink(event.target.value)}
                    />
                    Appointment — {formatBillingDate(appointment.date)} —{' '}
                    {appointment.status}
                  </label>
                ))}
                {lookup.encounters.map((encounter) => (
                  <label
                    key={encounter.id}
                    className="flex items-center gap-2 text-sm"
                  >
                    <input
                      type="radio"
                      name="invoice-link"
                      value={`encounter:${encounter.id}`}
                      checked={link === `encounter:${encounter.id}`}
                      onChange={(event) => setLink(event.target.value)}
                    />
                    Encounter — {formatBillingDate(encounter.date)} —{' '}
                    {encounter.status}
                  </label>
                ))}
              </>
            )}
            <FieldError message={firstError(fieldErrors, 'appointment')} />
            <FieldError message={firstError(fieldErrors, 'encounter')} />
          </fieldset>
        )}

        <div className="flex flex-col gap-2">
          <span className="text-sm font-medium">Line items</span>
          {servicesError && (
            <p role="alert" className="text-sm text-destructive">
              {servicesError}
            </p>
          )}
          <div className="flex flex-wrap items-end gap-2">
            <label className="flex min-w-0 flex-1 flex-col gap-1 text-sm font-medium">
              Service
              <select
                value={pickerServiceId}
                onChange={(event) => setPickerServiceId(event.target.value)}
                className={inputClassName}
              >
                <option value="">Select a service</option>
                {services.map((service) => (
                  <option key={service.id} value={service.id}>
                    {service.code} — {service.name} —{' '}
                    {formatPKR(service.price)}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex flex-col gap-1 text-sm font-medium">
              Quantity
              <input
                type="number"
                min={1}
                step={1}
                value={pickerQuantity}
                onChange={(event) => setPickerQuantity(event.target.value)}
                className={`${inputClassName} w-24`}
              />
            </label>
            <Button type="button" variant="outline" onClick={handleAddLine}>
              Add line
            </Button>
          </div>
          <FieldError message={firstError(fieldErrors, 'lines')} />
          {lines.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No line items yet. Prices are set by an Admin and
              snapshotted onto the invoice.
            </p>
          ) : (
            <div className="overflow-x-auto"><table className="w-full min-w-[36rem] text-left text-sm">
              <thead>
                <tr className="border-b">
                  <th className="py-2 pr-4 font-medium">Service</th>
                  <th className="py-2 pr-4 font-medium">Unit price</th>
                  <th className="py-2 pr-4 font-medium">Quantity</th>
                  <th className="py-2 pr-4 font-medium">Line total</th>
                  <th className="py-2 font-medium">Actions</th>
                </tr>
              </thead>
              <tbody>
                {lines.map((line, index) => {
                  const service = serviceById(line.serviceId)
                  const linePreview = previewTotals([
                    {
                      unitPrice: service?.price ?? '0.00',
                      quantity: line.quantity,
                    },
                  ])
                  return (
                    <tr key={index} className="border-b">
                      <td className="py-2 pr-4">
                        {service
                          ? `${service.code} — ${service.name}`
                          : 'Service'}
                      </td>
                      <td className="py-2 pr-4">
                        {service ? formatPKR(service.price) : '—'}
                      </td>
                      <td className="py-2 pr-4">
                        <input
                          type="number"
                          min={1}
                          step={1}
                          aria-label={`Quantity for line ${index + 1}`}
                          value={line.quantity}
                          onChange={(event) => {
                            const quantity = Number(event.target.value)
                            setLines((current) =>
                              current.map((item, itemIndex) =>
                                itemIndex === index
                                  ? {
                                      ...item,
                                      quantity:
                                        Number.isInteger(quantity) &&
                                        quantity >= 1
                                          ? quantity
                                          : item.quantity,
                                    }
                                  : item,
                              ),
                            )
                          }}
                          className={`${inputClassName} w-20`}
                        />
                      </td>
                      <td className="py-2 pr-4">
                        PKR {formatPaisa(linePreview.subtotalPaisa)}
                      </td>
                      <td className="py-2">
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() =>
                            setLines((current) =>
                              current.filter(
                                (_, itemIndex) => itemIndex !== index,
                              ),
                            )
                          }
                        >
                          Remove
                        </Button>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table></div>
          )}
        </div>

        <div className="flex flex-col gap-2">
          <label className="flex items-center gap-2 text-sm font-medium">
            <input
              type="checkbox"
              checked={discountOn}
              onChange={(event) => setDiscountOn(event.target.checked)}
            />
            Apply a discount
          </label>
          {discountOn && (
            <>
              <div className="flex flex-wrap items-end gap-2">
                <label className="flex flex-col gap-1 text-sm font-medium">
                  Discount type
                  <select
                    value={discountType}
                    onChange={(event) =>
                      setDiscountType(event.target.value as DiscountType)
                    }
                    className={inputClassName}
                  >
                    <option value="percentage">Percentage</option>
                    <option value="fixed">Fixed amount (PKR)</option>
                  </select>
                </label>
                <label className="flex flex-col gap-1 text-sm font-medium">
                  Discount value
                  <input
                    type="text"
                    inputMode="decimal"
                    value={discountValue}
                    onChange={(event) => setDiscountValue(event.target.value)}
                    className={`${inputClassName} w-32`}
                  />
                </label>
              </div>
              <FieldError
                message={firstError(fieldErrors, 'discount.value')}
              />
              <label className="flex flex-col gap-1 text-sm font-medium">
                Discount reason
                <input
                  type="text"
                  value={discountReason}
                  onChange={(event) => setDiscountReason(event.target.value)}
                  className={inputClassName}
                />
              </label>
              <FieldError
                message={firstError(fieldErrors, 'discount.reason')}
              />
              <p className="text-xs text-muted-foreground">
                {isBilling
                  ? 'Billing may apply a discount of up to 10% of the subtotal; a larger discount needs an Admin. A reason is always required.'
                  : 'A discount reason is always required and recorded with the authorising user.'}
              </p>
            </>
          )}
        </div>

        <dl
          aria-label="Preview totals"
          className="grid max-w-sm grid-cols-2 gap-x-8 gap-y-1 text-sm"
        >
          <dt>Subtotal (preview)</dt>
          <dd className="text-right">
            PKR {formatPaisa(preview.subtotalPaisa)}
          </dd>
          <dt>Discount (preview)</dt>
          <dd className="text-right">
            PKR {formatPaisa(preview.discountPaisa)}
          </dd>
          <dt>Tax</dt>
          <dd className="text-right">PKR 0.00</dd>
          <dt className="font-medium">Total (preview)</dt>
          <dd className="text-right font-medium">
            PKR {formatPaisa(preview.totalPaisa)}
          </dd>
        </dl>
        <p className="-mt-2 text-xs text-muted-foreground">
          Preview only — the server computes the authoritative total
          from catalog prices at creation.
        </p>

        {formError && (
          <p role="alert" className="text-sm text-destructive">
            {formError}
          </p>
        )}
        <div className="flex gap-2">
          <Button type="submit" disabled={creating}>
            Create invoice
          </Button>
        </div>
      </form>

      {loading ? (
        <p className="mt-4 text-sm text-muted-foreground">Loading…</p>
      ) : invoices.length === 0 ? (
        <p className="mt-4 text-sm text-muted-foreground">No invoices yet.</p>
      ) : (
        <>
          <p className="mt-4 text-sm text-muted-foreground">
            {total} invoice{total === 1 ? '' : 's'} found.
          </p>
          <div className="overflow-x-auto"><table className="mt-2 w-full min-w-[36rem] text-left text-sm">
            <thead>
              <tr className="border-b">
                <th className="py-2 pr-4 font-medium">Invoice</th>
                <th className="py-2 pr-4 font-medium">Patient</th>
                <th className="py-2 pr-4 font-medium">MRN</th>
                <th className="py-2 pr-4 font-medium">Status</th>
                <th className="py-2 pr-4 font-medium">Total</th>
                <th className="py-2 pr-4 font-medium">Balance</th>
                <th className="py-2 pr-4 font-medium">Created</th>
              </tr>
            </thead>
            <tbody>
              {invoices.map((invoice) => (
                <tr key={invoice.id} className="border-b">
                  <td className="py-2 pr-4 font-medium">
                    <Link
                      to={`/invoices/${invoice.id}`}
                      className="text-primary underline underline-offset-4"
                    >
                      {invoice.invoice_number}
                    </Link>
                  </td>
                  <td className="py-2 pr-4">{invoice.patient.full_name}</td>
                  <td className="py-2 pr-4">{invoice.patient.mrn}</td>
                  <td className="py-2 pr-4">{invoice.status}</td>
                  <td className="py-2 pr-4">{formatPKR(invoice.total)}</td>
                  <td className="py-2 pr-4">{formatPKR(invoice.balance)}</td>
                  <td className="py-2 pr-4">
                    {formatBillingDateTime(invoice.created_at)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table></div>
          <div className="mt-4 flex gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!hasPrev}
              onClick={() => handlePage(page - 1)}
            >
              Previous
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!hasNext}
              onClick={() => handlePage(page + 1)}
            >
              Next
            </Button>
          </div>
        </>
      )}
    </div>
  )
}
