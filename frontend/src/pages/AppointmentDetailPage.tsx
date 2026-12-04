import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { Link, useParams } from 'react-router-dom'
import { ApiError } from '@/lib/api'
import { useAuth } from '@/context/AuthContext'
import { Button } from '@/components/ui/button'
import {
  DURATION_OPTIONS,
  canCompleteAppointments,
  canViewAppointments,
  canWriteAppointments,
  cancelAppointment,
  checkInAppointment,
  completeAppointment,
  formatAppointmentDateTime,
  formatAppointmentTime,
  getAppointment,
  isCheckInWindowOpen,
  isTerminalStatus,
  karachiDateString,
  karachiDateTimeToIso,
  karachiTimeString,
  noShowAppointment,
  rescheduleAppointment,
  slotOptions,
  type Appointment,
} from '@/lib/appointments'
import {
  canStartEncounters,
  startEncounter,
  type Encounter,
} from '@/lib/encounters'
import {
  FieldError,
  firstError,
  inputClassName,
} from '@/pages/setup/common'

/** Appointment detail (Spec 004, M4): details plus the status
 * actions — check-in, complete, cancel, no-show — and rescheduling
 * for Scheduled appointments. The backend enforces the transition
 * table (D-01), the check-in window (D-11) and the role rules; the
 * frontend only hides controls, disables check-in outside the window
 * with an explanation, and shows the errors the backend returns.
 *
 * Judgement calls (for the M4-T06 review):
 * 1. Rescheduling sends only the fields that changed (date/time,
 *    duration, notes) — the same diff pattern as the patient
 *    correction form.
 * 2. The reschedule form's date/time start from the appointment's
 *    Karachi date and slot; the backend's slot grid is in UTC minutes,
 *    which matches Karachi :00/:30 because the offset is whole hours.
 */

