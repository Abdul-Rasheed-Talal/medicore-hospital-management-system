import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { Link, useParams } from 'react-router-dom'
import { ApiError } from '@/lib/api'
import { useAuth } from '@/context/AuthContext'
import { Button } from '@/components/ui/button'
import {
  canViewPrescriptions,
  cancelPrescription,
  finalizePrescription,
  formatPrescriptionDateTime,
  getPrescription,
  updatePrescription,
  type Prescription,
} from '@/lib/prescriptions'
import {
  FieldError,
  firstError,
  inputClassName,
} from '@/pages/setup/common'

/** Prescription detail (Spec 006, M7): the prescriber edits a Draft,
 * finalises it, or cancels with a reason (P-04, P-07). A Finalized
 * prescription is read-only except cancel — change means cancel with
 * reason and reissue (P-03); Cancelled is terminal and retained with
 * its reason (FR-022). Every other role, including Admin and
 * Pharmacist, has no prescription access at all (P-09, P-12) and
 * makes no API call. The backend enforces the state machine and the
 * prescriber-only rules; the frontend only hides controls and shows
 * the errors the backend returns.
 *
 * There is no safety warning (P-08), no dispensing action (P-09),
 * and no print action (P-10). The patient is shown as MRN + name
 * only, never national_id, and the linked encounter as id, status,
 * and datetime only — no notes or further clinical content.
 *
 * Judgement calls (for the M7-T06 review):
 * 1. The edit form prefills from the loaded prescription, but the
 *    sync effect runs only when a DIFFERENT prescription loads — a
 *    refetch of the same record must not wipe typed edits
 *    (M5-T05/M6-T04 form-sync precedent). The probe test locks this
 *    in: a failed finalise leaves typed edits untouched.
 * 2. Draft edits send all medication fields plus instructions
 *    (instructions as null when cleared), not a diff: the PATCH is
 *    partial server-side, and sending the full form keeps the
 *    stored record exactly what the prescriber sees. Required
 *    fields are not blocked client-side — an empty field is
 *    submitted so the backend's field error is the one shown
 *    (M6-T04 judgement call #4).
 * 3. After save/finalise/cancel the response already carries the
 *    new state, so no refetch is needed (M6-T04 judgement call #2).
 */

const MEDICATION_FIELDS = [
  { key: 'medication_name', label: 'Medication name' },
  { key: 'strength', label: 'Strength' },
  { key: 'dosage', label: 'Dosage' },
  { key: 'route', label: 'Route' },
  { key: 'frequency', label: 'Frequency' },
  { key: 'duration', label: 'Duration' },
] as const

type MedicationFieldKey = (typeof MEDICATION_FIELDS)[number]['key']

