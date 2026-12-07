import { describe, expect, it, vi, beforeEach } from 'vitest'
import {
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import AppointmentDetailPage from '@/pages/AppointmentDetailPage'
import { ApiError } from '@/lib/api'
import {
  cancelAppointment,
  checkInAppointment,
  completeAppointment,
  getAppointment,
  karachiDateString,
  karachiTimeString,
  noShowAppointment,
  rescheduleAppointment,
  type Appointment,
} from '@/lib/appointments'
import { startEncounter } from '@/lib/encounters'
import type { SessionUser } from '@/context/AuthContext'

vi.mock('@/lib/encounters', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/encounters')>()
  return { ...original, startEncounter: vi.fn() }
})

vi.mock('@/lib/appointments', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/appointments')>()
  return {
    ...original,
    getAppointment: vi.fn(),
    rescheduleAppointment: vi.fn(),
    checkInAppointment: vi.fn(),
    completeAppointment: vi.fn(),
    cancelAppointment: vi.fn(),
    noShowAppointment: vi.fn(),
  }
})

const receptionistUser: SessionUser = {
  id: 1,
  username: 'receptionist1',
  first_name: 'Receptionist',
  last_name: '',
  role: 'receptionist',
  must_change_password: false,
}

const doctorUser: SessionUser = {
  ...receptionistUser,
  id: 2,
  username: 'doctor1',
  role: 'doctor',
}

const nurseUser: SessionUser = {
  ...receptionistUser,
  id: 3,
  username: 'nurse1',
  role: 'nurse',
}

const billingUser: SessionUser = {
  ...receptionistUser,
  id: 4,
  username: 'billing1',
  role: 'billing',
}

let currentUser: SessionUser | null = receptionistUser

vi.mock('@/context/AuthContext', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('@/context/AuthContext')>()
  return {
    ...original,
    useAuth: () => ({
      user: currentUser,
      loading: false,
      login: vi.fn(),
      logout: vi.fn(),
      changePassword: vi.fn(),
    }),
  }
})

/** The next :00/:30 slot after now — a real appointment start (D-14),
 * always within 30 minutes, so inside the check-in window (D-11). */
function nextSlotStart(): Date {
  const d = new Date()
  d.setSeconds(0, 0)
  if (d.getMinutes() < 30) d.setMinutes(30)
  else {
    d.setMinutes(0)
    d.setHours(d.getHours() + 1)
  }
  return d
}

/** An appointment starting at the next slot — inside the ±30 min
 * check-in window (D-11). */
function appointmentSoon(): Appointment {
  const start = nextSlotStart()
  const end = new Date(start.getTime() + 30 * 60 * 1000)
  return {
    id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    patient: {
      id: '11111111-1111-1111-1111-111111111111',
      mrn: 'MC-2026-000001',
      full_name: 'Ahmed Raza',
    },
    provider: { id: 5, staff_id: 'STF-2026-0001', full_name: 'Dr Sara Khan' },
    department: { id: 2, code: 'OPD', name: 'Outpatient' },
    visit_type: { id: 3, name: 'Follow-up' },
    scheduled_start: start.toISOString(),
    scheduled_end: end.toISOString(),
    duration_minutes: 30,
    status: 'Scheduled',
    status_reason: null,
    notes: 'First visit',
    arrived_at: null,
    created_by: 'receptionist1',
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
  }
}

/** An appointment starting 2 hours after the next slot — outside the
 * check-in window. */
function appointmentLater() {
  const appt = appointmentSoon()
  const start = new Date(
    new Date(appt.scheduled_start).getTime() + 2 * 60 * 60 * 1000,
  )
  const end = new Date(start.getTime() + 30 * 60 * 1000)
  return { ...appt, scheduled_start: start.toISOString(), scheduled_end: end.toISOString() }
}

function renderDetail() {
  return render(
    <MemoryRouter initialEntries={['/appointments/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa']}>
      <Routes>
        <Route
          path="/appointments/:id"
          element={<AppointmentDetailPage />}
        />
      </Routes>
    </MemoryRouter>,
  )
}

beforeEach(() => {
  vi.mocked(getAppointment).mockReset()
  vi.mocked(rescheduleAppointment).mockReset()
  vi.mocked(checkInAppointment).mockReset()
  vi.mocked(completeAppointment).mockReset()
  vi.mocked(cancelAppointment).mockReset()
  vi.mocked(noShowAppointment).mockReset()
  vi.mocked(startEncounter).mockReset()
  currentUser = receptionistUser
})

