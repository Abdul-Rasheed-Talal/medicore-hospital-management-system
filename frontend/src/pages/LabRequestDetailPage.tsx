import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { Link, useParams } from 'react-router-dom'
import { ApiError } from '@/lib/api'
import { useAuth } from '@/context/AuthContext'
import { Button } from '@/components/ui/button'
import {
  LAB_RESULT_FIELDS,
  canCancelLabRequest,
  canCorrectLabResults,
  canEnterLabResults,
  canProcessLabRequests,
  canViewLabRequests,
  advanceLabRequest,
  cancelLabRequest,
  createResultCorrection,
  enterLabResult,
  formatLabDateTime,
  getLabRequest,
  labResultFieldLabel,
  nextLabStatus,
  type LabRequest,
  type LabResult,
  type LabResultField,
} from '@/lib/laboratory'
import {
  FieldError,
  firstError,
  inputClassName,
} from '@/pages/setup/common'

/** Lab request detail (Spec 007, M6): Lab staff work the request
 * through its states, enter results, and correct completed results
 * through a traceable correction; the requesting Doctor reviews their
 * own results read-only and may cancel before completion. Admin and
 * the other roles have no lab access at all. The backend enforces
 * the state machine (L-04), the terminal Completed state (L-05), and
 * the role rules; the frontend only hides controls and shows the
 * errors the backend returns.
 *
 * There is no approve action anywhere (L-10: no approval step in
 * v1). Results are shown as recorded — never flagged or interpreted
 * (L-11). The patient is shown as MRN + name only, never
 * national_id (L-06), and the linked encounter is shown as id,
 * status, and datetime only — no notes or further clinical content.
 *
 * Judgement calls (for the M6-T06 review):
 * 1. The correction form prefills the corrected value from the
 *    result's current value for the chosen field, and the advance
 *    form prefills the specimen type from the request. Both sync
 *    effects run only when a different record (or a different field)
 *    loads — a refetch of the same record must not wipe typed
 *    edits (M5-T05/M5-T06 form-sync precedent). The probe test
 *    locks this in for a multi-result panel: correcting one result
 *    refetches the whole request, and a typed correction on another
 *    result must survive.
 * 2. After entering a result or recording a correction the page
 *    refetches the request, so the nested results and correction
 *    history shown are the stored ones (the encounters detail page
 *    does the same after a correction). After an advance or a
 *    cancel the response already carries the new status, so no
 *    refetch is needed.
 * 3. The result-entry form is shown for In-progress AND Completed
 *    requests (T03 judgement call #2: a Completed request may take
 *    a further panel result). CONFIRMED in M6-T06: US2-4 was amended
 *    so results are entered only from In-progress or Completed.
 * 4. `collected_at` is sent only when the Lab user enters one; the
 *    backend defaults it to now and refuses a future time (T03
 *    judgement call #10).
 */

