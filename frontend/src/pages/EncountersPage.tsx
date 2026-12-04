import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { Link } from 'react-router-dom'
import { ApiError } from '@/lib/api'
import { useAuth } from '@/context/AuthContext'
import { Button } from '@/components/ui/button'
import { listPatients, type PatientSummary } from '@/lib/patients'
import {
  ENCOUNTER_STATUSES,
  canStartEncounters,
  canViewEncounters,
  formatEncounterDateTime,
  listEncounters,
  startEncounter,
  type Encounter,
  type EncounterListItem,
  type EncounterStatus,
} from '@/lib/encounters'
import {
  FieldError,
  firstError,
  inputClassName,
} from '@/pages/setup/common'

/** Doctor work queue + walk-in start (Spec 005, M5).
 *
 * The queue lists the signed-in Doctor's own encounters (the backend
 * scopes the list; a Receptionist sees the same rows through the
 * schedule serializer — no clinical content). It defaults to open
 * Draft encounters (E-14: the author sees open drafts in their work
 * queue). The walk-in start form (Doctor only) records an approved
 * walk-in (E-09: the Receptionist's recording IS the approval; the
 * Doctor accepts by starting the encounter). Starting from an arrived
 * appointment happens from the appointment detail page, which owns the
 * appointment context.
 *
 * The backend is authoritative on validation (FR-021) and permissions
 * (permissions table); the frontend only hides controls and shows the
 * field errors the backend returns.
 *
 * Judgement calls (for the M5-T06 review):
 * 1. The queue defaults to Draft — a work queue is for open work;
 *    Finalized is one filter away.
 * 2. The walk-in start lives here, not on the patient profile: the
 *    patient picker is the same search-and-pick pattern as the
 *    appointment booking form, and the queue is where a Doctor works.
 */

type StatusFilter = EncounterStatus | ''