describe('AppointmentDetailPage — detail (FR-016)', () => {
  it('shows the appointment details, patient name + MRN only', async () => {
    vi.mocked(getAppointment).mockResolvedValue(appointmentSoon())
    renderDetail()
    await waitFor(() =>
      expect(screen.getByText('Ahmed Raza')).toBeInTheDocument(),
    )
    expect(screen.getByText('MC-2026-000001')).toBeInTheDocument()
    expect(
      screen.getByText('Dr Sara Khan (STF-2026-0001)'),
    ).toBeInTheDocument()
    expect(screen.getByText('Follow-up')).toBeInTheDocument()
    expect(screen.getByText('Outpatient')).toBeInTheDocument()
    expect(screen.getByText('Scheduled')).toBeInTheDocument()
    expect(screen.getByText('First visit')).toBeInTheDocument()
    expect(screen.queryByText(/35202/)).not.toBeInTheDocument()
  })

  it('shows the arrived-at time on an Arrived appointment (US2-1)', async () => {
    // The check-in timestamp is part of the detail (FR-008); no test
    // asserted the row renders until this review probe.
    const appt = {
      ...appointmentSoon(),
      status: 'Arrived' as const,
      arrived_at: '2026-12-02T05:30:00Z',
    }
    vi.mocked(getAppointment).mockResolvedValue(appt)
    renderDetail()
    await waitFor(() =>
      expect(screen.getByText('Arrived at')).toBeInTheDocument(),
    )
  })

  it('shows a load failure', async () => {
    vi.mocked(getAppointment).mockRejectedValue(
      new ApiError(404, 'Appointment not found.'),
    )
    renderDetail()
    await waitFor(() =>
      expect(
        screen.getByText('Appointment not found.'),
      ).toBeInTheDocument(),
    )
  })
})

