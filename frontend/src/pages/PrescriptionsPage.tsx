import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { ApiError } from '@/lib/api'
import { useAuth } from '@/context/AuthContext'
import { Button } from '@/components/ui/button'
import {
  PRESCRIPTION_STATUSES,
  canViewPrescriptions,
  createPrescription,
  formatPrescriptionDateTime,
  listPrescriptions,
  type Prescription,
  type PrescriptionListItem,
  type PrescriptionStatus,
} from '@/lib/prescriptions'
import { listEncounters, type EncounterListItem } from '@/lib/encounters'
import {
  FieldError,
  firstError,
  inputClassName,
} from '@/pages/setup/common'

/** Own prescriptions + create form (Spec 006, M7).
 *
 * A Doctor sees only their own prescriptions (P-12 — the backend
 * scopes the list), newest first (the backend's default ordering).
 * Each row shows the patient as MRN + name only — never national_id.
 * Status is shown as text, not by colour alone (Constitution VI).
 * The create form picks from the Doctor's own finalised encounters
 * only (P-13); a standalone prescription or one on a draft encounter
 * is refused by the backend, and its error text is shown.
 *
 * The backend is authoritative on validation (FR-021) and permissions
 * (permissions table); the frontend only hides controls and shows the
 * field errors the backend returns. Medication fields are free text
 * (P-06): no catalog, autocomplete, suggested/default dose or
 * duration (FR-013d), no safety warning (P-08), no print action
 * (P-10).
 *
 * Judgement calls (for the M7-T06 review):
 * 1. The list defaults to all statuses, newest first (the backend
 *    default). A status filter is one click away; hiding Cancelled
 *    by default would hide records the Doctor must be able to find
 *    (FR-022: cancelled records are retained, never deleted).
 * 2. The create form lives on this page, not on the encounter detail
 *    page: the Doctor picks from their finalised encounters here,
 *    the same search-and-pick shape as the laboratory create form
 *    (M6-T04). The encounter history section links here with
 *    `?encounter=<id>` to preselect that encounter.
 * 3. The encounter picker loads the Doctor's finalised encounters
 *    (one page, 20) and filters them client-side by typed patient
 *    name or MRN. The encounters list API has no text search, and a
 *    Doctor's finalised-encounter list is small in v1 demo scope
 *    (M6-T04 judgement call #3).
 * 4. Required medication fields are not blocked client-side: an
 *    empty field is submitted so the backend's field error is the
 *    one shown, the same way the laboratory form surfaces the
 *    backend's test-name error (M6-T04 judgement call #4).
 *    Instructions are omitted from the request when left blank
 *    (optional, P-01).
 * 5. `?encounter=<id>` preselection loads the finalised-encounter
 *    page once on mount and selects the matching encounter if it is
 *    there. If it is not on that page (older than the newest 20),
 *    nothing is preselected and the Doctor picks manually — the
 *    backend still enforces P-13 either way.
 */

type StatusFilter = PrescriptionStatus | ''

const MEDICATION_FIELDS = [
  { key: 'medication_name', label: 'Medication name' },
  { key: 'strength', label: 'Strength' },
  { key: 'dosage', label: 'Dosage' },
  { key: 'route', label: 'Route' },
  { key: 'frequency', label: 'Frequency' },
  { key: 'duration', label: 'Duration' },
] as const

type MedicationFieldKey = (typeof MEDICATION_FIELDS)[number]['key']

