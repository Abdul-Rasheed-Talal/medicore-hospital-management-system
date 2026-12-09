import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { Link } from 'react-router-dom'
import { ApiError } from '@/lib/api'
import { useAuth } from '@/context/AuthContext'
import { Button } from '@/components/ui/button'
import {
  LAB_STATUSES,
  canCreateLabRequests,
  canViewLabRequests,
  createLabRequest,
  formatLabDateTime,
  listLabRequests,
  type LabRequest,
  type LabRequestListItem,
  type LabRequestStatus,
} from '@/lib/laboratory'
import { listEncounters, type EncounterListItem } from '@/lib/encounters'
import {
  FieldError,
  firstError,
  inputClassName,
} from '@/pages/setup/common'

/** Lab queue + request-a-test form (Spec 007, M6).
 *
 * Lab staff see the whole queue (FIFO — the backend's default
 * ordering, oldest first); a Doctor sees only the requests they made
 * (the backend scopes the list). Each row shows the patient as MRN +
 * name only — never national_id (L-06). Status is shown as text, not
 * by colour alone (Constitution VI). The Doctor's create form picks
 * from their finalised encounters only (L-02); a standalone request
 * or a draft-encounter request is refused by the backend, and its
 * error text is shown.
 *
 * The backend is authoritative on validation (FR-021) and permissions
 * (permissions table); the frontend only hides controls and shows the
 * field errors the backend returns. There is no approve action
 * anywhere (L-10: no approval step in v1).
 *
 * Judgement calls (for the M6-T06 review):
 * 1. The queue defaults to all statuses, FIFO (oldest first, the
 *    backend default). The EncountersPage precedent defaults to open
 *    work, but the lab queue is a single shared queue and a status
 *    filter is one click away; hiding Completed/Cancelled by default
 *    would hide a Doctor's completed results from their own list.
 * 2. The create form lives on this page, not on the encounter detail
 *    page: the Doctor picks from their finalised encounters here, the
 *    same search-and-pick shape as the walk-in start on the
 *    encounters queue (M5-T04).
 * 3. The encounter picker loads the Doctor's finalised encounters
 *    (one page, 20) and filters them client-side by typed patient
 *    name or MRN. The encounters list API has no text search, and a
 *    Doctor's finalised-encounter list is small in v1 demo scope.
 * 4. The test name is not blocked client-side: an empty test name is
 *    submitted so the backend's field error ("Test name is
 *    required.") is the one shown (US1-2), the same way the
 *    walk-in form surfaces the backend's patient error (M5-T04).
 */

type StatusFilter = LabRequestStatus | ''