describe('AppointmentDetailPage — status actions (US2, US4, US6)', () => {
  it('checks in a Scheduled appointment inside the window', async () => {
    const user = userEvent.setup()
    const appt = appointmentSoon()
    vi.mocked(getAppointment).mockResolvedValue(appt)
    vi.mocked(checkInAppointment).mockResolvedValue({
      ...appt,
      status: 'Arrived',
      arrived_at: new Date().toISOString(),
    })
    renderDetail()
    await waitFor(() =>
      expect(screen.getByText('Ahmed Raza')).toBeInTheDocument(),
    )
    await user.click(screen.getByRole('button', { name: 'Check in' }))
    await waitFor(() =>
      expect(vi.mocked(checkInAppointment)).toHaveBeenCalledWith(appt.id),
    )
    await waitFor(() =>
      expect(screen.getByText('Patient checked in.')).toBeInTheDocument(),
    )
  })

  it('the reschedule form closes when the appointment is checked in (M5-T06)', async () => {
    const user = userEvent.setup()
    const appt = appointmentSoon()
    vi.mocked(getAppointment).mockResolvedValue(appt)
    vi.mocked(checkInAppointment).mockResolvedValue({
      ...appt,
      status: 'Arrived',
      arrived_at: new Date().toISOString(),
    })
    renderDetail()
    await waitFor(() =>
      expect(screen.getByText('Ahmed Raza')).toBeInTheDocument(),
    )
    await waitFor(() =>
      expect(
        (screen.getByLabelText('Duration') as HTMLSelectElement).value,
      ).toBe('30'),
    )
    expect(screen.getByLabelText('New date')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Check in' }))
    await waitFor(() =>
      expect(screen.getByText('Patient checked in.')).toBeInTheDocument(),
    )
    // M5-T06 verdict: this page has the same form-sync-effect shape
    // as the EncounterDetailPage bug fixed in M5-T05, but it is NOT
    // a live bug here — the reschedule form renders only for a
    // Scheduled appointment, so every setAppointment path that
    // changes the object either saves the reschedule itself (values
    // already equal) or moves the appointment out of Scheduled and
    // unmounts the form. There is no flow that wipes a usable draft.
    expect(screen.queryByLabelText('New date')).not.toBeInTheDocument()
  })

  it('disables check-in outside the window, with an explanation', async () => {
    vi.mocked(getAppointment).mockResolvedValue(appointmentLater())
    renderDetail()
    await waitFor(() =>
      expect(screen.getByText('Ahmed Raza')).toBeInTheDocument(),
    )
    const button = screen.getByRole('button', { name: 'Check in' })
    expect(button).toBeDisabled()
    expect(
      screen.getByText(
        'Check-in opens 30 minutes before the appointment time.',
      ),
    ).toBeInTheDocument()
    expect(vi.mocked(checkInAppointment)).not.toHaveBeenCalled()
  })

  it('cancels with a mandatory reason (US4-1/US4-2)', async () => {
    const user = userEvent.setup()
    const appt = appointmentSoon()
    vi.mocked(getAppointment).mockResolvedValue(appt)
    vi.mocked(cancelAppointment).mockResolvedValue({
      ...appt,
      status: 'Cancelled',
      status_reason: 'Patient called off',
    })
    renderDetail()
    await waitFor(() =>
      expect(screen.getByText('Ahmed Raza')).toBeInTheDocument(),
    )
    await user.click(screen.getByRole('button', { name: 'Cancel appointment' }))
    await waitFor(() =>
      expect(
        screen.getByText('A reason is required to cancel.'),
      ).toBeInTheDocument(),
    )
    expect(vi.mocked(cancelAppointment)).not.toHaveBeenCalled()
    await user.type(
      screen.getByLabelText('Reason for cancellation'),
      'Patient called off',
    )
    await user.click(screen.getByRole('button', { name: 'Cancel appointment' }))
    await waitFor(() =>
      expect(vi.mocked(cancelAppointment)).toHaveBeenCalledWith(appt.id, {
        reason: 'Patient called off',
      }),
    )
  })

  it('marks a Scheduled appointment No-show with a reason (US6-2)', async () => {
    const user = userEvent.setup()
    const appt = appointmentSoon()
    vi.mocked(getAppointment).mockResolvedValue(appt)
    vi.mocked(noShowAppointment).mockResolvedValue({
      ...appt,
      status: 'No-show',
      status_reason: 'Did not arrive',
    })
    renderDetail()
    await waitFor(() =>
      expect(screen.getByText('Ahmed Raza')).toBeInTheDocument(),
    )
    await user.type(
      screen.getByLabelText('Reason for no-show'),
      'Did not arrive',
    )
    await user.click(screen.getByRole('button', { name: 'Mark no-show' }))
    await waitFor(() =>
      expect(vi.mocked(noShowAppointment)).toHaveBeenCalledWith(appt.id, {
        reason: 'Did not arrive',
      }),
    )
  })

  it('completes an Arrived appointment (US6-1)', async () => {
    const user = userEvent.setup()
    const appt = { ...appointmentSoon(), status: 'Arrived' as const, arrived_at: new Date().toISOString() }
    vi.mocked(getAppointment).mockResolvedValue(appt)
    vi.mocked(completeAppointment).mockResolvedValue({
      ...appt,
      status: 'Completed',
    })
    renderDetail()
    await waitFor(() =>
      expect(screen.getByText('Ahmed Raza')).toBeInTheDocument(),
    )
    await user.click(screen.getByRole('button', { name: 'Mark completed' }))
    await waitFor(() =>
      expect(vi.mocked(completeAppointment)).toHaveBeenCalledWith(appt.id),
    )
    await waitFor(() =>
      expect(
        screen.getByText('Appointment completed.'),
      ).toBeInTheDocument(),
    )
  })

  it('shows no actions on a terminal appointment, with the reason', async () => {
    const appt = {
      ...appointmentSoon(),
      status: 'Cancelled' as const,
      status_reason: 'Patient called off',
    }
    vi.mocked(getAppointment).mockResolvedValue(appt)
    renderDetail()
    await waitFor(() =>
      expect(screen.getByText('Ahmed Raza')).toBeInTheDocument(),
    )
    expect(
      screen.queryByRole('button', { name: 'Check in' }),
    ).not.toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'Mark completed' }),
    ).not.toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'Cancel appointment' }),
    ).not.toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'Mark no-show' }),
    ).not.toBeInTheDocument()
    expect(screen.getByText('Patient called off')).toBeInTheDocument()
  })

  it('shows a backend error when an action is refused', async () => {
    const user = userEvent.setup()
    const appt = appointmentSoon()
    vi.mocked(getAppointment).mockResolvedValue(appt)
    vi.mocked(checkInAppointment).mockRejectedValue(
      new ApiError(
        400,
        'Check-in is only allowed from 30 minutes before to 30 minutes after the appointment start.',
      ),
    )
    renderDetail()
    await waitFor(() =>
      expect(screen.getByText('Ahmed Raza')).toBeInTheDocument(),
    )
    await user.click(screen.getByRole('button', { name: 'Check in' }))
    await waitFor(() =>
      expect(
        screen.getByText(
          'Check-in is only allowed from 30 minutes before to 30 minutes after the appointment start.',
        ),
      ).toBeInTheDocument(),
    )
  })
})

