import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { Link, useParams } from 'react-router-dom'
import { ApiError } from '@/lib/api'
import { useAuth } from '@/context/AuthContext'
import { Button } from '@/components/ui/button'
import {
  CORRECTION_FIELDS,
  canViewEncounters,
  canWriteEncounters,
  correctionFieldLabel,
  createCorrection,
  deleteDiagnosis,
  finalizeEncounter,
  formatEncounterDateTime,
  getEncounter,
  updateEncounter,
  type CorrectionField,
  type Encounter,
  type EncounterUpdateInput,
} from '@/lib/encounters'
import {
  formatPrescriptionDateTime,
  listPrescriptions,
  type PrescriptionListItem,
} from '@/lib/prescriptions'
import {
  FieldError,
  firstError,
  inputClassName,
} from '@/pages/setup/common'

/** Encounter detail (Spec 005, M5): the authoring Doctor edits a
 * draft (reason, single "Clinical notes" text area, diagnoses),
 * finalises it, and corrects a finalised encounter only through a
 * traceable correction. A Receptionist sees schedule context only —
 * no clinical content, no forms. Admin has no encounter access at
 * all (E-12). The backend enforces authorship (E-07/E-13), the
 * finalisation requirements (E-04), and the role rules; the frontend
 * only hides controls and shows the errors the backend returns.
 *
 * Judgement calls (for the M5-T06 review):
 * 1. Draft edits send only the fields that changed (reason, notes) —
 *    the same diff pattern as the patient correction and appointment
 *    reschedule forms. Diagnoses are appended by their own PATCH
 *    (one entry per click) because the backend appends, never
 *    replaces.
 * 2. The correction form defaults to notes: the most common
 *    correction target in practice. The diagnosis picker appears only
 *    when the target is a diagnosis entry.
 * 3. Finalising shows the linked appointment's status next to the
 *    encounter so the Doctor can see it did NOT change (E-15) — the
 *    appointment stays Arrived until the appointment workflow
 *    completes it.
 *
 * M7-T04 judgement call (for the M7-T06 review): the prescription
 * history section loads only for the authoring Doctor on a Finalized
 * encounter (P-12, P-13) — Receptionist schedule-context viewers and
 * every non-Doctor role see no prescription content and the page
 * makes no prescription API call for them. A history load failure is
 * shown inside the section and never blocks the encounter record.
 */

function PrescriptionHistory({ encounterId }: { encounterId: string }) {
  const [prescriptions, setPrescriptions] = useState<
    PrescriptionListItem[] | null
  >(null)
  const [historyError, setHistoryError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const data = await listPrescriptions({ encounter: encounterId })
        if (!cancelled) setPrescriptions(data.results)
      } catch (err) {
        if (!cancelled) {
          setHistoryError(
            err instanceof ApiError
              ? err.detail
              : 'Could not load prescriptions for this encounter.',
          )
        }
      }
    })()
    return () => {
      cancelled = true
    }
  }, [encounterId])

  return (
    <section aria-label="Prescriptions" className="mt-6 max-w-2xl">
      <h2 className="text-lg font-semibold">Prescriptions</h2>
      {historyError ? (
        <p role="alert" className="mt-2 text-sm text-destructive">
          {historyError}
        </p>
      ) : prescriptions === null ? (
        <p className="mt-2 text-sm text-muted-foreground">Loading…</p>
      ) : prescriptions.length === 0 ? (
        <p className="mt-2 text-sm text-muted-foreground">
          No prescriptions for this encounter yet.
        </p>
      ) : (
        <ul className="mt-2 flex flex-col gap-2">
          {prescriptions.map((prescription) => (
            <li
              key={prescription.id}
              className="rounded-md border p-3 text-sm"
            >
              <Link
                to={`/prescriptions/${prescription.id}`}
                className="font-medium text-primary underline underline-offset-4"
              >
                {prescription.medication_name}
              </Link>{' '}
              {prescription.strength} · {prescription.dosage} ·{' '}
              {prescription.frequency} · {prescription.duration}
              <span className="block text-xs text-muted-foreground">
                {prescription.status} ·{' '}
                {formatPrescriptionDateTime(prescription.created_at)}
              </span>
            </li>
          ))}
        </ul>
      )}
      <Button asChild className="mt-3">
        <Link to={`/prescriptions?encounter=${encounterId}`}>
          New prescription
        </Link>
      </Button>
    </section>
  )
}

