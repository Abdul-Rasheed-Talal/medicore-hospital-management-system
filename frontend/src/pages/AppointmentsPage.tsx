import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { Link } from 'react-router-dom'
import { ApiError } from '@/lib/api'
import { useAuth } from '@/context/AuthContext'
import { Button } from '@/components/ui/button'
import {
  listAllDepartments,
  listAllStaff,
  listAllVisitTypes,
  type Department,
  type StaffProfile,
  type VisitType,
} from '@/lib/organization'
import { listPatients, type PatientSummary } from '@/lib/patients'
import {
  APPOINTMENT_STATUSES,
  DURATION_OPTIONS,
  canViewAppointments,
  canWriteAppointments,
  createAppointment,
  formatAppointmentTime,
  karachiDateTimeToIso,
  listAppointments,
  localDateString,
  slotOptions,
  type Appointment,
  type AppointmentStatus,
} from '@/lib/appointments'
import {
  FieldError,
  firstError,
  inputClassName,
} from '@/pages/setup/common'

/** Daily schedule + booking (Spec 004, M4).
 *
 * The schedule loads for the day (default today) with provider,
 * department, status and patient-search filters; the booking form
 * (Receptionist/Admin only) sits on the same page. The backend is
 * authoritative on validation (FR-002) and permissions (FR-012); the
 * frontend only hides controls and shows the field errors the backend
 * returns. Schedule rows carry patient name + MRN only — no CNIC in
 * any form (FR-016).
 *
 * Judgement calls (for the M4-T06 review):
 * 1. The booking form's patient search is a picker, not a free-text
 *    MRN field: an appointment requires a registered patient (D-06),
 *    so the Receptionist searches and picks a record; the form never
 *    accepts a typed MRN.
 * 2. The slot picker offers all 48 half-hour slots (lib judgement
 *    call #2); the date defaults to today.
 */