export default function PrescriptionsPage() {
  const { user } = useAuth()
  const canView = canViewPrescriptions(user?.role)
  const [searchParams] = useSearchParams()
  const preselectEncounterId = searchParams.get('encounter')

  const [prescriptions, setPrescriptions] = useState<PrescriptionListItem[]>([])
  const [total, setTotal] = useState(0)
  const [hasNext, setHasNext] = useState(false)
  const [hasPrev, setHasPrev] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const [statusFilter, setStatusFilter] = useState<StatusFilter>('')
  const [page, setPage] = useState(1)

  const [encounterPickerOpen, setEncounterPickerOpen] = useState(false)
  const [encounterSearch, setEncounterSearch] = useState('')
  const [encounters, setEncounters] = useState<EncounterListItem[]>([])
  const [encountersLoading, setEncountersLoading] = useState(false)
  const [encounterSearchError, setEncounterSearchError] = useState<
    string | null
  >(null)
  const [selectedEncounter, setSelectedEncounter] =
    useState<EncounterListItem | null>(null)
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
  const [formError, setFormError] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const [created, setCreated] = useState<Prescription | null>(null)

  const loadedOnce = useRef(false)
  const lastParams = useRef<{ status?: PrescriptionStatus; page?: number }>({})

  const load = useCallback(
    async (params: { status?: PrescriptionStatus; page?: number }) => {
      if (!canView) return
      lastParams.current = params
      if (!loadedOnce.current) setLoading(true)
      setError(null)
      try {
        const data = await listPrescriptions(params)
        // Ignore a stale response: a newer load (e.g. a filter change
        // fired while this one was in flight) has superseded this call
        // (M4-T05).
        if (lastParams.current !== params) return
        setPrescriptions(data.results)
        setTotal(data.count)
        setHasNext(data.next !== null)
        setHasPrev(data.previous !== null)
      } catch (err) {
        setError(
          err instanceof ApiError
            ? err.detail
            : 'Could not load prescriptions.',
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

  const loadEncounters = useCallback(async () => {
    setEncountersLoading(true)
    setEncounterSearchError(null)
    try {
      const data = await listEncounters({ status: 'Finalized' })
      setEncounters(data.results)
      if (data.results.length === 0) {
        setEncounterSearchError('No finalised encounters yet.')
      }
      return data.results
    } catch (err) {
      setEncounterSearchError(
        err instanceof ApiError
          ? err.detail
          : 'Could not load finalised encounters.',
      )
      return []
    } finally {
      setEncountersLoading(false)
    }
  }, [])

  // Preselect the encounter named by ?encounter= (the encounter
  // history entry point, judgement call #5). Runs once on mount for
  // a Doctor only — a non-Doctor makes no API call at all.
  const preselectDone = useRef(false)
  useEffect(() => {
    if (!canView || !preselectEncounterId || preselectDone.current) return
    preselectDone.current = true
    void (async () => {
      const results = await loadEncounters()
      const match = results.find(
        (encounter) => encounter.id === preselectEncounterId,
      )
      if (match) setSelectedEncounter(match)
    })()
  }, [canView, preselectEncounterId, loadEncounters])

  function currentParams(pageNumber: number) {
    const params: { status?: PrescriptionStatus; page?: number } = {
      page: pageNumber,
    }
    if (statusFilter !== '') params.status = statusFilter
    return params
  }

  function handleStatusFilter(value: string) {
    setStatusFilter(value as StatusFilter)
    setPage(1)
    const params: { status?: PrescriptionStatus; page?: number } = { page: 1 }
    if (value !== '') params.status = value as PrescriptionStatus
    void load(params)
  }

  function handlePage(nextPage: number) {
    setPage(nextPage)
    void load(currentParams(nextPage))
  }

  async function handleOpenEncounterPicker() {
    setEncounterPickerOpen(true)
    if (encounters.length > 0) return
    await loadEncounters()
  }

  const filteredEncounters = encounters.filter((encounter) => {
    const term = encounterSearch.trim().toLowerCase()
    if (term === '') return true
    return (
      encounter.patient.full_name.toLowerCase().includes(term) ||
      encounter.patient.mrn.toLowerCase().includes(term)
    )
  })

  async function handleCreate(event: FormEvent) {
    event.preventDefault()
    setFieldErrors(undefined)
    setFormError(null)
    if (!selectedEncounter) {
      setFormError('Choose a finalised encounter first.')
      return
    }
    setCreating(true)
    try {
      const createdPrescription = await createPrescription({
        encounter: selectedEncounter.id,
        ...medication,
        ...(instructions.trim() === ''
          ? {}
          : { instructions: instructions.trim() }),
      })
      setCreated(createdPrescription)
      setFormError(null)
      setMedication({
        medication_name: '',
        strength: '',
        dosage: '',
        route: '',
        frequency: '',
        duration: '',
      })
      setInstructions('')
      void load(lastParams.current)
    } catch (err) {
      if (err instanceof ApiError && err.fieldErrors) {
        setFieldErrors(err.fieldErrors)
      } else {
        setFormError(
          err instanceof ApiError
            ? err.detail
            : 'Could not create the prescription.',
        )
      }
    } finally {
      setCreating(false)
    }
  }

  if (!canView) {
    return (
      <div>
        <h1 className="text-2xl font-semibold">Prescriptions</h1>
        <p className="mt-4 text-sm text-muted-foreground">
          Your role has no prescription access in v1.
        </p>
      </div>
    )
  }

  return (
    <div>
      <h1 className="text-2xl font-semibold">Prescriptions</h1>
      <p className="mt-1 text-sm text-muted-foreground">
        Your prescriptions — only the ones you prescribed, newest first.
        Times are shown in Asia/Karachi.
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
            {PRESCRIPTION_STATUSES.map((status) => (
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
          aria-label="Prescription created"
          className="mt-4 rounded-md border p-4"
        >
          <h2 className="text-lg font-semibold">Prescription created.</h2>
          <p className="mt-1 text-sm">
            {created.medication_name} {created.strength} —{' '}
            {created.patient.full_name} ({created.patient.mrn}) — Draft.
          </p>
          <div className="mt-3 flex gap-2">
            <Button asChild>
              <Link to={`/prescriptions/${created.id}`}>Open prescription</Link>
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
        aria-label="Create a prescription"
        onSubmit={handleCreate}
        className="mt-4 flex max-w-md flex-col gap-4 rounded-md border p-4"
      >
        <h2 className="text-lg font-semibold">Create a prescription</h2>
        <p className="-mt-2 text-sm text-muted-foreground">
          From one of your finalised encounters. One prescription is one
          medication — create another for a second medication.
        </p>
        <div className="flex flex-col gap-1 text-sm font-medium">
          <span>Finalised encounter</span>
          <div className="flex gap-2">
            <Button
              type="button"
              variant="outline"
              onClick={() => void handleOpenEncounterPicker()}
            >
              Choose a finalised encounter
            </Button>
          </div>
          {encounterPickerOpen && (
            <div className="mt-2 flex flex-col gap-2">
              <input
                type="search"
                value={encounterSearch}
                onChange={(event) => setEncounterSearch(event.target.value)}
                className={inputClassName}
                placeholder="Filter by patient name or MRN"
                aria-label="Filter finalised encounters"
              />
              {encountersLoading && (
                <p className="text-sm text-muted-foreground">Loading…</p>
              )}
              {encounterSearchError && (
                <p role="alert" className="text-sm text-destructive">
                  {encounterSearchError}
                </p>
              )}
              {filteredEncounters.length > 0 && (
                <ul className="flex flex-col gap-1">
                  {filteredEncounters.map((encounter) => (
                    <li key={encounter.id}>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => {
                          setSelectedEncounter(encounter)
                          setEncounterPickerOpen(false)
                        }}
                      >
                        {encounter.patient.full_name} (
                        {encounter.patient.mrn}) —{' '}
                        {formatPrescriptionDateTime(
                          encounter.encounter_datetime,
                        )}
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
              {encounters.length > 0 && filteredEncounters.length === 0 && (
                <p className="text-sm text-muted-foreground">
                  No finalised encounter matches that search.
                </p>
              )}
            </div>
          )}
          {selectedEncounter && (
            <p className="text-sm text-muted-foreground">
              Selected: {selectedEncounter.patient.full_name} (
              {selectedEncounter.patient.mrn}) —{' '}
              {formatPrescriptionDateTime(
                selectedEncounter.encounter_datetime,
              )}
            </p>
          )}
          <FieldError message={firstError(fieldErrors, 'encounter')} />
        </div>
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
        {formError && (
          <p role="alert" className="text-sm text-destructive">
            {formError}
          </p>
        )}
        <div className="flex gap-2">
          <Button type="submit" disabled={creating}>
            Create prescription
          </Button>
        </div>
      </form>

      {loading ? (
        <p className="mt-4 text-sm text-muted-foreground">Loading…</p>
      ) : prescriptions.length === 0 ? (
        <p className="mt-4 text-sm text-muted-foreground">
          No prescriptions yet.
        </p>
      ) : (
        <>
          <p className="mt-4 text-sm text-muted-foreground">
            {total} prescription{total === 1 ? '' : 's'} found.
          </p>
          <table className="mt-2 w-full text-left text-sm">
            <thead>
              <tr className="border-b">
                <th className="py-2 pr-4 font-medium">Medication</th>
                <th className="py-2 pr-4 font-medium">Patient</th>
                <th className="py-2 pr-4 font-medium">MRN</th>
                <th className="py-2 pr-4 font-medium">Status</th>
                <th className="py-2 pr-4 font-medium">Prescribed</th>
              </tr>
            </thead>
            <tbody>
              {prescriptions.map((prescription) => (
                <tr key={prescription.id} className="border-b">
                  <td className="py-2 pr-4 font-medium">
                    <Link
                      to={`/prescriptions/${prescription.id}`}
                      className="text-primary underline underline-offset-4"
                    >
                      {prescription.medication_name}
                    </Link>{' '}
                    {prescription.strength}
                  </td>
                  <td className="py-2 pr-4">
                    {prescription.patient.full_name}
                  </td>
                  <td className="py-2 pr-4">{prescription.patient.mrn}</td>
                  <td className="py-2 pr-4">{prescription.status}</td>
                  <td className="py-2 pr-4">
                    {formatPrescriptionDateTime(prescription.created_at)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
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