export default function EncounterDetailPage() {
  const { id } = useParams()
  const { user } = useAuth()
  const canView = canViewEncounters(user?.role)
  const canWrite = canWriteEncounters(user?.role)
  const isReceptionist = user?.role?.toLowerCase() === 'receptionist'

  const [encounter, setEncounter] = useState<Encounter | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [acting, setActing] = useState(false)

  const [reason, setReason] = useState('')
  const [notes, setNotes] = useState('')
  const [fieldErrors, setFieldErrors] = useState<
    Record<string, string[]> | undefined
  >()
  const [saving, setSaving] = useState(false)

  const [newDiagnosis, setNewDiagnosis] = useState('')
  const [diagnosisError, setDiagnosisError] = useState<string | null>(null)
  const [addingDiagnosis, setAddingDiagnosis] = useState(false)

  const [correctionTarget, setCorrectionTarget] =
    useState<CorrectionField>('notes')
  const [correctionDiagnosisId, setCorrectionDiagnosisId] = useState('')
  const [correctionValue, setCorrectionValue] = useState('')
  const [correctionReason, setCorrectionReason] = useState('')
  const [correctionError, setCorrectionError] = useState<string | null>(null)
  const [correcting, setCorrecting] = useState(false)

  const load = useCallback(async () => {
    if (!id || !canView) return
    setLoading(true)
    setError(null)
    try {
      setEncounter(await getEncounter(id))
    } catch (err) {
      setError(
        err instanceof ApiError
          ? err.detail
          : 'Could not load the encounter.',
      )
    } finally {
      setLoading(false)
    }
  }, [id, canView])

  useEffect(() => {
    void load()
  }, [load])

  // Sync the edit form from the loaded encounter — but only when a
  // DIFFERENT encounter loads (M5-T05). The encounter object changes
  // identity on every reload (StrictMode double-mount in dev, or the
  // refetch after removing a diagnosis), and re-syncing then would
  // silently wipe typed-but-unsaved edits back to the stored values.
  // After a save the response already carries the saved values, and
  // on a finalised encounter the form is read-only, so skipping the
  // re-sync loses nothing.
  const syncedEncounterId = useRef<string | null>(null)
  useEffect(() => {
    if (!encounter) return
    if (syncedEncounterId.current === encounter.id) return
    syncedEncounterId.current = encounter.id
    setReason(encounter.reason_for_visit ?? '')
    setNotes(encounter.notes ?? '')
    // A Receptionist sees the schedule representation, which carries
    // no diagnoses — guard so the effect never throws on it.
    setCorrectionDiagnosisId((encounter.diagnoses ?? [])[0]?.id ?? '')
  }, [encounter])

  if (!canView) {
    return (
      <div>
        <h1 className="text-2xl font-semibold">Encounter</h1>
        <p className="mt-4 text-sm text-muted-foreground">
          Your role has no encounter access in v1.
        </p>
      </div>
    )
  }

  if (loading) {
    return <p className="text-sm text-muted-foreground">Loading…</p>
  }

  if (error && !encounter) {
    return (
      <div>
        <h1 className="text-2xl font-semibold">Encounter</h1>
        <p role="alert" className="mt-4 text-sm text-destructive">
          {error}
        </p>
      </div>
    )
  }

  if (!encounter) return null

  const isDraft = encounter.status === 'Draft'
  const isAuthor = encounter.clinician.username === user?.username
  const canEdit = canWrite && isDraft && isAuthor
  const canFinalise = canWrite && isDraft && isAuthor
  const canCorrect = canWrite && !isDraft && isAuthor

  async function handleSave(event: FormEvent) {
    event.preventDefault()
    if (!encounter) return
    setFieldErrors(undefined)
    setActionError(null)
    const changes: EncounterUpdateInput = {}
    if (reason.trim() !== encounter.reason_for_visit) {
      changes.reason_for_visit = reason.trim()
    }
    if (notes !== (encounter.notes ?? '')) {
      changes.notes = notes
    }
    if (Object.keys(changes).length === 0) {
      setNotice('No changes to save.')
      return
    }
    setSaving(true)
    try {
      const updated = await updateEncounter(encounter.id, changes)
      setEncounter(updated)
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

  async function handleAddDiagnosis() {
    if (!encounter) return
    setDiagnosisError(null)
    if (newDiagnosis.trim() === '') {
      setDiagnosisError('Enter a diagnosis first.')
      return
    }
    setAddingDiagnosis(true)
    try {
      const updated = await updateEncounter(encounter.id, {
        diagnoses: [newDiagnosis.trim()],
      })
      setEncounter(updated)
      setNewDiagnosis('')
    } catch (err) {
      if (err instanceof ApiError && err.fieldErrors) {
        setDiagnosisError(
          err.fieldErrors.diagnoses?.[0] ?? err.detail,
        )
      } else {
        setDiagnosisError(
          err instanceof ApiError
            ? err.detail
            : 'Could not add the diagnosis.',
        )
      }
    } finally {
      setAddingDiagnosis(false)
    }
  }

  async function handleRemoveDiagnosis(entryId: string) {
    if (!encounter) return
    setDiagnosisError(null)
    try {
      await deleteDiagnosis(encounter.id, entryId)
      setEncounter(await getEncounter(encounter.id))
    } catch (err) {
      setDiagnosisError(
        err instanceof ApiError
          ? err.detail
          : 'Could not remove the diagnosis.',
      )
    }
  }

  async function handleFinalize() {
    if (!encounter) return
    setActionError(null)
    setNotice(null)
    setActing(true)
    try {
      const updated = await finalizeEncounter(encounter.id)
      setEncounter(updated)
      setNotice('Encounter finalised.')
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
            : 'Could not finalise the encounter.',
        )
      }
    } finally {
      setActing(false)
    }
  }

  async function handleCorrect(event: FormEvent) {
    event.preventDefault()
    if (!encounter) return
    setCorrectionError(null)
    if (correctionReason.trim() === '') {
      setCorrectionError('A reason is required for a correction.')
      return
    }
    if (correctionValue.trim() === '') {
      setCorrectionError('Enter the corrected value.')
      return
    }
    if (
      correctionTarget === 'diagnosis' &&
      correctionDiagnosisId === ''
    ) {
      setCorrectionError('Choose the diagnosis entry to correct.')
      return
    }
    setCorrecting(true)
    try {
      await createCorrection(encounter.id, {
        target: correctionTarget,
        ...(correctionTarget === 'diagnosis'
          ? { diagnosis_id: correctionDiagnosisId }
          : {}),
        new_value: correctionValue.trim(),
        reason: correctionReason.trim(),
      })
      setCorrectionValue('')
      setCorrectionReason('')
      setEncounter(await getEncounter(encounter.id))
      setNotice('Correction recorded.')
    } catch (err) {
      if (err instanceof ApiError && err.fieldErrors) {
        setCorrectionError(
          Object.entries(err.fieldErrors)
            .map(([key, messages]) => `${key}: ${messages.join(' ')}`)
            .join(' '),
        )
      } else {
        setCorrectionError(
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
    <div>
      <p className="text-sm text-muted-foreground">
        <Link
          to="/encounters"
          className="text-primary underline underline-offset-4"
        >
          ← Encounters
        </Link>
      </p>
      <h1 className="mt-2 text-2xl font-semibold">
        {encounter.patient.full_name}
      </h1>
      <p className="mt-1 text-sm text-muted-foreground">
        MRN <span className="font-medium">{encounter.patient.mrn}</span> ·{' '}
        {formatEncounterDateTime(encounter.encounter_datetime)} · Status{' '}
        <span>{encounter.status}</span>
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

      <section aria-label="Encounter details" className="mt-4">
        <dl className="grid max-w-2xl grid-cols-1 gap-x-8 gap-y-2 text-sm sm:grid-cols-2">
          <div>
            <dt className="font-medium">Patient</dt>
            <dd>
              <Link
                to={`/patients/${encounter.patient.id}`}
                className="text-primary underline underline-offset-4"
              >
                {encounter.patient.full_name} ({encounter.patient.mrn})
              </Link>
            </dd>
          </div>
          <div>
            <dt className="font-medium">Clinician</dt>
            <dd>{encounter.clinician.full_name}</dd>
          </div>
          <div>
            <dt className="font-medium">Appointment</dt>
            <dd>
              {encounter.appointment ? (
                <>
                  Arrived appointment — status{' '}
                  <span>{encounter.appointment.status}</span>
                </>
              ) : (
                'Walk-in (no appointment)'
              )}
            </dd>
          </div>
          <div>
            <dt className="font-medium">Created by</dt>
            <dd>
              {encounter.created_by ?? '—'} ·{' '}
              {new Date(encounter.created_at).toLocaleString()}
            </dd>
          </div>
          {encounter.finalised_by && (
            <div>
              <dt className="font-medium">Finalised by</dt>
              <dd>
                Finalised by {encounter.finalised_by}
                {encounter.finalised_at
                  ? ` · ${new Date(encounter.finalised_at).toLocaleString()}`
                  : ''}
              </dd>
            </div>
          )}
        </dl>
      </section>

      {isReceptionist && (
        <p className="mt-4 text-sm text-muted-foreground">
          Schedule context only — clinical content is not shown to your role.
        </p>
      )}

      {!isReceptionist && (
        <>
          {canEdit ? (
            <form
              aria-label="Edit encounter"
              onSubmit={handleSave}
              className="mt-6 flex max-w-2xl flex-col gap-4 rounded-md border p-4"
            >
              <h2 className="text-lg font-semibold">Visit record</h2>
              <label className="flex flex-col gap-1 text-sm font-medium">
                Reason for visit
                <input
                  type="text"
                  value={reason}
                  onChange={(event) => setReason(event.target.value)}
                  className={inputClassName}
                />
                <FieldError
                  message={firstError(fieldErrors, 'reason_for_visit')}
                />
              </label>
              <label className="flex flex-col gap-1 text-sm font-medium">
                Clinical notes
                <textarea
                  value={notes}
                  onChange={(event) => setNotes(event.target.value)}
                  className="min-h-24 rounded-md border border-input bg-background px-3 py-2 text-sm outline-none focus-visible:ring-1 focus-visible:ring-ring"
                  placeholder="Clinical notes"
                />
                <FieldError message={firstError(fieldErrors, 'notes')} />
              </label>
              <div className="flex gap-2">
                <Button type="submit" disabled={saving}>
                  Save changes
                </Button>
              </div>
            </form>
          ) : (
            <section aria-label="Visit record" className="mt-6 max-w-2xl">
              <h2 className="text-lg font-semibold">Visit record</h2>
              <dl className="mt-2 grid grid-cols-1 gap-y-2 text-sm">
                <div>
                  <dt className="font-medium">Reason for visit</dt>
                  <dd>{encounter.reason_for_visit}</dd>
                </div>
                <div>
                  <dt className="font-medium">Clinical notes</dt>
                  <dd>{encounter.notes ?? '—'}</dd>
                </div>
              </dl>
            </section>
          )}

          <section aria-label="Diagnoses" className="mt-6 max-w-2xl">
            <h2 className="text-lg font-semibold">Diagnoses</h2>
            {encounter.diagnoses.length === 0 ? (
              <p className="mt-2 text-sm text-muted-foreground">
                No diagnoses recorded yet.
              </p>
            ) : (
              <ul className="mt-2 flex flex-col gap-2">
                {encounter.diagnoses.map((entry) => (
                  <li
                    key={entry.id}
                    className="flex items-start justify-between gap-2 rounded-md border p-3 text-sm"
                  >
                    <span>
                      {entry.diagnosis_text}
                      <span className="block text-xs text-muted-foreground">
                        by {entry.author ?? '—'} ·{' '}
                        {new Date(entry.created_at).toLocaleString()}
                      </span>
                    </span>
                    {canEdit && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => void handleRemoveDiagnosis(entry.id)}
                      >
                        Remove diagnosis {entry.diagnosis_text}
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            )}
            {canEdit && (
              <div className="mt-3 flex flex-col gap-1">
                <label
                  htmlFor="new-diagnosis"
                  className="text-sm font-medium"
                >
                  Add a diagnosis
                </label>
                <div className="flex gap-2">
                  <input
                    id="new-diagnosis"
                    type="text"
                    value={newDiagnosis}
                    onChange={(event) => setNewDiagnosis(event.target.value)}
                    className={inputClassName}
                    placeholder="Free-text diagnosis"
                  />
                  <Button
                    type="button"
                    disabled={addingDiagnosis}
                    onClick={() => void handleAddDiagnosis()}
                  >
                    Add diagnosis
                  </Button>
                </div>
                {diagnosisError && (
                  <p role="alert" className="text-sm text-destructive">
                    {diagnosisError}
                  </p>
                )}
              </div>
            )}
          </section>

          {canFinalise && (
            <section aria-label="Finalise" className="mt-6 max-w-md">
              <p className="text-sm text-muted-foreground">
                Finalising needs a reason for visit, clinical notes, and at
                least one diagnosis. The linked appointment stays{' '}
                {encounter.appointment?.status ?? 'unchanged'}.
              </p>
              <Button
                type="button"
                className="mt-2"
                disabled={acting}
                onClick={() => void handleFinalize()}
              >
                Finalize encounter
              </Button>
            </section>
          )}

          {canCorrect && (
            <form
              aria-label="Record a correction"
              onSubmit={handleCorrect}
              className="mt-6 flex max-w-md flex-col gap-4 rounded-md border p-4"
            >
              <h2 className="text-lg font-semibold">Record a correction</h2>
              <p className="-mt-2 text-sm text-muted-foreground">
                A finalised encounter changes only through a recorded
                correction — the original value stays visible in the history
                below.
              </p>
              <label className="flex flex-col gap-1 text-sm font-medium">
                What to correct
                <select
                  value={correctionTarget}
                  onChange={(event) =>
                    setCorrectionTarget(event.target.value as CorrectionField)
                  }
                  className={inputClassName}
                >
                  {CORRECTION_FIELDS.map((field) => (
                    <option key={field} value={field}>
                      {correctionFieldLabel(field)}
                    </option>
                  ))}
                </select>
              </label>
              {correctionTarget === 'diagnosis' && (
                <label className="flex flex-col gap-1 text-sm font-medium">
                  Diagnosis entry
                  <select
                    value={correctionDiagnosisId}
                    onChange={(event) =>
                      setCorrectionDiagnosisId(event.target.value)
                    }
                    className={inputClassName}
                  >
                    {encounter.diagnoses.map((entry) => (
                      <option key={entry.id} value={entry.id}>
                        {entry.diagnosis_text}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <label className="flex flex-col gap-1 text-sm font-medium">
                Corrected value
                <textarea
                  value={correctionValue}
                  onChange={(event) => setCorrectionValue(event.target.value)}
                  className="min-h-16 rounded-md border border-input bg-background px-3 py-2 text-sm outline-none focus-visible:ring-1 focus-visible:ring-ring"
                />
              </label>
              <label className="flex flex-col gap-1 text-sm font-medium">
                Reason for the correction
                <input
                  type="text"
                  value={correctionReason}
                  onChange={(event) => setCorrectionReason(event.target.value)}
                  className={inputClassName}
                />
              </label>
              {correctionError && (
                <p role="alert" className="text-sm text-destructive">
                  {correctionError}
                </p>
              )}
              <div className="flex gap-2">
                <Button type="submit" disabled={correcting}>
                  Record correction
                </Button>
              </div>
            </form>
          )}

          {(encounter.corrections ?? []).length > 0 && (
            <section aria-label="Correction history" className="mt-6 max-w-2xl">
              <h2 className="text-lg font-semibold">Correction history</h2>
              <ul className="mt-2 flex flex-col gap-2">
                {(encounter.corrections ?? []).map((correction) => (
                  <li
                    key={correction.id}
                    className="rounded-md border p-3 text-sm"
                  >
                    <p className="font-medium">
                      {correctionFieldLabel(correction.field)}
                    </p>
                    <p>
                      <span className="text-muted-foreground">Was: </span>
                      {correction.old_value}
                    </p>
                    <p>
                      <span className="text-muted-foreground">Now: </span>
                      {correction.new_value}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      by {correction.author ?? '—'} ·{' '}
                      {new Date(correction.created_at).toLocaleString()} ·{' '}
                      {correction.reason}
                    </p>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {canWrite && isAuthor && encounter.status === 'Finalized' && (
            <PrescriptionHistory encounterId={encounter.id} />
          )}
        </>
      )}
    </div>
  )
}
