import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { ApiError } from '@/lib/api'
import { useAuth } from '@/context/AuthContext'
import { Button } from '@/components/ui/button'
import { BLOOD_GROUPS } from '@/lib/organization'
import {
  canSearchPatients,
  canWritePatients,
  DuplicateConflictError,
  listPatients,
  matchedOnLabel,
  registerPatient,
  resolveDuplicateReview,
  type DuplicateCandidatePayload,
  type PatientDetail,
  type PatientInput,
  type PatientStatus,
  type PatientSummary,
} from '@/lib/patients'
import {
  FieldError,
  firstError,
  inputClassName,
} from '@/pages/setup/common'

/** Patient search and registration (Spec 001, M3).
 *
 * Search first, then create (ux-flows §4.1): every new-patient flow
 * starts with a search, so the list loads on mount and the register
 * form sits on the same page. The backend is authoritative on
 * validation (FR-003) and permissions (FR-011); the frontend only
 * hides controls and shows the field errors the backend returns.
 * List responses carry no national_id in any form (D-07/D-12), so the
 * table has no CNIC column — the masked number appears on the profile.
 */

interface DuplicateState {
  candidates: DuplicateCandidatePayload[]
  reviewIds: string[]
}

const PHONE_RE = /^\+?[0-9]{9,15}$/

function stripDigits(value: string): string {
  return value.replace(/\D/g, '')
}