export default function AppointmentsPage() {
  const { user } = useAuth()
  const canView = canViewAppointments(user?.role)
  const canWrite = canWriteAppointments(user?.role)

  const [appointments, setAppointments] = useState<Appointment[]>([])
  const [total, setTotal] = useState(0)
  const [hasNext, setHasNext] = useState(false)
  const [hasPrev, setHasPrev] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const [date, setDate] = useState(localDateString(new Date()))
  const [providerFilter, setProviderFilter] = useState('')
  const [departmentFilter, setDepartmentFilter] = useState('')
  const [statusFilter, setStatusFilter] = useState('')
  const [searchTerm, setSearchTerm] = useState('')
  const [submittedSearch, setSubmittedSearch] = useState('')
  const [page, setPage] = useState(1)

  const [departments, setDepartments] = useState<Department[]>([])
  const [staff, setStaff] = useState<StaffProfile[]>([])
  const [visitTypes, setVisitTypes] = useState<VisitType[]>([])

  const [showForm, setShowForm] = useState(false)
  const [patientSearch, setPatientSearch] = useState('')
  const [patientResults, setPatientResults] = useState<PatientSummary[]>([])
  const [patientSearching, setPatientSearching] = useState(false)
  const [patientSearchError, setPatientSearchError] = useState<string | null>(
    null,
  )
  const [selectedPatient, setSelectedPatient] = useState<PatientSummary | null>(
    null,
  )
  const [provider, setProvider] = useState('')
  const [visitType, setVisitType] = useState('')
  const [bookDate, setBookDate] = useState(localDateString(new Date()))
  const [bookTime, setBookTime] = useState('10:00')
  const [duration, setDuration] = useState('30')
  const [notes, setNotes] = useState('')
  const [fieldErrors, setFieldErrors] = useState<
    Record<string, string[]> | undefined
  >()
  const [formError, setFormError] = useState<string | null>(null)
  const [booking, setBooking] = useState(false)
  const [created, setCreated] = useState<Appointment | null>(null)

  const loadedOnce = useRef(false)
  const lastParams = useRef<{
    date?: string
    provider?: number
    department?: number
    status?: AppointmentStatus
    search?: string
    page?: number
  }>({})

  const load = useCallback(
    async (params: {
      date?: string
      provider?: number
      department?: number
      status?: AppointmentStatus
      search?: string
      page?: number
    }) => {
      if (!canView) return
      lastParams.current = params
      if (!loadedOnce.current) setLoading(true)
      setError(null)
      try {
        const data = await listAppointments(params)
        // Ignore a stale response: a newer load (e.g. a date change
        // fired while this one was in flight) has superseded this call,
        // and applying its results would show the wrong day (M4-T05).
        if (lastParams.current !== params) return
        setAppointments(data.results)
        setTotal(data.count)
        setHasNext(data.next !== null)
        setHasPrev(data.previous !== null)
      } catch (err) {
        setError(
          err instanceof ApiError
            ? err.detail
            : 'Could not load appointments.',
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
    void load({ date: localDateString(new Date()) })
  }, [load])

  // Reference data for the filters and the booking form. Only
  // Receptionist/Admin see the provider/department filters or the
  // booking form, so only they need these lists. The lists are fetched
  // in full (every page): a picker that only saw page 1 would hide
  // doctors once there were more than 20 active staff (M4-T05).
  useEffect(() => {
    if (!canWrite) return
    void Promise.all([
      listAllDepartments({ is_active: true }),
      listAllStaff({ status: 'active' }),
      listAllVisitTypes({ is_active: true }),
    ])
      .then(([departments, staff, visitTypes]) => {
        setDepartments(departments)
        setStaff(staff)
        setVisitTypes(visitTypes)
      })
      .catch(() => {
        // The schedule still loads; the form shows empty pickers and
        // the backend returns field errors for missing references.
      })
  }, [canWrite])

  /** Active Doctor-role staff only — the booking form's provider
   * picker (lib judgement call #1). */
  const doctors = staff.filter(
    (member) => member.role === 'doctor' && member.status === 'active',
  )

  function currentParams(pageNumber: number) {
    return {
      date: date === '' ? undefined : date,
      provider:
        providerFilter === '' ? undefined : Number(providerFilter),
      department:
        departmentFilter === '' ? undefined : Number(departmentFilter),
      status: (statusFilter || undefined) as AppointmentStatus | undefined,
      search: submittedSearch === '' ? undefined : submittedSearch,
      page: pageNumber,
    }
  }

  function handleDate(value: string) {
    setDate(value)
    setPage(1)
    void load({ ...currentParams(1), date: value === '' ? undefined : value })
  }

  function handleProviderFilter(value: string) {
    setProviderFilter(value)
    setPage(1)
    void load({
      ...currentParams(1),
      provider: value === '' ? undefined : Number(value),
    })
  }

  function handleDepartmentFilter(value: string) {
    setDepartmentFilter(value)
    setPage(1)
    void load({
      ...currentParams(1),
      department: value === '' ? undefined : Number(value),
    })
  }

  function handleStatusFilter(value: string) {
    setStatusFilter(value)
    setPage(1)
    void load({
      ...currentParams(1),
      status: (value || undefined) as AppointmentStatus | undefined,
    })
  }

  function handleSearch(event: FormEvent) {
    event.preventDefault()
    const term = searchTerm.trim()
    setSubmittedSearch(term)
    setPage(1)
    void load({ ...currentParams(1), search: term === '' ? undefined : term })
  }

  function handleClearSearch() {
    setSearchTerm('')
    setSubmittedSearch('')
    setPage(1)
    void load({ ...currentParams(1), search: undefined })
  }

  function handlePage(nextPage: number) {
    setPage(nextPage)
    void load(currentParams(nextPage))
  }

  function openCreate() {
    setPatientSearch('')
    setPatientResults([])
    setPatientSearchError(null)
    setSelectedPatient(null)
    setProvider('')
    setVisitType('')
    setBookDate(localDateString(new Date()))
    setBookTime('10:00')
    setDuration('30')
    setNotes('')
    setFieldErrors(undefined)
    setFormError(null)
    setCreated(null)
    setShowForm(true)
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

  async function handleBook(event: FormEvent) {
    event.preventDefault()
    setFieldErrors(undefined)
    setFormError(null)
    if (!selectedPatient) {
      setFormError('Search for and select a patient first.')
      return
    }
    if (provider === '' || visitType === '') {
      setFormError('Choose a provider and a visit type.')
      return
    }
    setBooking(true)
    try {
      const createdAppointment = await createAppointment({
        patient: selectedPatient.id,
        provider: Number(provider),
        visit_type: Number(visitType),
        scheduled_start: karachiDateTimeToIso(bookDate, bookTime),
        duration_minutes: Number(duration),
        notes: notes.trim(),
      })
      setCreated(createdAppointment)
      setShowForm(false)
      setFormError(null)
      void load(lastParams.current)
    } catch (err) {
      if (err instanceof ApiError && err.fieldErrors) {
        setFieldErrors(err.fieldErrors)
      } else {
        setFormError(
          err instanceof ApiError ? err.detail : 'Could not book the appointment.',
        )
      }
    } finally {
      setBooking(false)
    }
  }

  if (!canView) {
    return (
      <div>
        <h1 className="text-2xl font-semibold">Appointments</h1>
        <p className="mt-4 text-sm text-muted-foreground">
          Your role has no appointment access in v1.
        </p>
      </div>
    )
  }

  return (
    <div>
      <h1 className="text-2xl font-semibold">Appointments</h1>
      <p className="mt-1 text-sm text-muted-foreground">
        The daily schedule — one day at a time. Times are shown in
        Asia/Karachi. Patient rows show name and MRN only.
      </p>

      <form
        onSubmit={handleSearch}
        className="mt-4 flex flex-wrap items-end gap-2"
      >
        <label className="flex flex-col gap-1 text-sm font-medium">
          Date
          <input
            type="date"
            value={date}
            onChange={(event) => handleDate(event.target.value)}
            className={inputClassName}
          />
        </label>
        {canWrite && (
          <label className="flex flex-col gap-1 text-sm font-medium">
            Provider
            <select
              value={providerFilter}
              onChange={(event) => handleProviderFilter(event.target.value)}
              className={inputClassName}
            >
              <option value="">All</option>
              {doctors.map((doctor) => (
                <option key={doctor.id} value={doctor.id}>
                  {doctor.full_name}
                </option>
              ))}
            </select>
          </label>
        )}
        {canWrite && (
          <label className="flex flex-col gap-1 text-sm font-medium">
            Department
            <select
              value={departmentFilter}
              onChange={(event) => handleDepartmentFilter(event.target.value)}
              className={inputClassName}
            >
              <option value="">All</option>
              {departments.map((department) => (
                <option key={department.id} value={department.id}>
                  {department.name}
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="flex flex-col gap-1 text-sm font-medium">
          Status
          <select
            value={statusFilter}
            onChange={(event) => handleStatusFilter(event.target.value)}
            className={inputClassName}
          >
            <option value="">All</option>
            {APPOINTMENT_STATUSES.map((status) => (
              <option key={status} value={status}>
                {status}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-sm font-medium">
          Search by MRN or name
          <input
            type="search"
            value={searchTerm}
            onChange={(event) => setSearchTerm(event.target.value)}
            className={inputClassName}
            placeholder="MRN or name"
          />
        </label>
        <Button type="submit">Search</Button>
        <Button type="button" variant="outline" onClick={handleClearSearch}>
          Clear
        </Button>
        {canWrite && (
          <Button type="button" onClick={openCreate}>
            Book appointment
          </Button>
        )}
      </form>

      {error && (
        <p role="alert" className="mt-4 text-sm text-destructive">
          {error}
        </p>
      )}

      {created && (
        <section
          aria-label="Booking result"
          className="mt-4 rounded-md border p-4"
        >
          <h2 className="text-lg font-semibold">Appointment booked.</h2>
          <p className="mt-1 text-sm">
            {created.patient.full_name} ({created.patient.mrn}) with{' '}
            {created.provider.full_name} at{' '}
            {formatAppointmentTime(created.scheduled_start)}.
          </p>
          <div className="mt-3 flex gap-2">
            <Button asChild>
              <Link to={`/appointments/${created.id}`}>View appointment</Link>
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
          aria-label="Book an appointment"
          onSubmit={handleBook}
          className="mt-4 flex max-w-md flex-col gap-4 rounded-md border p-4"
        >
          <h2 className="text-lg font-semibold">Book an appointment</h2>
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
          </div>
          <label className="flex flex-col gap-1 text-sm font-medium">
            Provider
            <select
              value={provider}
              onChange={(event) => setProvider(event.target.value)}
              className={inputClassName}
            >
              <option value="">Choose a doctor</option>
              {doctors.map((doctor) => (
                <option key={doctor.id} value={doctor.id}>
                  {doctor.full_name} ({doctor.staff_id})
                </option>
              ))}
            </select>
            <FieldError message={firstError(fieldErrors, 'provider')} />
          </label>
          <label className="flex flex-col gap-1 text-sm font-medium">
            Visit type
            <select
              value={visitType}
              onChange={(event) => setVisitType(event.target.value)}
              className={inputClassName}
            >
              <option value="">Choose a visit type</option>
              {visitTypes.map((type) => (
                <option key={type.id} value={type.id}>
                  {type.name}
                </option>
              ))}
            </select>
            <FieldError message={firstError(fieldErrors, 'visit_type')} />
          </label>
          <label className="flex flex-col gap-1 text-sm font-medium">
            Date
            <input
              type="date"
              value={bookDate}
              onChange={(event) => setBookDate(event.target.value)}
              className={inputClassName}
            />
            <FieldError message={firstError(fieldErrors, 'scheduled_start')} />
          </label>
          <label className="flex flex-col gap-1 text-sm font-medium">
            Time
            <select
              value={bookTime}
              onChange={(event) => setBookTime(event.target.value)}
              className={inputClassName}
            >
              {slotOptions().map((slot) => (
                <option key={slot} value={slot}>
                  {slot}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1 text-sm font-medium">
            Duration
            <select
              value={duration}
              onChange={(event) => setDuration(event.target.value)}
              className={inputClassName}
            >
              {DURATION_OPTIONS.map((minutes) => (
                <option key={minutes} value={minutes}>
                  {minutes} minutes
                </option>
              ))}
            </select>
            <FieldError message={firstError(fieldErrors, 'duration_minutes')} />
          </label>
          <label className="flex flex-col gap-1 text-sm font-medium">
            Notes
            <input
              type="text"
              value={notes}
              onChange={(event) => setNotes(event.target.value)}
              className={inputClassName}
              placeholder="Reason for visit (optional)"
            />
            <FieldError message={firstError(fieldErrors, 'notes')} />
          </label>
          {formError && (
            <p role="alert" className="text-sm text-destructive">
              {formError}
            </p>
          )}
          <div className="flex gap-2">
            <Button type="submit" disabled={booking}>
              Book appointment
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

      {loading ? (
        <p className="mt-4 text-sm text-muted-foreground">Loading…</p>
      ) : appointments.length === 0 ? (
        <p className="mt-4 text-sm text-muted-foreground">
          No appointments for this day.
        </p>
      ) : (
        <>
          <p className="mt-4 text-sm text-muted-foreground">
            {total} appointment{total === 1 ? '' : 's'} found.
          </p>
          <table className="mt-2 w-full text-left text-sm">
            <thead>
              <tr className="border-b">
                <th className="py-2 pr-4 font-medium">Time</th>
                <th className="py-2 pr-4 font-medium">Patient</th>
                <th className="py-2 pr-4 font-medium">MRN</th>
                <th className="py-2 pr-4 font-medium">Provider</th>
                <th className="py-2 pr-4 font-medium">Visit type</th>
                <th className="py-2 pr-4 font-medium">Status</th>
              </tr>
            </thead>
            <tbody>
              {appointments.map((appointment) => (
                <tr key={appointment.id} className="border-b">
                  <td className="py-2 pr-4 font-medium">
                    {formatAppointmentTime(appointment.scheduled_start)}
                  </td>
                  <td className="py-2 pr-4">{appointment.patient.full_name}</td>
                  <td className="py-2 pr-4 font-medium">
                    <Link
                      to={`/appointments/${appointment.id}`}
                      className="text-primary underline underline-offset-4"
                    >
                      {appointment.patient.mrn}
                    </Link>
                  </td>
                  <td className="py-2 pr-4">
                    {appointment.provider.full_name}
                  </td>
                  <td className="py-2 pr-4">{appointment.visit_type.name}</td>
                  <td className="py-2 pr-4">{appointment.status}</td>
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