describe('AppointmentDetailPage — reschedule (US3, FR-006)', () => {
  /** The reschedule target: one hour after the fixture appointment's
   * start. The fixture starts at the next :00/:30 slot after now, so a
   * hard-coded target (e.g. 10:00 on 2026-12-03) silently equals the
   * fixture's own start whenever the next slot IS 10:00 — the diff is
   * then empty and the component never calls the API. Deriving the
   * target from the fixture keeps these tests time-independent. */
  function rescheduleTarget(appt: Appointment): Date {
    return new Date(
      new Date(appt.scheduled_start).getTime() + 60 * 60 * 1000,
    )
  }

  it('reschedules a Scheduled appointment and keeps its identity', async () => {
    const user = userEvent.setup()
    const appt = appointmentSoon()
    const target = rescheduleTarget(appt)
    vi.mocked(getAppointment).mockResolvedValue(appt)
    vi.mocked(rescheduleAppointment).mockResolvedValue({
      ...appt,
      scheduled_start: '2026-12-03T05:00:00Z',
      scheduled_end: '2026-12-03T05:30:00Z',
    })
    renderDetail()
    await waitFor(() =>
      expect(screen.getByText('Ahmed Raza')).toBeInTheDocument(),
    )
    // The form fields load after the appointment does — wait for them
    // to be populated before asserting (PR #17 flake lesson).
    await waitFor(() =>
      expect(
        (screen.getByLabelText('Duration') as HTMLSelectElement).value,
      ).toBe('30'),
    )
    fireEvent.change(screen.getByLabelText('New date'), {
      target: { value: karachiDateString(target.toISOString()) },
    })
    await user.selectOptions(
      screen.getByLabelText('New time'),
      karachiTimeString(target.toISOString()),
    )
    await user.click(
      screen.getByRole('button', { name: 'Reschedule appointment' }),
    )
    await waitFor(() =>
      expect(vi.mocked(rescheduleAppointment)).toHaveBeenCalledWith(
        appt.id,
        {
          scheduled_start: target.toISOString(),
        },
      ),
    )
    await waitFor(() =>
      expect(
        screen.getByText('Appointment rescheduled.'),
      ).toBeInTheDocument(),
    )
  })

  it('reschedules with a changed duration and sends it in the diff', async () => {
    const user = userEvent.setup()
    const appt = appointmentSoon()
    const target = rescheduleTarget(appt)
    vi.mocked(getAppointment).mockResolvedValue(appt)
    vi.mocked(rescheduleAppointment).mockResolvedValue({
      ...appt,
      scheduled_start: '2026-12-03T05:00:00Z',
      scheduled_end: '2026-12-03T06:00:00Z',
      duration_minutes: 60,
    })
    renderDetail()
    await waitFor(() =>
      expect(screen.getByText('Ahmed Raza')).toBeInTheDocument(),
    )
    await waitFor(() =>
      expect(
        (screen.getByLabelText('Duration') as HTMLSelectElement).value,
      ).toBe('30'),
    )
    fireEvent.change(screen.getByLabelText('New date'), {
      target: { value: karachiDateString(target.toISOString()) },
    })
    await user.selectOptions(
      screen.getByLabelText('New time'),
      karachiTimeString(target.toISOString()),
    )
    await user.selectOptions(screen.getByLabelText('Duration'), '60')
    await user.click(
      screen.getByRole('button', { name: 'Reschedule appointment' }),
    )
    await waitFor(() =>
      expect(vi.mocked(rescheduleAppointment)).toHaveBeenCalledWith(
        appt.id,
        {
          scheduled_start: target.toISOString(),
          duration_minutes: 60,
        },
      ),
    )
  })

  it('shows the backend conflict error on a failed reschedule (US3-2)', async () => {
    const user = userEvent.setup()
    const appt = appointmentSoon()
    const target = rescheduleTarget(appt)
    vi.mocked(getAppointment).mockResolvedValue(appt)
    vi.mocked(rescheduleAppointment).mockRejectedValue(
      new ApiError(400, 'scheduled_start: Scheduling conflict: this provider already has an appointment overlapping this time (MC-2026-000002, 10:00–10:30).', {
        scheduled_start: [
          'Scheduling conflict: this provider already has an appointment overlapping this time (MC-2026-000002, 10:00–10:30).',
        ],
      }),
    )
    renderDetail()
    await waitFor(() =>
      expect(screen.getByText('Ahmed Raza')).toBeInTheDocument(),
    )
    await waitFor(() =>
      expect(
        (screen.getByLabelText('Duration') as HTMLSelectElement).value,
      ).toBe('30'),
    )
    fireEvent.change(screen.getByLabelText('New date'), {
      target: { value: karachiDateString(target.toISOString()) },
    })
    await user.selectOptions(
      screen.getByLabelText('New time'),
      karachiTimeString(target.toISOString()),
    )
    await user.click(
      screen.getByRole('button', { name: 'Reschedule appointment' }),
    )
    await waitFor(() =>
      expect(
        screen.getByText(
          'Scheduling conflict: this provider already has an appointment overlapping this time (MC-2026-000002, 10:00–10:30).',
        ),
      ).toBeInTheDocument(),
    )
  })

  it('offers no reschedule form on an Arrived appointment (US3-4)', async () => {
    const appt = { ...appointmentSoon(), status: 'Arrived' as const }
    vi.mocked(getAppointment).mockResolvedValue(appt)
    renderDetail()
    await waitFor(() =>
      expect(screen.getByText('Ahmed Raza')).toBeInTheDocument(),
    )
    expect(
      screen.queryByRole('form', { name: 'Reschedule appointment' }),
    ).not.toBeInTheDocument()
  })

  it('offers no reschedule form on a terminal appointment (US3-4)', async () => {
    const appt = {
      ...appointmentSoon(),
      status: 'Cancelled' as const,
      status_reason: 'Patient called off',
    }
    vi.mocked(getAppointment).mockResolvedValue(appt)
    renderDetail()
    await waitFor(() =>
      expect(screen.getByText('Ahmed Raza')).toBeInTheDocument(),
    )
    expect(
      screen.queryByRole('form', { name: 'Reschedule appointment' }),
    ).not.toBeInTheDocument()
  })
})