function ResultCorrectionForm({
  result,
  onRecorded,
}: {
  result: LabResult
  onRecorded: () => void
}) {
  const [field, setField] = useState<LabResultField>('value')
  const [value, setValue] = useState(result[field])
  const [reason, setReason] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [fieldErrors, setFieldErrors] = useState<
    Record<string, string[]> | undefined
  >()
  const [correcting, setCorrecting] = useState(false)

  // Prefill from the result's current value for the chosen field —
  // but only when a DIFFERENT result loads or the field changes
  // (judgement call #1). A refetch of the same result must not wipe
  // typed-but-unsaved text. The ref starts synced to the initial
  // result/field (useState already prefilled from it): re-syncing
  // on mount would restore the prefill over a clear that lands
  // before the passive effect flushes — the flake that sent
  // new_value "5.25.4" in post-merge main CI 2026-12-24.
  const synced = useRef<{ id: string; field: LabResultField }>({
    id: result.id,
    field,
  })
  useEffect(() => {
    if (
      synced.current?.id === result.id &&
      synced.current?.field === field
    ) {
      return
    }
    synced.current = { id: result.id, field }
    setValue(result[field])
  }, [result, field])

  async function handleCorrect(event: FormEvent) {
    event.preventDefault()
    setError(null)
    setFieldErrors(undefined)
    if (value.trim() === '') {
      setError('Enter the corrected value.')
      return
    }
    if (reason.trim() === '') {
      setError('A reason is required for a correction.')
      return
    }
    setCorrecting(true)
    try {
      await createResultCorrection(result.id, {
        field,
        new_value: value.trim(),
        reason: reason.trim(),
      })
      setReason('')
      onRecorded()
    } catch (err) {
      if (err instanceof ApiError && err.fieldErrors) {
        setFieldErrors(err.fieldErrors)
      } else {
        setError(
          err instanceof ApiError
            ? err.detail
            : 'Could not record the correction.',
        )
      }
    } finally {
      setCorrecting(false)
    }
  }

  return (
    <form
      aria-label={`Record a correction for result ${result.value} ${result.unit}`}
      onSubmit={handleCorrect}
      className="mt-3 flex max-w-md flex-col gap-3 rounded-md border p-3"
    >
      <h3 className="text-base font-semibold">Record a correction</h3>
      <label className="flex flex-col gap-1 text-sm font-medium">
        What to correct
        <select
          value={field}
          onChange={(event) =>
            setField(event.target.value as LabResultField)
          }
          className={inputClassName}
        >
          {LAB_RESULT_FIELDS.map((option) => (
            <option key={option} value={option}>
              {labResultFieldLabel(option)}
            </option>
          ))}
        </select>
      </label>
      <label
        className="flex flex-col gap-1 text-sm font-medium"
        htmlFor={`correction-value-${result.id}`}
      >
        Corrected value
        <input
          id={`correction-value-${result.id}`}
          type="text"
          value={value}
          onChange={(event) => setValue(event.target.value)}
          className={inputClassName}
        />
        <FieldError message={firstError(fieldErrors, 'new_value')} />
      </label>
      <label
        className="flex flex-col gap-1 text-sm font-medium"
        htmlFor={`correction-reason-${result.id}`}
      >
        Reason for the correction
        <input
          id={`correction-reason-${result.id}`}
          type="text"
          value={reason}
          onChange={(event) => setReason(event.target.value)}
          className={inputClassName}
        />
        <FieldError message={firstError(fieldErrors, 'reason')} />
      </label>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <div className="flex gap-2">
        <Button type="submit" disabled={correcting}>
          Record correction
        </Button>
      </div>
    </form>
  )
}