export default function PrescriptionDetailPage() {
  const { id } = useParams()
  const { user } = useAuth()
  const canView = canViewPrescriptions(user?.role)

  const [prescription, setPrescription] = useState<Prescription | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [acting, setActing] = useState(false)

  const [medication, setMedication] = useState<
    Record<MedicationFieldKey, string>
  >({
    medication_name: '',
    strength: '',
    dosage: '',
    route: '',
    frequency: '',
    duration: '',
  })
  const [instructions, setInstructions] = useState('')
  const [fieldErrors, setFieldErrors] = useState<
    Record<string, string[]> | undefined
  >()
  const [saving, setSaving] = useState(false)

  const [cancelReason, setCancelReason] = useState('')
  const [cancelError, setCancelError] = useState<string | null>(null)
  const [cancelling, setCancelling] = useState(false)

  const load = useCallback(async () => {
    if (!id || !canView) return
    setLoading(true)
    setError(null)
    try {
      setPrescription(await getPrescription(id))
    } catch (err) {
      setError(
        err instanceof ApiError
          ? err.detail
          : 'Could not load the prescription.',
      )
    } finally {
      setLoading(false)
    }
  }, [id, canView])

  useEffect(() => {
    void load()
  }, [load])

  // Prefill the edit form from the loaded prescription — but only
  // when a DIFFERENT prescription loads (judgement call #1). The
  // prescription object changes identity on every reload, and
  // re-syncing then would silently wipe typed-but-unsaved edits.
  const syncedPrescriptionId = useRef<string | null>(null)
  useEffect(() => {
    if (!prescription) return
    if (syncedPrescriptionId.current === prescription.id) return
    syncedPrescriptionId.current = prescription.id
    setMedication({
      medication_name: prescription.medication_name,
      strength: prescription.strength,
      dosage: prescription.dosage,
      route: prescription.route,
      frequency: prescription.frequency,
      duration: prescription.duration,
    })
    setInstructions(prescription.instructions ?? '')
  }, [prescription])

  if (!canView) {
    return (
      <div>
        <h1 className="text-2xl font-semibold">Prescription</h1>
        <p className="mt-4 text-sm text-muted-foreground">
          Your role has no prescription access in v1.
        </p>
      </div>
    )
  }

  if (loading) {
    return <p className="text-sm text-muted-foreground">Loading…</p>
  }

  if (error && !prescription) {
    return (
      <div>
        <h1 className="text-2xl font-semibold">Prescription</h1>
        <p role="alert" className="mt-4 text-sm text-destructive">
          {error}
        </p>
      </div>
    )
  }

  if (!prescription) return null

  const isDraft = prescription.status === 'Draft'
  const showCancelForm = prescription.status !== 'Cancelled'

  async function handleSave(event: FormEvent) {
    event.preventDefault()
    if (!prescription) return
    setFieldErrors(undefined)
    setActionError(null)
    setNotice(null)
    setSaving(true)
    try {
      const updated = await updatePrescription(prescription.id, {
        ...medication,
        instructions: instructions.trim() === '' ? null : instructions.trim(),
      })
      setPrescription(updated)
      setNotice('Changes saved.')
    } catch (err) {
      if (err instanceof ApiError && err.fieldErrors) {
        setFieldErrors(err.fieldErrors)
      } else {
        setActionError(
          err instanceof ApiError ? err.detail : 'Could not save changes.',
        )
      }
    } finally {
      setSaving(false)
    }
  }

  async function handleFinalize() {
    if (!prescription) return
    setActionError(null)
    setNotice(null)
    setActing(true)
    try {
      const updated = await finalizePrescription(prescription.id)
      setPrescription(updated)
      setNotice('Prescription finalised.')
    } catch (err) {
      if (err instanceof ApiError && err.fieldErrors) {
        setActionError(
          Object.entries(err.fieldErrors)
            .map(([key, messages]) => `${key}: ${messages.join(' ')}`)
            .join(' '),
        )
      } else {
        setActionError(
          err instanceof ApiError
            ? err.detail
            : 'Could not finalise the prescription.',
        )
      }
    } finally {
      setActing(false)
    }
  }

  async function handleCancel(event: FormEvent) {
    event.preventDefault()
    if (!prescription) return
    setCancelError(null)
    setNotice(null)
    if (cancelReason.trim() === '') {
      setCancelError('A reason is required to cancel a prescription.')
      return
    }
    setCancelling(true)
    try {
      const updated = await cancelPrescription(
        prescription.id,
        cancelReason.trim(),
      )
      setPrescription(updated)
      setCancelReason('')
      setNotice('Prescription cancelled.')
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
            : 'Could not cancel the prescription.',
        )
      }
    } finally {
      setCancelling(false)
    }
  }

  return (
    <div>
      <p className="text-sm text-muted-foreground">
        <Link
          to="/prescriptions"
          className="text-primary underline underline-offset-4"
        >
          ← Prescriptions
        </Link>
      </p>
      <h1 className="mt-2 text-2xl font-semibold">
        {prescription.medication_name}
      </h1>
      <p className="mt-1 text-sm text-muted-foreground">
        {prescription.patient.full_name} · MRN{' '}
        <span className="font-medium">{prescription.patient.mrn}</span> ·
        Status <span>{prescription.status}</span> · Prescribed by{' '}
        {prescription.prescriber.full_name} ·{' '}
        {formatPrescriptionDateTime(prescription.created_at)}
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

      <section aria-label="Prescription details" className="mt-4">
        <dl className="grid max-w-2xl grid-cols-1 gap-x-8 gap-y-2 text-sm sm:grid-cols-2">
          <div>
            <dt className="font-medium">Strength</dt>
            <dd>{prescription.strength}</dd>
          </div>
          <div>
            <dt className="font-medium">Dosage</dt>
            <dd>{prescription.dosage}</dd>
          </div>
          <div>
            <dt className="font-medium">Route</dt>
            <dd>{prescription.route}</dd>
          </div>
          <div>
            <dt className="font-medium">Frequency</dt>
            <dd>{prescription.frequency}</dd>
          </div>
          <div>
            <dt className="font-medium">Duration</dt>
            <dd>{prescription.duration}</dd>
          </div>
          <div>
            <dt className="font-medium">Instructions</dt>
            <dd>{prescription.instructions ?? '—'}</dd>
          </div>
          <div>
            <dt className="font-medium">Prescriber</dt>
            <dd>{prescription.prescriber.full_name}</dd>
          </div>
          <div>
            <dt className="font-medium">Linked encounter</dt>
            <dd>
              {prescription.encounter.status} ·{' '}
              {formatPrescriptionDateTime(
                prescription.encounter.encounter_datetime,
              )}
            </dd>
          </div>
          <div>
            <dt className="font-medium">Created</dt>
            <dd>
              {prescription.created_by ?? '—'} ·{' '}
              {formatPrescriptionDateTime(prescription.created_at)}
            </dd>
          </div>
          {prescription.finalised_by && (
            <div>
              <dt className="font-medium">Finalised</dt>
              <dd>
                Finalised by {prescription.finalised_by}
                {prescription.finalised_at
                  ? ` · ${formatPrescriptionDateTime(prescription.finalised_at)}`
                  : ''}
              </dd>
            </div>
          )}
          {prescription.status === 'Cancelled' && (
            <div>
              <dt className="font-medium">Cancelled</dt>
              <dd>
                Cancelled by {prescription.cancelled_by ?? '—'}
                {prescription.cancelled_at
                  ? ` · ${formatPrescriptionDateTime(prescription.cancelled_at)}`
                  : ''}
                {prescription.cancellation_reason
                  ? ` · ${prescription.cancellation_reason}`
                  : ''}
              </dd>
            </div>
          )}
        </dl>
      </section>

      {isDraft && (
        <form
          aria-label="Edit prescription"
          onSubmit={handleSave}
          className="mt-6 flex max-w-md flex-col gap-4 rounded-md border p-4"
        >
          <h2 className="text-lg font-semibold">Edit draft</h2>
          {MEDICATION_FIELDS.map((field) => (
            <label
              key={field.key}
              className="flex flex-col gap-1 text-sm font-medium"
            >
              {field.label}
              <input
                type="text"
                value={medication[field.key]}
                onChange={(event) =>
                  setMedication((current) => ({
                    ...current,
                    [field.key]: event.target.value,
                  }))
                }
                className={inputClassName}
              />
              <FieldError message={firstError(fieldErrors, field.key)} />
            </label>
          ))}
          <label className="flex flex-col gap-1 text-sm font-medium">
            Instructions (optional)
            <input
              type="text"
              value={instructions}
              onChange={(event) => setInstructions(event.target.value)}
              className={inputClassName}
            />
            <FieldError message={firstError(fieldErrors, 'instructions')} />
          </label>
          <div className="flex gap-2">
            <Button type="submit" disabled={saving}>
              Save changes
            </Button>
          </div>
        </form>
      )}

      {isDraft && (
        <section aria-label="Finalise" className="mt-6 max-w-md">
          <p className="text-sm text-muted-foreground">
            Finalising locks this prescription. After that, a change means
            cancelling it with a reason and creating a new one.
          </p>
          <Button
            type="button"
            className="mt-2"
            disabled={acting}
            onClick={() => void handleFinalize()}
          >
            Finalize prescription
          </Button>
        </section>
      )}

      {showCancelForm && (
        <form
          aria-label="Cancel prescription"
          onSubmit={handleCancel}
          className="mt-6 flex max-w-md flex-col gap-4 rounded-md border p-4"
        >
          <h2 className="text-lg font-semibold">Cancel prescription</h2>
          <p className="-mt-2 text-sm text-muted-foreground">
            Cancellation needs a reason. The cancelled record is kept, never
            deleted.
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
              Cancel prescription
            </Button>
          </div>
        </form>
      )}
    </div>
  )
}