describe('AppointmentDetailPage — role gates (Spec 004 permissions table)', () => {
  it('Doctor on a Scheduled appointment sees no action buttons or reschedule form', async () => {
    currentUser = doctorUser
    vi.mocked(getAppointment).mockResolvedValue(appointmentSoon())
    renderDetail()
    await waitFor(() =>
      expect(screen.getByText('Ahmed Raza')).toBeInTheDocument(),
    )
    expect(
      screen.queryByRole('button', { name: 'Check in' }),
    ).not.toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'Cancel appointment' }),
    ).not.toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'Mark no-show' }),
    ).not.toBeInTheDocument()
    expect(
      screen.queryByRole('form', { name: 'Reschedule appointment' }),
    ).not.toBeInTheDocument()
  })

  it('Doctor on an Arrived appointment can mark it Completed', async () => {
    const user = userEvent.setup()
    currentUser = doctorUser
    const appt = { ...appointmentSoon(), status: 'Arrived' as const, arrived_at: new Date().toISOString() }
    vi.mocked(getAppointment).mockResolvedValue(appt)
    vi.mocked(completeAppointment).mockResolvedValue({
      ...appt,
      status: 'Completed',
    })
    renderDetail()
    await waitFor(() =>
      expect(screen.getByText('Ahmed Raza')).toBeInTheDocument(),
    )
    expect(
      screen.queryByRole('button', { name: 'Check in' }),
    ).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Mark completed' }))
    await waitFor(() =>
      expect(vi.mocked(completeAppointment)).toHaveBeenCalledWith(appt.id),
    )
  })

  it('Nurse sees the detail read-only', async () => {
    currentUser = nurseUser
    vi.mocked(getAppointment).mockResolvedValue(appointmentSoon())
    renderDetail()
    await waitFor(() =>
      expect(screen.getByText('Ahmed Raza')).toBeInTheDocument(),
    )
    expect(
      screen.queryByRole('button', { name: 'Check in' }),
    ).not.toBeInTheDocument()
    expect(
      screen.queryByRole('form', { name: 'Reschedule appointment' }),
    ).not.toBeInTheDocument()
  })

  it('Billing has no appointment access in v1 and no API call is made', async () => {
    currentUser = billingUser
    renderDetail()
    await waitFor(() =>
      expect(
        screen.getByText('Your role has no appointment access in v1.'),
      ).toBeInTheDocument(),
    )
    expect(vi.mocked(getAppointment)).not.toHaveBeenCalled()
  })
})