export default function LabRequestDetailPage() {
  const { id } = useParams()
  const { user } = useAuth()
  const canView = canViewLabRequests(user?.role)
  const canProcess = canProcessLabRequests(user?.role)
  const canEnterResults = canEnterLabResults(user?.role)
  const canCorrect = canCorrectLabResults(user?.role)
  const canCancel = canCancelLabRequest(user?.role)

  const [request, setRequest] = useState<LabRequest | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [acting, setActing] = useState(false)

  const [specimenType, setSpecimenType] = useState('')
  const [collectedAt, setCollectedAt] = useState('')
  const [advanceFieldErrors, setAdvanceFieldErrors] = useState<
    Record<string, string[]> | undefined
  >()

  const [resultValue, setResultValue] = useState('')
  const [resultUnit, setResultUnit] = useState('')
  const [resultReferenceRange, setResultReferenceRange] = useState('')
  const [resultFieldErrors, setResultFieldErrors] = useState<
    Record<string, string[]> | undefined
  >()
  const [resultError, setResultError] = useState<string | null>(null)
  const [enteringResult, setEnteringResult] = useState(false)

  const [cancelReason, setCancelReason] = useState('')
  const [cancelError, setCancelError] = useState<string | null>(null)
  const [cancelling, setCancelling] = useState(false)

  const load = useCallback(async () => {
    if (!id || !canView) return
    setLoading(true)
    setError(null)
    try {
      setRequest(await getLabRequest(id))
    } catch (err) {
      setError(
        err instanceof ApiError ? err.detail : 'Could not load the request.',
      )
    } finally {
      setLoading(false)
    }
  }, [id, canView])

  useEffect(() => {
    void load()
  }, [load])

  // Prefill the specimen type from the loaded request — but only
  // when a DIFFERENT request loads (judgement call #1). The request
  // object changes identity on every reload, and re-syncing then
  // would silently wipe typed-but-unsaved edits.
  const syncedRequestId = useRef<string | null>(null)
  useEffect(() => {
    if (!request) return
    if (syncedRequestId.current === request.id) return
    syncedRequestId.current = request.id
    setSpecimenType(request.specimen_type ?? '')
  }, [request])

  if (!canView) {
    return (
      <div>
        <h1 className="text-2xl font-semibold">Lab request</h1>
        <p className="mt-4 text-sm text-muted-foreground">
          Your role has no lab access in v1.
        </p>
      </div>
    )
  }

  if (loading) {
    return <p className="text-sm text-muted-foreground">Loading…</p>
  }

  if (error && !request) {
    return (
      <div>
        <h1 className="text-2xl font-semibold">Lab request</h1>
        <p role="alert" className="mt-4 text-sm text-destructive">
          {error}
        </p>
      </div>
    )
  }

  if (!request) return null

  const nextStatus = nextLabStatus(request.status)
  const canAdvance = canProcess && nextStatus !== null
  const showResultForm =
    canEnterResults &&
    (request.status === 'In-progress' || request.status === 'Completed')
  const showCancelForm =
    canCancel &&
    request.status !== 'Completed' &&
    request.status !== 'Cancelled'

  async function reload() {
    if (!id) return
    try {
      setRequest(await getLabRequest(id))
    } catch (err) {
      setActionError(
        err instanceof ApiError ? err.detail : 'Could not reload the request.',
      )
    }
  }

  async function handleAdvance() {
    if (!request || !nextStatus) return
    setAdvanceFieldErrors(undefined)
    setActionError(null)
    setActing(true)
    try {
      const updated = await advanceLabRequest(request.id, {
        status: nextStatus,
        ...(nextStatus === 'Collected'
          ? {
              specimen_type:
                specimenType.trim() === '' ? undefined : specimenType.trim(),
              collected_at:
                collectedAt.trim() === '' ? undefined : collectedAt.trim(),
            }
          : {}),
      })
      setRequest(updated)
      setNotice(`Request marked ${nextStatus}.`)
    } catch (err) {
      if (err instanceof ApiError && err.fieldErrors) {
        setAdvanceFieldErrors(err.fieldErrors)
      } else {
        setActionError(
          err instanceof ApiError ? err.detail : 'Could not advance the request.',
        )
      }
    } finally {
      setActing(false)
    }
  }

  async function handleEnterResult(event: FormEvent) {
    event.preventDefault()
    if (!request) return
    setResultFieldErrors(undefined)
    setResultError(null)
    setEnteringResult(true)
    try {
      await enterLabResult(request.id, {
        value: resultValue,
        unit: resultUnit,
        reference_range: resultReferenceRange,
      })
      setResultValue('')
      setResultUnit('')
      setResultReferenceRange('')
      setNotice('Result entered.')
      await reload()
    } catch (err) {
      if (err instanceof ApiError && err.fieldErrors) {
        setResultFieldErrors(err.fieldErrors)
      } else {
        setResultError(
          err instanceof ApiError ? err.detail : 'Could not enter the result.',
        )
      }
    } finally {
      setEnteringResult(false)
    }
  }

  async function handleCancel(event: FormEvent) {
    event.preventDefault()
    if (!request) return
    setCancelError(null)
    if (cancelReason.trim() === '') {
      setCancelError('A reason is required to cancel a request.')
      return
    }
    setCancelling(true)
    try {
      const updated = await cancelLabRequest(request.id, cancelReason.trim())
      setRequest(updated)
      setCancelReason('')
      setNotice('Request cancelled.')
    } catch (err) {
      if (err instanceof ApiError && err.fieldErrors) {
        setCancelError(
          Object.entries(err.fieldErrors)
            .map(([key, messages]) => `${key}: ${messages.join(' ')}`)
            .join(' '),
        )
      } else {
        setCancelError(
          err instanceof ApiError
            ? err.detail
            : 'Could not cancel the request.',
        )
      }
    } finally {
      setCancelling(false)
    }
  }

  return (
    <div>
      <p className="text-sm text-muted-foreground">
        <Link to="/lab" className="text-primary underline underline-offset-4">
          ← Laboratory
        </Link>
      </p>
      <h1 className="mt-2 text-2xl font-semibold">{request.test_name}</h1>
      <p className="mt-1 text-sm text-muted-foreground">
        {request.patient.full_name} · MRN{' '}
        <span className="font-medium">{request.patient.mrn}</span> · Status{' '}
        <span>{request.status}</span> · Requested by{' '}
        {request.requester.full_name} ·{' '}
        {formatLabDateTime(request.created_at)}
      </p>

      {notice && (
        <p role="status" className="mt-4 text-sm text-muted-foreground">
          {notice}
        </p>
      )}
      {actionError && (
        <p role="alert" className="mt-4 text-sm text-destructive">
          {actionError}
        </p>
      )}

      <section aria-label="Request details" className="mt-4">
        <dl className="grid max-w-2xl grid-cols-1 gap-x-8 gap-y-2 text-sm sm:grid-cols-2">
          <div>
            <dt className="font-medium">Requested by</dt>
            <dd>{request.requester.full_name}</dd>
          </div>
          <div>
            <dt className="font-medium">Specimen type</dt>
            <dd>{request.specimen_type ?? '—'}</dd>
          </div>
          <div>
            <dt className="font-medium">Collected</dt>
            <dd>
              {request.collected_at
                ? `${formatLabDateTime(request.collected_at)}${request.collected_by ? ` by ${request.collected_by}` : ''}`
                : '—'}
            </dd>
          </div>
          <div>
            <dt className="font-medium">Linked encounter</dt>
            <dd>
              {request.encounter.status} ·{' '}
              {formatLabDateTime(request.encounter.encounter_datetime)}
            </dd>
          </div>
          {request.status === 'Cancelled' && (
            <div>
              <dt className="font-medium">Cancelled</dt>
              <dd>
                {request.cancelled_by ?? '—'}
                {request.cancelled_at
                  ? ` · ${formatLabDateTime(request.cancelled_at)}`
                  : ''}
                {request.cancellation_reason
                  ? ` · ${request.cancellation_reason}`
                  : ''}
              </dd>
            </div>
          )}
        </dl>
      </section>

      {canAdvance && (
        <section aria-label="Advance request" className="mt-6 max-w-md">
          <h2 className="text-lg font-semibold">Next step</h2>
          {nextStatus === 'Collected' && (
            <div className="mt-2 flex flex-col gap-3">
              <label className="flex flex-col gap-1 text-sm font-medium">
                Specimen type
                <input
                  type="text"
                  value={specimenType}
                  onChange={(event) => setSpecimenType(event.target.value)}
                  className={inputClassName}
                  placeholder="e.g. Venous blood"
                />
                <FieldError
                  message={firstError(advanceFieldErrors, 'specimen_type')}
                />
              </label>
              <label className="flex flex-col gap-1 text-sm font-medium">
                Collected at (optional — defaults to now)
                <input
                  type="datetime-local"
                  value={collectedAt}
                  onChange={(event) => setCollectedAt(event.target.value)}
                  className={inputClassName}
                />
                <FieldError
                  message={firstError(advanceFieldErrors, 'collected_at')}
                />
              </label>
            </div>
          )}
          {advanceFieldErrors &&
            Object.keys(advanceFieldErrors).length > 0 &&
            nextStatus !== 'Collected' && (
              <p role="alert" className="mt-2 text-sm text-destructive">
                {Object.entries(advanceFieldErrors)
                  .map(([key, messages]) => `${key}: ${messages.join(' ')}`)
                  .join(' ')}
              </p>
            )}
          <Button
            type="button"
            className="mt-2"
            disabled={acting}
            onClick={() => void handleAdvance()}
          >
            Mark {nextStatus.toLowerCase()}
          </Button>
        </section>
      )}

      {showResultForm && (
        <form
          aria-label="Enter a result"
          onSubmit={handleEnterResult}
          className="mt-6 flex max-w-md flex-col gap-4 rounded-md border p-4"
        >
          <h2 className="text-lg font-semibold">Enter a result</h2>
          <p className="-mt-2 text-sm text-muted-foreground">
            Entering a result completes the request. A further result may
            be added afterwards for a panel.
          </p>
          <label className="flex flex-col gap-1 text-sm font-medium">
            Result value
            <input
              type="text"
              value={resultValue}
              onChange={(event) => setResultValue(event.target.value)}
              className={inputClassName}
            />
            <FieldError message={firstError(resultFieldErrors, 'value')} />
          </label>
          <label className="flex flex-col gap-1 text-sm font-medium">
            Unit
            <input
              type="text"
              value={resultUnit}
              onChange={(event) => setResultUnit(event.target.value)}
              className={inputClassName}
            />
            <FieldError message={firstError(resultFieldErrors, 'unit')} />
          </label>
          <label className="flex flex-col gap-1 text-sm font-medium">
            Reference range
            <input
              type="text"
              value={resultReferenceRange}
              onChange={(event) =>
                setResultReferenceRange(event.target.value)
              }
              className={inputClassName}
            />
            <FieldError
              message={firstError(resultFieldErrors, 'reference_range')}
            />
          </label>
          {resultError && (
            <p role="alert" className="text-sm text-destructive">
              {resultError}
            </p>
          )}
          <div className="flex gap-2">
            <Button type="submit" disabled={enteringResult}>
              Enter result
            </Button>
          </div>
        </form>
      )}

      <section aria-label="Results" className="mt-6 max-w-2xl">
        <h2 className="text-lg font-semibold">Results</h2>
        {request.results.length === 0 ? (
          <p className="mt-2 text-sm text-muted-foreground">
            No results entered yet.
          </p>
        ) : (
          <ul className="mt-2 flex flex-col gap-4">
            {request.results.map((result) => (
              <li key={result.id} className="rounded-md border p-4 text-sm">
                <dl className="grid grid-cols-1 gap-y-1 sm:grid-cols-2">
                  <div>
                    <dt className="font-medium">Value</dt>
                    <dd>{result.value}</dd>
                  </div>
                  <div>
                    <dt className="font-medium">Unit</dt>
                    <dd>{result.unit}</dd>
                  </div>
                  <div>
                    <dt className="font-medium">Reference range</dt>
                    <dd>{result.reference_range}</dd>
                  </div>
                  <div>
                    <dt className="font-medium">Entered by</dt>
                    <dd>
                      {result.author ?? '—'} ·{' '}
                      {formatLabDateTime(result.entered_at)}
                    </dd>
                  </div>
                  <div>
                    <dt className="font-medium">Approval</dt>
                    <dd>{result.approval_status}</dd>
                  </div>
                </dl>
                {(result.corrections ?? []).length > 0 && (
                  <div className="mt-3">
                    <h3 className="font-semibold">Correction history</h3>
                    <ul className="mt-2 flex flex-col gap-2">
                      {result.corrections.map((correction) => (
                        <li
                          key={correction.id}
                          className="rounded-md border p-3 text-sm"
                        >
                          <p className="font-medium">
                            {labResultFieldLabel(correction.field)}
                          </p>
                          <p>
                            <span className="text-muted-foreground">
                              Was:{' '}
                            </span>
                            {correction.old_value}
                          </p>
                          <p>
                            <span className="text-muted-foreground">
                              Now:{' '}
                            </span>
                            {correction.new_value}
                          </p>
                          <p className="text-xs text-muted-foreground">
                            by {correction.author ?? '—'} ·{' '}
                            {formatLabDateTime(correction.created_at)} ·{' '}
                            {correction.reason}
                          </p>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                {canCorrect && (
                  <ResultCorrectionForm
                    result={result}
                    onRecorded={() => {
                      setNotice('Correction recorded.')
                      void reload()
                    }}
                  />
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      {showCancelForm && (
        <form
          aria-label="Cancel request"
          onSubmit={handleCancel}
          className="mt-6 flex max-w-md flex-col gap-4 rounded-md border p-4"
        >
          <h2 className="text-lg font-semibold">Cancel request</h2>
          <p className="-mt-2 text-sm text-muted-foreground">
            Cancellation needs a reason. A completed request cannot be
            cancelled — correct its result instead.
          </p>
          <label className="flex flex-col gap-1 text-sm font-medium">
            Cancellation reason
            <input
              type="text"
              value={cancelReason}
              onChange={(event) => setCancelReason(event.target.value)}
              className={inputClassName}
            />
          </label>
          {cancelError && (
            <p role="alert" className="text-sm text-destructive">
              {cancelError}
            </p>
          )}
          <div className="flex gap-2">
            <Button type="submit" variant="outline" disabled={cancelling}>
              Cancel request
            </Button>
          </div>
        </form>
      )}
    </div>
  )
}