export default function PatientsPage() {
  const { user } = useAuth()
  const navigate = useNavigate()
  const canSearch = canSearchPatients(user?.role)
  const canWrite = canWritePatients(user?.role)

  const [patients, setPatients] = useState<PatientSummary[]>([])
  const [total, setTotal] = useState(0)
  const [hasNext, setHasNext] = useState(false)
  const [hasPrev, setHasPrev] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const [searchTerm, setSearchTerm] = useState('')
  const [submittedSearch, setSubmittedSearch] = useState('')
  const [searchHint, setSearchHint] = useState<string | null>(null)
  const [statusFilter, setStatusFilter] = useState('')
  const [page, setPage] = useState(1)

  const [showForm, setShowForm] = useState(false)
  const [fullName, setFullName] = useState('')
  const [dateOfBirth, setDateOfBirth] = useState('')
  const [sex, setSex] = useState('Male')
  const [phone, setPhone] = useState('')
  const [nationalId, setNationalId] = useState('')
  const [bloodGroup, setBloodGroup] = useState('')
  const [address, setAddress] = useState('')
  const [emergencyContactName, setEmergencyContactName] = useState('')
  const [emergencyContactPhone, setEmergencyContactPhone] = useState('')
  const [fieldErrors, setFieldErrors] = useState<
    Record<string, string[]> | undefined
  >()
  const [pending, setPending] = useState(false)

  const [duplicate, setDuplicate] = useState<DuplicateState | null>(null)
  const [duplicateReason, setDuplicateReason] = useState('')
  const [duplicateError, setDuplicateError] = useState<string | null>(null)
  const [resolving, setResolving] = useState(false)

  const [created, setCreated] = useState<PatientDetail | null>(null)

  const loadedOnce = useRef(false)
  const lastParams = useRef<{
    search?: string
    status?: PatientStatus
    page?: number
  }>({})

  const load = useCallback(
    async (params: {
      search?: string
      status?: PatientStatus
      page?: number
    }) => {
      if (!canSearch) return
      lastParams.current = params
      if (!loadedOnce.current) setLoading(true)
      setError(null)
      try {
        const data = await listPatients(params)
        // Ignore a stale response: a newer load (e.g. a search fired
        // while this one was in flight) has superseded this call, and
        // applying its results would show the wrong list — the same
        // race M4-T05 fixed on the schedule page (M4-T06 review).
        if (lastParams.current !== params) return
        setPatients(data.results)
        setTotal(data.count)
        setHasNext(data.next !== null)
        setHasPrev(data.previous !== null)
      } catch (err) {
        setError(
          err instanceof ApiError ? err.detail : 'Could not load patients.',
        )
      } finally {
        if (!loadedOnce.current) {
          setLoading(false)
          loadedOnce.current = true
        }
      }
    },
    [canSearch],
  )

  useEffect(() => {
    void load({})
  }, [load])

  function openCreate() {
    setFullName('')
    setDateOfBirth('')
    setSex('Male')
    setPhone('')
    setNationalId('')
    setBloodGroup('')
    setAddress('')
    setEmergencyContactName('')
    setEmergencyContactPhone('')
    setFieldErrors(undefined)
    setError(null)
    setCreated(null)
    setShowForm(true)
  }

  function handleSearch(event: FormEvent) {
    event.preventDefault()
    const term = searchTerm.trim()
    if (term !== '' && term.length < 3) {
      setSearchHint('Enter at least 3 characters to search by name.')
      return
    }
    setSearchHint(null)
    setSubmittedSearch(term)
    setPage(1)
    void load({
      search: term === '' ? undefined : term,
      status: (statusFilter || undefined) as PatientStatus | undefined,
      page: 1,
    })
  }

  function handleClearSearch() {
    setSearchTerm('')
    setSubmittedSearch('')
    setSearchHint(null)
    setPage(1)
    void load({ status: (statusFilter || undefined) as PatientStatus | undefined })
  }

  function handleStatusFilter(value: string) {
    setStatusFilter(value)
    setPage(1)
    void load({
      search: submittedSearch === '' ? undefined : submittedSearch,
      status: (value || undefined) as PatientStatus | undefined,
      page: 1,
    })
  }

  function handlePage(nextPage: number) {
    setPage(nextPage)
    void load({
      search: submittedSearch === '' ? undefined : submittedSearch,
      status: (statusFilter || undefined) as PatientStatus | undefined,
      page: nextPage,
    })
  }

  function buildInput(): PatientInput {
    return {
      full_name: fullName,
      date_of_birth: dateOfBirth,
      sex: sex as PatientInput['sex'],
      phone: phone.trim(),
      national_id: nationalId,
      blood_group: bloodGroup === '' ? null : bloodGroup,
      address,
      emergency_contact_name: emergencyContactName,
      emergency_contact_phone: emergencyContactPhone.trim(),
    }
  }

  /** Light client-side check mirroring the backend rules (FR-003);
   * the backend remains authoritative and returns field errors for
   * everything else. */
  function validateLocal(input: PatientInput): Record<string, string[]> | undefined {
    const errors: Record<string, string[]> = {}
    if (!PHONE_RE.test(input.phone)) {
      errors.phone = ['Phone must be 9-15 digits, optional leading +.']
    }
    if (stripDigits(input.national_id).length !== 13) {
      errors.national_id = [
        'CNIC / B-Form number must be exactly 13 digits.',
      ]
    }
    if (
      input.emergency_contact_phone !== '' &&
      !PHONE_RE.test(input.emergency_contact_phone)
    ) {
      errors.emergency_contact_phone = [
        'Phone must be 9-15 digits, optional leading +.',
      ]
    }
    return Object.keys(errors).length > 0 ? errors : undefined
  }

  async function submitRegistration(
    input: PatientInput,
    reviewIds?: string[],
  ): Promise<PatientDetail | null> {
    try {
      const data = await registerPatient(
        reviewIds ? { ...input, duplicate_review_ids: reviewIds } : input,
      )
      setCreated(data)
      setShowForm(false)
      setDuplicate(null)
      setDuplicateReason('')
      setNotice(null)
      void load(lastParams.current)
      return data
    } catch (err) {
      if (err instanceof DuplicateConflictError) {
        setDuplicate({
          candidates: err.candidates,
          reviewIds: err.duplicateReviewIds,
        })
        setDuplicateError(null)
        return null
      }
      if (err instanceof ApiError && err.fieldErrors) {
        setFieldErrors(err.fieldErrors)
      } else {
        setError(
          err instanceof ApiError
            ? err.detail
            : 'Could not register the patient.',
        )
      }
      return null
    }
  }

  async function handleRegister(event: FormEvent) {
    event.preventDefault()
    setFieldErrors(undefined)
    setError(null)
    const input = buildInput()
    const localErrors = validateLocal(input)
    if (localErrors) {
      setFieldErrors(localErrors)
      return
    }
    setPending(true)
    try {
      await submitRegistration(input)
    } finally {
      setPending(false)
    }
  }

  const hasNationalIdCandidate =
    duplicate?.candidates.some((c) => c.matched_on === 'national_id') ?? false

  async function handleDifferentPerson() {
    if (!duplicate) return
    if (duplicateReason.trim() === '') {
      setDuplicateError('A reason is required to resolve a duplicate.')
      return
    }
    setResolving(true)
    setDuplicateError(null)
    try {
      // Candidates and review ids share the backend's order (both are
      // built from the same list in the 409 payload), so index i of
      // one lines up with index i of the other.
      for (let i = 0; i < duplicate.candidates.length; i++) {
        await resolveDuplicateReview(duplicate.candidates[i].patient_id, {
          duplicate_review_id: duplicate.reviewIds[i],
          decision: 'different_person',
          reason: duplicateReason.trim(),
        })
      }
      await submitRegistration(buildInput(), duplicate.reviewIds)
    } catch (err) {
      if (err instanceof DuplicateConflictError) {
        setDuplicate({
          candidates: err.candidates,
          reviewIds: err.duplicateReviewIds,
        })
      } else if (err instanceof ApiError && err.fieldErrors?.decision) {
        setDuplicateError(err.fieldErrors.decision[0])
      } else {
        setDuplicateError(
          err instanceof ApiError
            ? err.detail
            : 'Could not resolve the duplicate.',
        )
      }
    } finally {
      setResolving(false)
    }
  }

  async function handleSamePerson(candidate: DuplicateCandidatePayload, index: number) {
    if (!duplicate) return
    if (duplicateReason.trim() === '') {
      setDuplicateError('A reason is required to resolve a duplicate.')
      return
    }
    setResolving(true)
    setDuplicateError(null)
    try {
      const result = await resolveDuplicateReview(candidate.patient_id, {
        duplicate_review_id: duplicate.reviewIds[index],
        decision: 'same_person',
        reason: duplicateReason.trim(),
      })
      navigate(`/patients/${result.patient_id ?? candidate.patient_id}`)
    } catch (err) {
      if (err instanceof ApiError && err.fieldErrors?.decision) {
        setDuplicateError(err.fieldErrors.decision[0])
      } else {
        setDuplicateError(
          err instanceof ApiError
            ? err.detail
            : 'Could not resolve the duplicate.',
        )
      }
    } finally {
      setResolving(false)
    }
  }

  if (!canSearch) {
    return (
      <div>
        <h1 className="text-2xl font-semibold">Patients</h1>
        <p className="mt-4 text-sm text-muted-foreground">
          Your role has no patient-search access in v1.
        </p>
      </div>
    )
  }

  return (
    <div>
      <h1 className="text-2xl font-semibold">Patients</h1>
      <p className="mt-1 text-sm text-muted-foreground">
        Search the register first — by MRN, name, or phone — then register
        a new patient when there is no match. There is no CNIC search in
        v1.
      </p>

      <form
        onSubmit={handleSearch}
        className="mt-4 flex flex-wrap items-end gap-2"
      >
        <label className="flex flex-col gap-1 text-sm font-medium">
          Search by MRN, name or phone
          <input
            type="search"
            value={searchTerm}
            onChange={(event) => setSearchTerm(event.target.value)}
            className={inputClassName}
            placeholder="MRN, name or phone"
          />
        </label>
        <label className="flex flex-col gap-1 text-sm font-medium">
          Status
          <select
            value={statusFilter}
            onChange={(event) => handleStatusFilter(event.target.value)}
            className={inputClassName}
          >
            <option value="">All</option>
            <option value="Active">Active</option>
            <option value="Inactive">Inactive</option>
            <option value="Merged">Merged</option>
            <option value="Archived">Archived</option>
          </select>
        </label>
        <Button type="submit">Search</Button>
        <Button type="button" variant="outline" onClick={handleClearSearch}>
          Clear
        </Button>
        {canWrite && (
          <Button type="button" onClick={openCreate}>
            Register new patient
          </Button>
        )}
      </form>
      {searchHint && (
        <p role="alert" className="mt-2 text-sm text-destructive">
          {searchHint}
        </p>
      )}

      {notice && (
        <p role="status" className="mt-4 text-sm text-muted-foreground">
          {notice}
        </p>
      )}
      {error && (
        <p role="alert" className="mt-4 text-sm text-destructive">
          {error}
        </p>
      )}

      {created && (
        <section
          aria-label="Registration result"
          className="mt-4 rounded-md border p-4"
        >
          <h2 className="text-lg font-semibold">Patient registered.</h2>
          <p className="mt-1 text-sm">
            MRN: <span className="font-medium">{created.mrn}</span>
          </p>
          {created.warnings && created.warnings.length > 0 && (
            <div className="mt-2 text-sm">
              <p className="font-medium">
                Possible match — same phone number:
              </p>
              <ul className="mt-1 flex flex-col gap-1">
                {created.warnings.map((warning) => (
                  <li key={warning.patient_id}>
                    <Link
                      to={`/patients/${warning.patient_id}`}
                      className="text-primary underline underline-offset-4"
                    >
                      {warning.full_name} ({warning.mrn})
                    </Link>
                  </li>
                ))}
              </ul>
            </div>
          )}
          <div className="mt-3 flex gap-2">
            <Button asChild>
              <Link to={`/patients/${created.id}`}>View patient profile</Link>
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

      {showForm && (
        <form
          onSubmit={handleRegister}
          className="mt-4 flex max-w-md flex-col gap-4 rounded-md border p-4"
        >
          <h2 className="text-lg font-semibold">Register new patient</h2>
          <label className="flex flex-col gap-1 text-sm font-medium">
            Full name
            <input
              type="text"
              value={fullName}
              onChange={(event) => setFullName(event.target.value)}
              className={inputClassName}
            />
            <FieldError message={firstError(fieldErrors, 'full_name')} />
          </label>
          <label className="flex flex-col gap-1 text-sm font-medium">
            Date of birth
            <input
              type="date"
              value={dateOfBirth}
              onChange={(event) => setDateOfBirth(event.target.value)}
              className={inputClassName}
            />
            <FieldError message={firstError(fieldErrors, 'date_of_birth')} />
          </label>
          <label className="flex flex-col gap-1 text-sm font-medium">
            Gender
            <select
              value={sex}
              onChange={(event) => setSex(event.target.value)}
              className={inputClassName}
            >
              <option value="Male">Male</option>
              <option value="Female">Female</option>
              <option value="Other">Other</option>
            </select>
            <FieldError message={firstError(fieldErrors, 'sex')} />
          </label>
          <label className="flex flex-col gap-1 text-sm font-medium">
            Phone
            <input
              type="tel"
              value={phone}
              onChange={(event) => setPhone(event.target.value)}
              className={inputClassName}
              placeholder="+923001234567"
            />
            <FieldError message={firstError(fieldErrors, 'phone')} />
          </label>
          <label className="flex flex-col gap-1 text-sm font-medium">
            CNIC / B-Form number
            <input
              type="text"
              value={nationalId}
              onChange={(event) => setNationalId(event.target.value)}
              className={inputClassName}
              placeholder="35202-1234567-1"
            />
            <FieldError message={firstError(fieldErrors, 'national_id')} />
          </label>
          <p className="-mt-3 text-xs text-muted-foreground">
            Exactly 13 digits; dashes are optional. Required for every
            registration.
          </p>
          <label className="flex flex-col gap-1 text-sm font-medium">
            Blood group
            <select
              value={bloodGroup}
              onChange={(event) => setBloodGroup(event.target.value)}
              className={inputClassName}
            >
              <option value="">Not recorded</option>
              {BLOOD_GROUPS.map((g) => (
                <option key={g} value={g}>
                  {g}
                </option>
              ))}
            </select>
            <FieldError message={firstError(fieldErrors, 'blood_group')} />
          </label>
          <label className="flex flex-col gap-1 text-sm font-medium">
            Address
            <input
              type="text"
              value={address}
              onChange={(event) => setAddress(event.target.value)}
              className={inputClassName}
            />
            <FieldError message={firstError(fieldErrors, 'address')} />
          </label>
          <label className="flex flex-col gap-1 text-sm font-medium">
            Emergency contact name
            <input
              type="text"
              value={emergencyContactName}
              onChange={(event) => setEmergencyContactName(event.target.value)}
              className={inputClassName}
            />
            <FieldError
              message={firstError(fieldErrors, 'emergency_contact_name')}
            />
          </label>
          <label className="flex flex-col gap-1 text-sm font-medium">
            Emergency contact phone
            <input
              type="tel"
              value={emergencyContactPhone}
              onChange={(event) =>
                setEmergencyContactPhone(event.target.value)
              }
              className={inputClassName}
            />
            <FieldError
              message={firstError(fieldErrors, 'emergency_contact_phone')}
            />
          </label>
          <div className="flex gap-2">
            <Button type="submit" disabled={pending}>
              Register patient
            </Button>
            <Button
              type="button"
              variant="outline"
              onClick={() => setShowForm(false)}
            >
              Cancel
            </Button>
          </div>
        </form>
      )}

      {duplicate && (
        <section
          role="dialog"
          aria-label="Possible duplicate patient"
          className="mt-4 rounded-md border p-4"
        >
          <h2 className="text-lg font-semibold">Possible duplicate patient</h2>
          <p className="mt-1 text-sm text-muted-foreground">
            The details match an existing patient record. No record has been
            created yet — decide what to do with each match below.
          </p>
          <ul className="mt-3 flex flex-col gap-3">
            {duplicate.candidates.map((candidate, index) => (
              <li key={candidate.patient_id} className="border-b pb-3 last:border-0">
                <p className="text-sm font-medium">
                  {candidate.full_name} ({candidate.mrn})
                </p>
                <p className="text-sm text-muted-foreground">
                  Date of birth {candidate.date_of_birth} — matched on{' '}
                  <span>{matchedOnLabel(candidate.matched_on)}</span>
                </p>
                {candidate.matched_on === 'national_id' && (
                  <p className="mt-1 text-sm text-muted-foreground">
                    A CNIC / B-Form number belongs to one person — this
                    cannot be registered as a different person. Correct the
                    existing record instead.
                  </p>
                )}
                <div className="mt-2 flex gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={resolving}
                    onClick={() => void handleSamePerson(candidate, index)}
                  >
                    This is this patient
                  </Button>
                  <Button type="button" variant="outline" size="sm" asChild>
                    <Link to={`/patients/${candidate.patient_id}`}>
                      View existing record
                    </Link>
                  </Button>
                </div>
              </li>
            ))}
          </ul>
          <label className="mt-3 flex flex-col gap-1 text-sm font-medium">
            Reason for your decision
            <textarea
              value={duplicateReason}
              onChange={(event) => setDuplicateReason(event.target.value)}
              className="min-h-16 rounded-md border border-input bg-background px-3 py-2 text-sm outline-none focus-visible:ring-1 focus-visible:ring-ring"
            />
          </label>
          {duplicateError && (
            <p role="alert" className="mt-2 text-sm text-destructive">
              {duplicateError}
            </p>
          )}
          <div className="mt-3 flex flex-wrap gap-2">
            <Button
              type="button"
              disabled={resolving || hasNationalIdCandidate}
              onClick={() => void handleDifferentPerson()}
            >
              Register as a different person
            </Button>
            <Button
              type="button"
              variant="outline"
              onClick={() => setDuplicate(null)}
            >
              Cancel
            </Button>
          </div>
          {hasNationalIdCandidate && (
            <p className="mt-2 text-sm text-muted-foreground">
              “Register as a different person” is unavailable while a
              CNIC / B-Form match is unresolved.
            </p>
          )}
        </section>
      )}

      {loading ? (
        <p className="mt-4 text-sm text-muted-foreground">Loading…</p>
      ) : patients.length === 0 ? (
        <p className="mt-4 text-sm text-muted-foreground">
          No patients match this search.
        </p>
      ) : (
        <>
          <p className="mt-4 text-sm text-muted-foreground">
            {total} patient{total === 1 ? '' : 's'} found.
          </p>
          <table className="mt-2 w-full text-left text-sm">
            <thead>
              <tr className="border-b">
                <th className="py-2 pr-4 font-medium">MRN</th>
                <th className="py-2 pr-4 font-medium">Name</th>
                <th className="py-2 pr-4 font-medium">Phone</th>
                <th className="py-2 pr-4 font-medium">Gender</th>
                <th className="py-2 pr-4 font-medium">Status</th>
              </tr>
            </thead>
            <tbody>
              {patients.map((patient) => (
                <tr key={patient.id} className="border-b">
                  <td className="py-2 pr-4 font-medium">
                    <Link
                      to={`/patients/${patient.id}`}
                      className="text-primary underline underline-offset-4"
                    >
                      {patient.mrn}
                    </Link>
                  </td>
                  <td className="py-2 pr-4">{patient.full_name}</td>
                  <td className="py-2 pr-4">{patient.phone}</td>
                  <td className="py-2 pr-4">{patient.sex}</td>
                  <td className="py-2 pr-4">{patient.status}</td>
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