export default function AppointmentDetailPage() {
  const { id } = useParams()
  const { user } = useAuth()
  const canView = canViewAppointments(user?.role)
  const canWrite = canWriteAppointments(user?.role)
  const canComplete = canCompleteAppointments(user?.role)
  const canStartEncounter = canStartEncounters(user?.role)

  const [appointment, setAppointment] = useState<Appointment | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [acting, setActing] = useState(false)

  const [cancelReason, setCancelReason] = useState('')
  const [cancelError, setCancelError] = useState<string | null>(null)
  const [noShowReason, setNoShowReason] = useState('')
  const [noShowError, setNoShowError] = useState<string | null>(null)

  const [rescheduleDate, setRescheduleDate] = useState('')
  const [rescheduleTime, setRescheduleTime] = useState('10:00')
  const [rescheduleDuration, setRescheduleDuration] = useState('30')
  const [rescheduleNotes, setRescheduleNotes] = useState('')
  const [rescheduleErrors, setRescheduleErrors] = useState<
    Record<string, string[]> | undefined
  >()
  const [rescheduling, setRescheduling] = useState(false)

  const [encounterReason, setEncounterReason] = useState('')
  const [encounterError, setEncounterError] = useState<string | null>(null)
  const [startingEncounter, setStartingEncounter] = useState(false)
  const [startedEncounter, setStartedEncounter] = useState<Encounter | null>(
    null,
  )

  const load = useCallback(async () => {
    if (!id || !canView) return
    setLoading(true)
    setError(null)
    try {
      setAppointment(await getAppointment(id))
    } catch (err) {
      setError(
        err instanceof ApiError
          ? err.detail
          : 'Could not load the appointment.',
      )
    } finally {
      setLoading(false)
    }
  }, [id, canView])

  useEffect(() => {
    void load()
  }, [load])

  useEffect(() => {
    if (!appointment) return
    setRescheduleDate(karachiDateString(appointment.scheduled_start))
    setRescheduleTime(karachiTimeString(appointment.scheduled_start))
    setRescheduleDuration(String(appointment.duration_minutes))
    setRescheduleNotes(appointment.notes)
  }, [appointment])

  async function runAction(
    label: string,
    action: () => Promise<Appointment>,
  ) {
    if (!appointment) return
    setActionError(null)
    setError(null)
    setActing(true)
    try {
      const updated = await action()
      setAppointment(updated)
      setNotice(label)
    } catch (err) {
      setActionError(
        err instanceof ApiError ? err.detail : 'Could not update the appointment.',
      )
    } finally {
      setActing(false)
    }
  }

  async function handleCheckIn() {
    if (!appointment) return
    await runAction('Patient checked in.', () =>
      checkInAppointment(appointment.id),
    )
  }

  async function handleComplete() {
    if (!appointment) return
    await runAction('Appointment completed.', () =>
      completeAppointment(appointment.id),
    )
  }

  async function handleCancel() {
    if (!appointment) return
    setCancelError(null)
    if (cancelReason.trim() === '') {
      setCancelError('A reason is required to cancel.')
      return
    }
    await runAction('Appointment cancelled.', () =>
      cancelAppointment(appointment.id, { reason: cancelReason.trim() }),
    )
    setCancelReason('')
  }

  async function handleNoShow() {
    if (!appointment) return
    setNoShowError(null)
    if (noShowReason.trim() === '') {
      setNoShowError('A reason is required to mark no-show.')
      return
    }
    await runAction('Appointment marked no-show.', () =>
      noShowAppointment(appointment.id, { reason: noShowReason.trim() }),
    )
    setNoShowReason('')
  }

  async function handleReschedule(event: FormEvent) {
    event.preventDefault()
    if (!appointment) return
    setRescheduleErrors(undefined)
    setActionError(null)
    const changes: {
      scheduled_start?: string
      duration_minutes?: number
      notes?: string
    } = {}
    const nextStart = karachiDateTimeToIso(rescheduleDate, rescheduleTime)
    if (nextStart !== appointment.scheduled_start) {
      changes.scheduled_start = nextStart
    }
    if (Number(rescheduleDuration) !== appointment.duration_minutes) {
      changes.duration_minutes = Number(rescheduleDuration)
    }
    if (rescheduleNotes.trim() !== appointment.notes) {
      changes.notes = rescheduleNotes.trim()
    }
    if (Object.keys(changes).length === 0) {
      setNotice('No changes to save.')
      return
    }
    setRescheduling(true)
    try {
      const updated = await rescheduleAppointment(appointment.id, changes)
      setAppointment(updated)
      setNotice('Appointment rescheduled.')
    } catch (err) {
      if (err instanceof ApiError && err.fieldErrors) {
        setRescheduleErrors(err.fieldErrors)
      } else {
        setActionError(
          err instanceof ApiError
            ? err.detail
            : 'Could not reschedule the appointment.',
        )
      }
    } finally {
      setRescheduling(false)
    }
  }

  /** Start an encounter from this arrived appointment (Spec 005 US1-1,
   * E-01). Doctor only; the backend refuses a non-Arrived appointment
   * or a second open draft for the patient, and the error is shown
   * inline. */
  async function handleStartEncounter(event: FormEvent) {
    event.preventDefault()
    if (!appointment) return
    setEncounterError(null)
    if (encounterReason.trim() === '') {
      setEncounterError('Enter a reason for visit.')
      return
    }
    setStartingEncounter(true)
    try {
      const created = await startEncounter({
        patient: appointment.patient.id,
        appointment: appointment.id,
        reason_for_visit: encounterReason.trim(),
      })
      setStartedEncounter(created)
      setEncounterReason('')
    } catch (err) {
      if (err instanceof ApiError && err.fieldErrors) {
        setEncounterError(
          Object.entries(err.fieldErrors)
            .map(([key, messages]) => `${key}: ${messages.join(' ')}`)
            .join(' '),
        )
      } else {
        setEncounterError(
          err instanceof ApiError
            ? err.detail
            : 'Could not start the encounter.',
        )
      }
    } finally {
      setStartingEncounter(false)
    }
  }

  if (!canView) {
    return (
      <div>
        <h1 className="text-2xl font-semibold">Appointment</h1>
        <p className="mt-4 text-sm text-muted-foreground">
          Your role has no appointment access in v1.
        </p>
      </div>
    )
  }

  if (loading) {
    return <p className="text-sm text-muted-foreground">Loading…</p>
  }

  if (error && !appointment) {
    return (
      <div>
        <h1 className="text-2xl font-semibold">Appointment</h1>
        <p role="alert" className="mt-4 text-sm text-destructive">
          {error}
        </p>
      </div>
    )
  }

  if (!appointment) return null

  const isScheduled = appointment.status === 'Scheduled'
  const isArrived = appointment.status === 'Arrived'
  const terminal = isTerminalStatus(appointment.status)
  const checkInOpen = isCheckInWindowOpen(appointment.scheduled_start)

  return (
    <div>
      <p className="text-sm text-muted-foreground">
        <Link
          to="/appointments"
          className="text-primary underline underline-offset-4"
        >
          ← Appointments
        </Link>
      </p>
      <h1 className="mt-2 text-2xl font-semibold">
        {appointment.patient.full_name}
      </h1>
      <p className="mt-1 text-sm text-muted-foreground">
        MRN <span className="font-medium">{appointment.patient.mrn}</span>{' '}
        ·{' '}
        {formatAppointmentDateTime(appointment.scheduled_start)} · Status{' '}
        <span>{appointment.status}</span>
      </p>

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
      {actionError && (
        <p role="alert" className="mt-4 text-sm text-destructive">
          {actionError}
        </p>
      )}

      <section aria-label="Appointment details" className="mt-4">
        <dl className="grid max-w-2xl grid-cols-1 gap-x-8 gap-y-2 text-sm sm:grid-cols-2">
          <div>
            <dt className="font-medium">Patient</dt>
            <dd>
              <Link
                to={`/patients/${appointment.patient.id}`}
                className="text-primary underline underline-offset-4"
              >
                {appointment.patient.full_name} ({appointment.patient.mrn})
              </Link>
            </dd>
          </div>
          <div>
            <dt className="font-medium">Provider</dt>
            <dd>
              {appointment.provider.full_name} ({appointment.provider.staff_id})
            </dd>
          </div>
          <div>
            <dt className="font-medium">Department</dt>
            <dd>{appointment.department.name}</dd>
          </div>
          <div>
            <dt className="font-medium">Visit type</dt>
            <dd>{appointment.visit_type.name}</dd>
          </div>
          <div>
            <dt className="font-medium">Time</dt>
            <dd>
              {formatAppointmentTime(appointment.scheduled_start)} –{' '}
              {formatAppointmentTime(appointment.scheduled_end)} (
              {appointment.duration_minutes} minutes)
            </dd>
          </div>
          <div>
            <dt className="font-medium">Notes</dt>
            <dd>{appointment.notes || '—'}</dd>
          </div>
          {appointment.arrived_at && (
            <div>
              <dt className="font-medium">Arrived at</dt>
              <dd>{formatAppointmentDateTime(appointment.arrived_at)}</dd>
            </div>
          )}
          {appointment.status_reason && (
            <div>
              <dt className="font-medium">Status reason</dt>
              <dd>{appointment.status_reason}</dd>
            </div>
          )}
          <div>
            <dt className="font-medium">Booked by</dt>
            <dd>
              {appointment.created_by ?? '—'} ·{' '}
              {new Date(appointment.created_at).toLocaleString()}
            </dd>
          </div>
        </dl>
      </section>

      {canStartEncounter && isArrived && (
        <form
          aria-label="Start encounter"
          onSubmit={handleStartEncounter}
          className="mt-6 flex max-w-md flex-col gap-4 rounded-md border p-4"
        >
          <h2 className="text-lg font-semibold">Start encounter</h2>
          <p className="-mt-2 text-sm text-muted-foreground">
            Start the visit record for this arrived patient. Finalising
            the encounter does not complete the appointment.
          </p>
          <label className="flex flex-col gap-1 text-sm font-medium">
            Reason for visit
            <input
              type="text"
              value={encounterReason}
              onChange={(event) => setEncounterReason(event.target.value)}
              className={inputClassName}
              placeholder="Why is the patient here?"
            />
          </label>
          {encounterError && (
            <p role="alert" className="text-sm text-destructive">
              {encounterError}
            </p>
          )}
          <div className="flex gap-2">
            <Button type="submit" disabled={startingEncounter}>
              Start encounter
            </Button>
          </div>
        </form>
      )}

      {startedEncounter && (
        <section
          aria-label="Encounter started"
          className="mt-4 rounded-md border p-4"
        >
          <h2 className="text-lg font-semibold">Encounter started.</h2>
          <p className="mt-1 text-sm">
            {startedEncounter.patient.full_name} (
            {startedEncounter.patient.mrn}) — draft encounter.
          </p>
          <div className="mt-3 flex gap-2">
            <Button asChild>
              <Link to={`/encounters/${startedEncounter.id}`}>
                Open encounter
              </Link>
            </Button>
            <Button
              type="button"
              variant="outline"
              onClick={() => setStartedEncounter(null)}
            >
              Dismiss
            </Button>
          </div>
        </section>
      )}

      {canWrite && isScheduled && (
        <form
          aria-label="Reschedule appointment"
          onSubmit={handleReschedule}
          className="mt-6 flex max-w-md flex-col gap-4 rounded-md border p-4"
        >
          <h2 className="text-lg font-semibold">Reschedule appointment</h2>
          <label className="flex flex-col gap-1 text-sm font-medium">
            New date
            <input
              type="date"
              value={rescheduleDate}
              onChange={(event) => setRescheduleDate(event.target.value)}
              className={inputClassName}
            />
            <FieldError
              message={firstError(rescheduleErrors, 'scheduled_start')}
            />
          </label>
          <label className="flex flex-col gap-1 text-sm font-medium">
            New time
            <select
              value={rescheduleTime}
              onChange={(event) => setRescheduleTime(event.target.value)}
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
              value={rescheduleDuration}
              onChange={(event) => setRescheduleDuration(event.target.value)}
              className={inputClassName}
            >
              {DURATION_OPTIONS.map((minutes) => (
                <option key={minutes} value={minutes}>
                  {minutes} minutes
                </option>
              ))}
            </select>
            <FieldError
              message={firstError(rescheduleErrors, 'duration_minutes')}
            />
          </label>
          <label className="flex flex-col gap-1 text-sm font-medium">
            Notes
            <input
              type="text"
              value={rescheduleNotes}
              onChange={(event) => setRescheduleNotes(event.target.value)}
              className={inputClassName}
            />
            <FieldError message={firstError(rescheduleErrors, 'notes')} />
          </label>
          <div className="flex gap-2">
            <Button type="submit" disabled={rescheduling}>
              Reschedule appointment
            </Button>
          </div>
        </form>
      )}

      {!terminal && (
        <section aria-label="Status actions" className="mt-6 flex max-w-md flex-col gap-4 rounded-md border p-4">
          <h2 className="text-lg font-semibold">Status actions</h2>

          {canWrite && isScheduled && (
            <div className="flex flex-col gap-1">
              <Button
                type="button"
                disabled={acting || !checkInOpen}
                onClick={() => void handleCheckIn()}
              >
                Check in
              </Button>
              {!checkInOpen && (
                <p className="text-sm text-muted-foreground">
                  Check-in opens 30 minutes before the appointment time.
                </p>
              )}
            </div>
          )}

          {canComplete && isArrived && (
            <Button
              type="button"
              disabled={acting}
              onClick={() => void handleComplete()}
            >
              Mark completed
            </Button>
          )}

          {canWrite && (isScheduled || isArrived) && (
            <div className="flex flex-col gap-1">
              <label
                htmlFor="cancel-reason"
                className="text-sm font-medium"
              >
                Reason for cancellation
              </label>
              <textarea
                id="cancel-reason"
                value={cancelReason}
                onChange={(event) => setCancelReason(event.target.value)}
                className="min-h-16 rounded-md border border-input bg-background px-3 py-2 text-sm outline-none focus-visible:ring-1 focus-visible:ring-ring"
              />
              {cancelError && (
                <p role="alert" className="text-sm text-destructive">
                  {cancelError}
                </p>
              )}
              <Button
                type="button"
                variant="outline"
                disabled={acting}
                onClick={() => void handleCancel()}
              >
                Cancel appointment
              </Button>
            </div>
          )}

          {canWrite && isScheduled && (
            <div className="flex flex-col gap-1">
              <label htmlFor="no-show-reason" className="text-sm font-medium">
                Reason for no-show
              </label>
              <textarea
                id="no-show-reason"
                value={noShowReason}
                onChange={(event) => setNoShowReason(event.target.value)}
                className="min-h-16 rounded-md border border-input bg-background px-3 py-2 text-sm outline-none focus-visible:ring-1 focus-visible:ring-ring"
              />
              {noShowError && (
                <p role="alert" className="text-sm text-destructive">
                  {noShowError}
                </p>
              )}
              <Button
                type="button"
                variant="outline"
                disabled={acting}
                onClick={() => void handleNoShow()}
              >
                Mark no-show
              </Button>
            </div>
          )}
        </section>
      )}
    </div>
  )
}