export default function LabRequestsPage() {
  const { user } = useAuth()
  const canView = canViewLabRequests(user?.role)
  const canCreate = canCreateLabRequests(user?.role)
  const isLab = user?.role?.toLowerCase() === 'lab_technician'

  const [requests, setRequests] = useState<LabRequestListItem[]>([])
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
  const [testName, setTestName] = useState('')
  const [specimenType, setSpecimenType] = useState('')
  const [fieldErrors, setFieldErrors] = useState<
    Record<string, string[]> | undefined
  >()
  const [formError, setFormError] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const [created, setCreated] = useState<LabRequest | null>(null)

  const loadedOnce = useRef(false)
  const lastParams = useRef<{ status?: LabRequestStatus; page?: number }>({})

  const load = useCallback(
    async (params: { status?: LabRequestStatus; page?: number }) => {
      if (!canView) return
      lastParams.current = params
      if (!loadedOnce.current) setLoading(true)
      setError(null)
      try {
        const data = await listLabRequests(params)
        // Ignore a stale response: a newer load (e.g. a filter change
        // fired while this one was in flight) has superseded this call
        // (M4-T05).
        if (lastParams.current !== params) return
        setRequests(data.results)
        setTotal(data.count)
        setHasNext(data.next !== null)
        setHasPrev(data.previous !== null)
      } catch (err) {
        setError(
          err instanceof ApiError
            ? err.detail
            : 'Could not load lab requests.',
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

  function currentParams(pageNumber: number) {
    const params: { status?: LabRequestStatus; page?: number } = {
      page: pageNumber,
    }
    if (statusFilter !== '') params.status = statusFilter
    return params
  }

  function handleStatusFilter(value: string) {
    setStatusFilter(value as StatusFilter)
    setPage(1)
    const params: { status?: LabRequestStatus; page?: number } = { page: 1 }
    if (value !== '') params.status = value as LabRequestStatus
    void load(params)
  }

  function handlePage(nextPage: number) {
    setPage(nextPage)
    void load(currentParams(nextPage))
  }

  async function handleOpenEncounterPicker() {
    setEncounterPickerOpen(true)
    setEncounterSearchError(null)
    if (encounters.length > 0) return
    setEncountersLoading(true)
    try {
      const data = await listEncounters({ status: 'Finalized' })
      setEncounters(data.results)
      if (data.results.length === 0) {
        setEncounterSearchError('No finalised encounters yet.')
      }
    } catch (err) {
      setEncounterSearchError(
        err instanceof ApiError
          ? err.detail
          : 'Could not load finalised encounters.',
      )
    } finally {
      setEncountersLoading(false)
    }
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
      const createdRequest = await createLabRequest({
        patient: selectedEncounter.patient.id,
        encounter: selectedEncounter.id,
        test_name: testName,
        specimen_type: specimenType.trim() === '' ? undefined : specimenType.trim(),
      })
      setCreated(createdRequest)
      setFormError(null)
      setTestName('')
      setSpecimenType('')
      void load(lastParams.current)
    } catch (err) {
      if (err instanceof ApiError && err.fieldErrors) {
        setFieldErrors(err.fieldErrors)
      } else {
        setFormError(
          err instanceof ApiError
            ? err.detail
            : 'Could not create the lab request.',
        )
      }
    } finally {
      setCreating(false)
    }
  }

  if (!canView) {
    return (
      <div>
        <h1 className="text-2xl font-semibold">Laboratory</h1>
        <p className="mt-4 text-sm text-muted-foreground">
          Your role has no lab access in v1.
        </p>
      </div>
    )
  }

  return (
    <div>
      <h1 className="text-2xl font-semibold">Laboratory</h1>
      <p className="mt-1 text-sm text-muted-foreground">
        {isLab
          ? 'Lab queue — oldest requests first. Times are shown in Asia/Karachi.'
          : 'Your lab requests — only the requests you made. Times are shown in Asia/Karachi.'}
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
            {LAB_STATUSES.map((status) => (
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
          aria-label="Lab request created"
          className="mt-4 rounded-md border p-4"
        >
          <h2 className="text-lg font-semibold">Lab request created.</h2>
          <p className="mt-1 text-sm">
            {created.test_name} — {created.patient.full_name} (
            {created.patient.mrn}) — Requested.
          </p>
          <div className="mt-3 flex gap-2">
            <Button asChild>
              <Link to={`/lab/${created.id}`}>Open request</Link>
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

      {canCreate && (
        <form
          aria-label="Request a test"
          onSubmit={handleCreate}
          className="mt-4 flex max-w-md flex-col gap-4 rounded-md border p-4"
        >
          <h2 className="text-lg font-semibold">Request a test</h2>
          <p className="-mt-2 text-sm text-muted-foreground">
            From one of your finalised encounters. A request always links
            a patient and an encounter — there are no standalone requests.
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
                          {formatLabDateTime(encounter.encounter_datetime)}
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
                {formatLabDateTime(selectedEncounter.encounter_datetime)}
              </p>
            )}
            <FieldError message={firstError(fieldErrors, 'encounter')} />
          </div>
          <label className="flex flex-col gap-1 text-sm font-medium">
            Test name
            <input
              type="text"
              value={testName}
              onChange={(event) => setTestName(event.target.value)}
              className={inputClassName}
              placeholder="Free-text test name"
            />
            <FieldError message={firstError(fieldErrors, 'test_name')} />
          </label>
          <label className="flex flex-col gap-1 text-sm font-medium">
            Specimen type (optional)
            <input
              type="text"
              value={specimenType}
              onChange={(event) => setSpecimenType(event.target.value)}
              className={inputClassName}
              placeholder="e.g. Venous blood"
            />
            <FieldError message={firstError(fieldErrors, 'specimen_type')} />
          </label>
          {formError && (
            <p role="alert" className="text-sm text-destructive">
              {formError}
            </p>
          )}
          <div className="flex gap-2">
            <Button type="submit" disabled={creating}>
              Create lab request
            </Button>
          </div>
        </form>
      )}

      {loading ? (
        <p className="mt-4 text-sm text-muted-foreground">Loading…</p>
      ) : requests.length === 0 ? (
        <p className="mt-4 text-sm text-muted-foreground">
          No lab requests yet.
        </p>
      ) : (
        <>
          <p className="mt-4 text-sm text-muted-foreground">
            {total} lab request{total === 1 ? '' : 's'} found.
          </p>
          <table className="mt-2 w-full text-left text-sm">
            <thead>
              <tr className="border-b">
                <th className="py-2 pr-4 font-medium">Test</th>
                <th className="py-2 pr-4 font-medium">Patient</th>
                <th className="py-2 pr-4 font-medium">MRN</th>
                <th className="py-2 pr-4 font-medium">Requested by</th>
                <th className="py-2 pr-4 font-medium">Status</th>
                <th className="py-2 pr-4 font-medium">Requested</th>
              </tr>
            </thead>
            <tbody>
              {requests.map((request) => (
                <tr key={request.id} className="border-b">
                  <td className="py-2 pr-4 font-medium">
                    <Link
                      to={`/lab/${request.id}`}
                      className="text-primary underline underline-offset-4"
                    >
                      {request.test_name}
                    </Link>
                  </td>
                  <td className="py-2 pr-4">{request.patient.full_name}</td>
                  <td className="py-2 pr-4">{request.patient.mrn}</td>
                  <td className="py-2 pr-4">{request.requester.full_name}</td>
                  <td className="py-2 pr-4">{request.status}</td>
                  <td className="py-2 pr-4">
                    {formatLabDateTime(request.created_at)}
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