export default function EncountersPage() {
  const { user } = useAuth()
  const canView = canViewEncounters(user?.role)
  const canStart = canStartEncounters(user?.role)
  const isReceptionist = user?.role?.toLowerCase() === 'receptionist'

  const [encounters, setEncounters] = useState<EncounterListItem[]>([])
  const [total, setTotal] = useState(0)
  const [hasNext, setHasNext] = useState(false)
  const [hasPrev, setHasPrev] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const [statusFilter, setStatusFilter] = useState<StatusFilter>('Draft')
  const [page, setPage] = useState(1)

  const [patientSearch, setPatientSearch] = useState('')
  const [patientResults, setPatientResults] = useState<PatientSummary[]>([])
  const [patientSearching, setPatientSearching] = useState(false)
  const [patientSearchError, setPatientSearchError] = useState<string | null>(
    null,
  )
  const [selectedPatient, setSelectedPatient] = useState<PatientSummary | null>(
    null,
  )
  const [reason, setReason] = useState('')
  const [fieldErrors, setFieldErrors] = useState<
    Record<string, string[]> | undefined
  >()
  const [formError, setFormError] = useState<string | null>(null)
  const [starting, setStarting] = useState(false)
  const [created, setCreated] = useState<Encounter | null>(null)

  const loadedOnce = useRef(false)
  const lastParams = useRef<{ status?: EncounterStatus; page?: number }>({})

  const load = useCallback(
    async (params: { status?: EncounterStatus; page?: number }) => {
      if (!canView) return
      lastParams.current = params
      if (!loadedOnce.current) setLoading(true)
      setError(null)
      try {
        const data = await listEncounters(params)
        // Ignore a stale response: a newer load (e.g. a filter change
        // fired while this one was in flight) has superseded this call
        // (M4-T05).
        if (lastParams.current !== params) return
        setEncounters(data.results)
        setTotal(data.count)
        setHasNext(data.next !== null)
        setHasPrev(data.previous !== null)
      } catch (err) {
        setError(
          err instanceof ApiError ? err.detail : 'Could not load encounters.',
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
    void load({ status: 'Draft', page: 1 })
  }, [load])

  function currentParams(pageNumber: number) {
    const params: { status?: EncounterStatus; page?: number } = {
      page: pageNumber,
    }
    if (statusFilter !== '') params.status = statusFilter
    return params
  }

  function handleStatusFilter(value: string) {
    setStatusFilter(value as StatusFilter)
    setPage(1)
    const params: { status?: EncounterStatus; page?: number } = { page: 1 }
    if (value !== '') params.status = value as EncounterStatus
    void load(params)
  }

  function handlePage(nextPage: number) {
    setPage(nextPage)
    void load(currentParams(nextPage))
  }

  async function handleFindPatient() {
    const term = patientSearch.trim()
    if (term === '') {
      setPatientSearchError('Enter an MRN or a name to search.')
      return
    }
    setPatientSearching(true)
    setPatientSearchError(null)
    setPatientResults([])
    try {
      const data = await listPatients({ search: term })
      setPatientResults(data.results)
      if (data.results.length === 0) {
        setPatientSearchError('No patient matches that search.')
      }
    } catch (err) {
      setPatientSearchError(
        err instanceof ApiError ? err.detail : 'Could not search patients.',
      )
    } finally {
      setPatientSearching(false)
    }
  }

  async function handleStartWalkIn(event: FormEvent) {
    event.preventDefault()
    setFieldErrors(undefined)
    setFormError(null)
    if (!selectedPatient) {
      setFormError('Search for and select a patient first.')
      return
    }
    if (reason.trim() === '') {
      setFormError('Enter a reason for visit.')
      return
    }
    setStarting(true)
    try {
      const createdEncounter = await startEncounter({
        patient: selectedPatient.id,
        walk_in: true,
        reason_for_visit: reason.trim(),
      })
      setCreated(createdEncounter)
      setFormError(null)
      setReason('')
      void load(lastParams.current)
    } catch (err) {
      if (err instanceof ApiError && err.fieldErrors) {
        setFieldErrors(err.fieldErrors)
      } else {
        setFormError(
          err instanceof ApiError
            ? err.detail
            : 'Could not start the encounter.',
        )
      }
    } finally {
      setStarting(false)
    }
  }

  if (!canView) {
    return (
      <div>
        <h1 className="text-2xl font-semibold">Encounters</h1>
        <p className="mt-4 text-sm text-muted-foreground">
          Your role has no encounter access in v1.
        </p>
      </div>
    )
  }

  const emptyText =
    statusFilter === 'Draft'
      ? 'No open encounters.'
      : statusFilter === 'Finalized'
        ? 'No finalised encounters.'
        : 'No encounters yet.'

  return (
    <div>
      <h1 className="text-2xl font-semibold">Encounters</h1>
      <p className="mt-1 text-sm text-muted-foreground">
        {isReceptionist
          ? 'Schedule context — patient, clinician, and status. No clinical content is shown here.'
          : 'Your work queue — open drafts first. Times are shown in Asia/Karachi.'}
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
            {ENCOUNTER_STATUSES.map((status) => (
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
          aria-label="Encounter started"
          className="mt-4 rounded-md border p-4"
        >
          <h2 className="text-lg font-semibold">Encounter started.</h2>
          <p className="mt-1 text-sm">
            {created.patient.full_name} ({created.patient.mrn}) — draft
            encounter.
          </p>
          <div className="mt-3 flex gap-2">
            <Button asChild>
              <Link to={`/encounters/${created.id}`}>Open encounter</Link>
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

      {canStart && (
        <form
          aria-label="Start a walk-in encounter"
          onSubmit={handleStartWalkIn}
          className="mt-4 flex max-w-md flex-col gap-4 rounded-md border p-4"
        >
          <h2 className="text-lg font-semibold">Start a walk-in encounter</h2>
          <p className="-mt-2 text-sm text-muted-foreground">
            For an approved walk-in with no appointment. To start from an
            arrived appointment, use the appointment detail page.
          </p>
          <div className="flex flex-col gap-1 text-sm font-medium">
            <label htmlFor="patient-search">Search patient by MRN or name</label>
            <div className="flex gap-2">
              <input
                id="patient-search"
                type="search"
                value={patientSearch}
                onChange={(event) => setPatientSearch(event.target.value)}
                className={inputClassName}
                placeholder="MRN or name"
              />
              <Button
                type="button"
                variant="outline"
                disabled={patientSearching}
                onClick={() => void handleFindPatient()}
              >
                Find patient
              </Button>
            </div>
            {patientSearchError && (
              <p role="alert" className="text-sm text-destructive">
                {patientSearchError}
              </p>
            )}
            {patientResults.length > 0 && (
              <ul className="mt-1 flex flex-col gap-1">
                {patientResults.map((patient) => (
                  <li key={patient.id}>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => setSelectedPatient(patient)}
                    >
                      {patient.full_name} ({patient.mrn})
                    </Button>
                  </li>
                ))}
              </ul>
            )}
            {selectedPatient && (
              <p className="text-sm text-muted-foreground">
                Selected: {selectedPatient.full_name} (
                {selectedPatient.mrn})
              </p>
            )}
            <FieldError message={firstError(fieldErrors, 'patient')} />
          </div>
          <label className="flex flex-col gap-1 text-sm font-medium">
            Reason for visit
            <input
              type="text"
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              className={inputClassName}
              placeholder="Why is the patient here?"
            />
            <FieldError message={firstError(fieldErrors, 'reason_for_visit')} />
          </label>
          {formError && (
            <p role="alert" className="text-sm text-destructive">
              {formError}
            </p>
          )}
          <div className="flex gap-2">
            <Button type="submit" disabled={starting}>
              Start walk-in encounter
            </Button>
          </div>
        </form>
      )}

      {loading ? (
        <p className="mt-4 text-sm text-muted-foreground">Loading…</p>
      ) : encounters.length === 0 ? (
        <p className="mt-4 text-sm text-muted-foreground">{emptyText}</p>
      ) : (
        <>
          <p className="mt-4 text-sm text-muted-foreground">
            {total} encounter{total === 1 ? '' : 's'} found.
          </p>
          <table className="mt-2 w-full text-left text-sm">
            <thead>
              <tr className="border-b">
                <th className="py-2 pr-4 font-medium">Date &amp; time</th>
                <th className="py-2 pr-4 font-medium">Patient</th>
                <th className="py-2 pr-4 font-medium">MRN</th>
                {!isReceptionist && (
                  <th className="py-2 pr-4 font-medium">Reason for visit</th>
                )}
                <th className="py-2 pr-4 font-medium">Clinician</th>
                <th className="py-2 pr-4 font-medium">Status</th>
              </tr>
            </thead>
            <tbody>
              {encounters.map((encounter) => (
                <tr key={encounter.id} className="border-b">
                  <td className="py-2 pr-4 font-medium">
                    {formatEncounterDateTime(encounter.encounter_datetime)}
                  </td>
                  <td className="py-2 pr-4">{encounter.patient.full_name}</td>
                  <td className="py-2 pr-4 font-medium">
                    <Link
                      to={`/encounters/${encounter.id}`}
                      className="text-primary underline underline-offset-4"
                    >
                      {encounter.patient.mrn}
                    </Link>
                  </td>
                  {!isReceptionist && (
                    <td className="py-2 pr-4">
                      {encounter.reason_for_visit ?? '—'}
                    </td>
                  )}
                  <td className="py-2 pr-4">
                    {encounter.clinician.full_name}
                  </td>
                  <td className="py-2 pr-4">{encounter.status}</td>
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