describe('AppointmentDetailPage — start encounter (Spec 005 US1-1)', () => {
  /** An arrived appointment (derived from the clock, like the other
   * fixtures — never a hard-coded date). */
  function arrivedAppointment(): Appointment {
    const appt = appointmentSoon()
    return {
      ...appt,
      status: 'Arrived',
      arrived_at: new Date().toISOString(),
    }
  }

  const createdEncounter = {
    id: 'cccccccc-cccc-cccc-cccc-cccccccccccc',
    patient: {
      id: '11111111-1111-1111-1111-111111111111',
      mrn: 'MC-2026-000001',
      full_name: 'Ahmed Raza',
    },
    appointment: {
      id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      scheduled_start: arrivedAppointment().scheduled_start,
      status: 'Arrived',
    },
    clinician: { id: 2, username: 'doctor1', full_name: 'Dr Sara Khan' },
    encounter_datetime: new Date().toISOString(),
    reason_for_visit: 'Fever for three days',
    status: 'Draft' as const,
    notes: null,
    diagnoses: [],
    corrections: [],
    finalised_by: null,
    finalised_at: null,
    created_by: 'doctor1',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  }

  it('a Doctor starts an encounter from an arrived appointment', async () => {
    currentUser = doctorUser
    vi.mocked(getAppointment).mockResolvedValue(arrivedAppointment())
    vi.mocked(startEncounter).mockResolvedValue(createdEncounter)
    renderDetail()
    await waitFor(() => {
      expect(screen.getByText('Ahmed Raza')).toBeInTheDocument()
    })
    const user = userEvent.setup()
    await user.type(
      screen.getByLabelText('Reason for visit'),
      'Fever for three days',
    )
    await user.click(
      screen.getByRole('button', { name: 'Start encounter' }),
    )
    await waitFor(() => {
      expect(vi.mocked(startEncounter)).toHaveBeenCalledWith({
        patient: '11111111-1111-1111-1111-111111111111',
        appointment: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
        reason_for_visit: 'Fever for three days',
      })
    })
    expect(screen.getByText('Encounter started.')).toBeInTheDocument()
    expect(
      screen.getByRole('link', { name: 'Open encounter' }),
    ).toHaveAttribute(
      'href',
      '/encounters/cccccccc-cccc-cccc-cccc-cccccccccccc',
    )
  })

  it('shows the refusal inline when the backend refuses the start (US1-5)', async () => {
    currentUser = doctorUser
    vi.mocked(getAppointment).mockResolvedValue(arrivedAppointment())
    vi.mocked(startEncounter).mockRejectedValue(
      new ApiError(
        400,
        'patient: An open (Draft) encounter already exists for this patient.',
        {
          patient: [
            'An open (Draft) encounter already exists for this patient.',
          ],
        },
      ),
    )
    renderDetail()
    await waitFor(() => {
      expect(screen.getByText('Ahmed Raza')).toBeInTheDocument()
    })
    const user = userEvent.setup()
    await user.type(
      screen.getByLabelText('Reason for visit'),
      'Fever for three days',
    )
    await user.click(
      screen.getByRole('button', { name: 'Start encounter' }),
    )
    await waitFor(() => {
      expect(
        screen.getByText(
          /An open \(Draft\) encounter already exists for this patient/,
        ),
      ).toBeInTheDocument()
    })
    expect(screen.queryByText('Encounter started.')).not.toBeInTheDocument()
  })

  it('shows no start form on a Scheduled appointment or for a Receptionist', async () => {
    currentUser = doctorUser
    vi.mocked(getAppointment).mockResolvedValue(appointmentSoon())
    renderDetail()
    await waitFor(() => {
      expect(screen.getByText('Ahmed Raza')).toBeInTheDocument()
    })
    expect(
      screen.queryByRole('button', { name: 'Start encounter' }),
    ).not.toBeInTheDocument()

    currentUser = receptionistUser
    vi.mocked(getAppointment).mockResolvedValue(arrivedAppointment())
    renderDetail()
    await waitFor(() => {
      expect(screen.getAllByText('Ahmed Raza').length).toBeGreaterThan(0)
    })
    expect(
      screen.queryByRole('button', { name: 'Start encounter' }),
    ).not.toBeInTheDocument()
    expect(vi.mocked(startEncounter)).not.toHaveBeenCalled()
  })
})
