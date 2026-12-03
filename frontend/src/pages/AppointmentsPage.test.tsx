import { describe, expect, it, vi, beforeEach } from 'vitest'
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import AppointmentsPage from '@/pages/AppointmentsPage'
import { ApiError } from '@/lib/api'
import {
  createAppointment,
  listAppointments,
  localDateString,
  type Appointment,
} from '@/lib/appointments'
import { listPatients } from '@/lib/patients'
import {
  listAllDepartments,
  listAllStaff,
  listAllVisitTypes,
} from '@/lib/organization'
import type { SessionUser } from '@/context/AuthContext'

const navigateMock = vi.fn()

vi.mock('react-router-dom', async (importOriginal) => {
  const original = await importOriginal<typeof import('react-router-dom')>()
  return { ...original, useNavigate: () => navigateMock }
})

vi.mock('@/lib/appointments', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/appointments')>()
  return {
    ...original,
    listAppointments: vi.fn(),
    createAppointment: vi.fn(),
  }
})

vi.mock('@/lib/patients', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/patients')>()
  return { ...original, listPatients: vi.fn() }
})

vi.mock('@/lib/organization', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/organization')>()
  return {
    ...original,
    listAllDepartments: vi.fn(),
    listAllStaff: vi.fn(),
    listAllVisitTypes: vi.fn(),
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

const appointmentA: Appointment = {
  id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  patient: {
    id: '11111111-1111-1111-1111-111111111111',
    mrn: 'MC-2026-000001',
    full_name: 'Ahmed Raza',
  },
  provider: { id: 5, staff_id: 'STF-2026-0001', full_name: 'Dr Sara Khan' },
  department: { id: 2, code: 'OPD', name: 'Outpatient' },
  visit_type: { id: 3, name: 'Follow-up' },
  scheduled_start: '2026-12-02T05:00:00Z',
  scheduled_end: '2026-12-02T05:30:00Z',
  duration_minutes: 30,
  status: 'Scheduled',
  status_reason: null,
  notes: '',
  arrived_at: null,
  created_by: 'receptionist1',
  created_at: '2026-12-01T00:00:00Z',
  updated_at: '2026-12-01T00:00:00Z',
}

const appointmentB: Appointment = {
  ...appointmentA,
  id: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
  patient: {
    id: '22222222-2222-2222-2222-222222222222',
    mrn: 'MC-2026-000002',
    full_name: 'Bilal Ahmed',
  },
  scheduled_start: '2026-12-02T05:30:00Z',
  scheduled_end: '2026-12-02T06:00:00Z',
  status: 'Arrived',
  arrived_at: '2026-12-02T05:28:00Z',
}

function pageOf(results: unknown[], next: string | null = null) {
  return { count: results.length, next, previous: null, results }
}

function renderPage() {
  return render(
    <MemoryRouter>
      <AppointmentsPage />
    </MemoryRouter>,
  )
}

beforeEach(() => {
  vi.mocked(listAppointments).mockReset()
  vi.mocked(createAppointment).mockReset()
  vi.mocked(listPatients).mockReset()
  vi.mocked(listAllDepartments).mockReset()
  vi.mocked(listAllStaff).mockReset()
  vi.mocked(listAllVisitTypes).mockReset()
  navigateMock.mockReset()
  currentUser = receptionistUser
  vi.mocked(listAppointments).mockResolvedValue(
    pageOf([appointmentA, appointmentB]) as never,
  )
  vi.mocked(listAllDepartments).mockResolvedValue([
    appointmentA.department,
  ] as never)
  vi.mocked(listAllStaff).mockResolvedValue(
    [
      {
        ...appointmentA.provider,
        job_title: 'Doctor',
        department: 2,
        role: 'doctor',
        user: 2,
        status: 'active',
        created_by: null,
        created_at: '2026-11-26T00:00:00Z',
        updated_at: '2026-11-26T00:00:00Z',
      },
      {
        id: 6,
        staff_id: 'STF-2026-0002',
        full_name: 'Nadia Nurse',
        job_title: 'Nurse',
        department: 2,
        role: 'nurse',
        user: 3,
        status: 'active',
        created_by: null,
        created_at: '2026-11-26T00:00:00Z',
        updated_at: '2026-11-26T00:00:00Z',
      },
    ] as never,
  )
  vi.mocked(listAllVisitTypes).mockResolvedValue([
    appointmentA.visit_type,
  ] as never)
})

describe('AppointmentsPage — schedule list (US5, FR-010)', () => {
  it('loads today’s schedule on mount, in time order', async () => {
    renderPage()
    await waitFor(() =>
      expect(screen.getByText('Ahmed Raza')).toBeInTheDocument(),
    )
    expect(vi.mocked(listAppointments)).toHaveBeenCalledWith(
      expect.objectContaining({ date: localDateString(new Date()) }),
    )
    const rows = screen.getAllByRole('row')
    // Header + two appointments, in start order.
    expect(rows).toHaveLength(3)
    expect(within(rows[1]).getByText('10:00')).toBeInTheDocument()
    expect(within(rows[2]).getByText('10:30')).toBeInTheDocument()
    const table = screen.getByRole('table')
    expect(within(table).getByText('MC-2026-000001')).toBeInTheDocument()
    // Both appointments share the provider and the visit type.
    expect(within(table).getAllByText('Dr Sara Khan')).toHaveLength(2)
    expect(within(table).getAllByText('Follow-up')).toHaveLength(2)
    expect(within(table).getByText('Scheduled')).toBeInTheDocument()
    expect(within(table).getByText('Arrived')).toBeInTheDocument()
  })

  it('shows an explicit empty state when there are no appointments', async () => {
    vi.mocked(listAppointments).mockResolvedValue(pageOf([]) as never)
    renderPage()
    await waitFor(() =>
      expect(
        screen.getByText('No appointments for this day.'),
      ).toBeInTheDocument(),
    )
  })

  it('shows a load failure instead of an empty table', async () => {
    vi.mocked(listAppointments).mockRejectedValue(
      new ApiError(500, 'Could not load appointments.'),
    )
    renderPage()
    await waitFor(() =>
      expect(
        screen.getByText('Could not load appointments.'),
      ).toBeInTheDocument(),
    )
  })

  it('ignores a stale schedule response that resolves after a newer one (M4-T05)', async () => {
    // The initial load (today) and the date-change load (tomorrow) can
    // be in flight at once; if the older one resolves last it must not
    // overwrite the newer day's schedule. The E2E journey caught this:
    // changing the date right after page load showed the wrong day.
    // The new day is computed from today, not hard-coded — the test
    // was written on 2026-12-02 with '2026-12-03' as tomorrow, and
    // broke the next day when that date became today (M4-T06 review).
    const tomorrow = new Date()
    tomorrow.setDate(tomorrow.getDate() + 1)
    let resolveToday!: (value: unknown) => void
    const todayPromise = new Promise((resolve) => {
      resolveToday = resolve
    })
    vi.mocked(listAppointments)
      .mockReturnValueOnce(todayPromise as never)
      .mockResolvedValueOnce(pageOf([appointmentB]) as never)
    renderPage()
    // Change the date while the initial load is still pending.
    fireEvent.change(screen.getByLabelText('Date'), {
      target: { value: localDateString(tomorrow) },
    })
    await waitFor(() =>
      expect(screen.getByText('Bilal Ahmed')).toBeInTheDocument(),
    )
    // Now let the stale initial load resolve — it must be ignored.
    resolveToday(pageOf([appointmentA]))
    await waitFor(() =>
      expect(
        vi.mocked(listAppointments),
      ).toHaveBeenCalledTimes(2),
    )
    expect(screen.getByText('Bilal Ahmed')).toBeInTheDocument()
    expect(screen.queryByText('Ahmed Raza')).not.toBeInTheDocument()
  })

  it('filters by provider, status and patient search', async () => {
    const user = userEvent.setup()
    renderPage()
    await waitFor(() =>
      expect(screen.getByText('Ahmed Raza')).toBeInTheDocument(),
    )
    await user.selectOptions(
      screen.getByLabelText('Provider'),
      String(appointmentA.provider.id),
    )
    await waitFor(() =>
      expect(vi.mocked(listAppointments)).toHaveBeenCalledWith(
        expect.objectContaining({ provider: 5 }),
      ),
    )
    await user.selectOptions(screen.getByLabelText('Status'), 'Arrived')
    await waitFor(() =>
      expect(vi.mocked(listAppointments)).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'Arrived' }),
      ),
    )
    await user.type(screen.getByLabelText('Search by MRN or name'), 'Bilal')
    await user.click(screen.getByRole('button', { name: 'Search' }))
    await waitFor(() =>
      expect(vi.mocked(listAppointments)).toHaveBeenCalledWith(
        expect.objectContaining({ search: 'Bilal' }),
      ),
    )
  })

  it('filters by department', async () => {
    const user = userEvent.setup()
    renderPage()
    await waitFor(() =>
      expect(screen.getByText('Ahmed Raza')).toBeInTheDocument(),
    )
    await user.selectOptions(
      screen.getByLabelText('Department'),
      String(appointmentA.department.id),
    )
    await waitFor(() =>
      expect(vi.mocked(listAppointments)).toHaveBeenCalledWith(
        expect.objectContaining({ department: 2 }),
      ),
    )
  })

  it('Clear resets the search term and reloads without it', async () => {
    const user = userEvent.setup()
    renderPage()
    await waitFor(() =>
      expect(screen.getByText('Ahmed Raza')).toBeInTheDocument(),
    )
    await user.type(screen.getByLabelText('Search by MRN or name'), 'Bilal')
    await user.click(screen.getByRole('button', { name: 'Search' }))
    await waitFor(() =>
      expect(vi.mocked(listAppointments)).toHaveBeenCalledWith(
        expect.objectContaining({ search: 'Bilal' }),
      ),
    )
    await user.click(screen.getByRole('button', { name: 'Clear' }))
    await waitFor(() => {
      const lastCall = vi.mocked(listAppointments).mock.calls.at(-1)?.[0]
      expect(lastCall?.search).toBeUndefined()
    })
    expect(
      (screen.getByLabelText('Search by MRN or name') as HTMLInputElement)
        .value,
    ).toBe('')
  })

  it('pages through the schedule', async () => {
    const user = userEvent.setup()
    vi.mocked(listAppointments).mockResolvedValue(
      pageOf([appointmentA], 'next-page') as never,
    )
    renderPage()
    await waitFor(() =>
      expect(screen.getByText('Ahmed Raza')).toBeInTheDocument(),
    )
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await waitFor(() =>
      expect(vi.mocked(listAppointments)).toHaveBeenCalledWith(
        expect.objectContaining({ page: 2 }),
      ),
    )
  })

  it('links each row to its detail page', async () => {
    renderPage()
    await waitFor(() =>
      expect(screen.getByText('Ahmed Raza')).toBeInTheDocument(),
    )
    expect(screen.getByText('MC-2026-000001').closest('a')).toHaveAttribute(
      'href',
      `/appointments/${appointmentA.id}`,
    )
  })
})

describe('AppointmentsPage — role gates (Spec 004 permissions table)', () => {
  it('Doctor sees the schedule but no booking button', async () => {
    currentUser = doctorUser
    renderPage()
    await waitFor(() =>
      expect(screen.getByText('Ahmed Raza')).toBeInTheDocument(),
    )
    expect(
      screen.queryByRole('button', { name: 'Book appointment' }),
    ).not.toBeInTheDocument()
  })

  it('Nurse sees the schedule read-only', async () => {
    currentUser = nurseUser
    renderPage()
    await waitFor(() =>
      expect(screen.getByText('Ahmed Raza')).toBeInTheDocument(),
    )
    expect(
      screen.queryByRole('button', { name: 'Book appointment' }),
    ).not.toBeInTheDocument()
  })

  it('Billing has no appointment access in v1 and no API call is made', async () => {
    currentUser = billingUser
    renderPage()
    await waitFor(() =>
      expect(
        screen.getByText('Your role has no appointment access in v1.'),
      ).toBeInTheDocument(),
    )
    expect(vi.mocked(listAppointments)).not.toHaveBeenCalled()
  })
})

describe('AppointmentsPage — booking form (US1, FR-001–FR-004)', () => {
  async function openForm() {
    const user = userEvent.setup()
    renderPage()
    await waitFor(() =>
      expect(screen.getByText('Ahmed Raza')).toBeInTheDocument(),
    )
    await user.click(screen.getByRole('button', { name: 'Book appointment' }))
    const form = screen.getByRole('form', { name: 'Book an appointment' })
    return { user, form }
  }

  const patientSearchResult = {
    id: appointmentA.patient.id,
    mrn: 'MC-2026-000001',
    full_name: 'Ahmed Raza',
    date_of_birth: '1990-05-14',
    sex: 'Male',
    phone: '+923001234567',
    blood_group: 'O+',
    status: 'Active',
    created_at: '2026-11-29T00:00:00Z',
  }

  async function pickPatient(user: ReturnType<typeof userEvent.setup>, form: HTMLElement) {
    vi.mocked(listPatients).mockResolvedValue(
      pageOf([patientSearchResult]) as never,
    )
    await user.type(
      within(form).getByLabelText('Search patient by MRN or name'),
      'MC-2026-000001',
    )
    await user.click(within(form).getByRole('button', { name: 'Find patient' }))
    await waitFor(() =>
      expect(vi.mocked(listPatients)).toHaveBeenCalledWith(
        expect.objectContaining({ search: 'MC-2026-000001' }),
      ),
    )
    await user.click(within(form).getByRole('button', { name: /Ahmed Raza/ }))
  }

  async function fillBooking(user: ReturnType<typeof userEvent.setup>, form: HTMLElement) {
    await user.selectOptions(
      within(form).getByLabelText('Provider'),
      String(appointmentA.provider.id),
    )
    await user.selectOptions(
      within(form).getByLabelText('Visit type'),
      String(appointmentA.visit_type.id),
    )
    fireEvent.change(within(form).getByLabelText('Date'), {
      target: { value: '2026-12-05' },
    })
    await user.selectOptions(within(form).getByLabelText('Time'), '10:00')
    await user.selectOptions(within(form).getByLabelText('Duration'), '30')
  }

  it('books an appointment and shows the success panel with a link', async () => {
    const { user, form } = await openForm()
    vi.mocked(createAppointment).mockResolvedValue(appointmentA)

    await pickPatient(user, form)
    await fillBooking(user, form)
    await user.click(within(form).getByRole('button', { name: 'Book appointment' }))

    await waitFor(() =>
      expect(vi.mocked(createAppointment)).toHaveBeenCalledWith({
        patient: appointmentA.patient.id,
        provider: 5,
        visit_type: 3,
        scheduled_start: new Date('2026-12-05T10:00:00+05:00').toISOString(),
        duration_minutes: 30,
        notes: '',
      }),
    )
    await waitFor(() =>
      expect(
        screen.getByText('Appointment booked.'),
      ).toBeInTheDocument(),
    )
    expect(screen.getByText('View appointment').closest('a')).toHaveAttribute(
      'href',
      `/appointments/${appointmentA.id}`,
    )
  })

  it('books a 60-minute appointment when the duration is changed', async () => {
    const { user, form } = await openForm()
    vi.mocked(createAppointment).mockResolvedValue({
      ...appointmentA,
      duration_minutes: 60,
    })

    await pickPatient(user, form)
    await fillBooking(user, form)
    await user.selectOptions(within(form).getByLabelText('Duration'), '60')
    await user.click(within(form).getByRole('button', { name: 'Book appointment' }))

    await waitFor(() =>
      expect(vi.mocked(createAppointment)).toHaveBeenCalledWith(
        expect.objectContaining({ duration_minutes: 60 }),
      ),
    )
    await waitFor(() =>
      expect(
        screen.getByText('Appointment booked.'),
      ).toBeInTheDocument(),
    )
  })

  it('shows the backend conflict error inline (US1-4/US1-5)', async () => {
    const { user, form } = await openForm()
    vi.mocked(createAppointment).mockRejectedValue(
      new ApiError(
        400,
        'scheduled_start: Scheduling conflict: this provider already has an appointment overlapping this time (MC-2026-000002, 10:00–10:30).',
        {
          scheduled_start: [
            'Scheduling conflict: this provider already has an appointment overlapping this time (MC-2026-000002, 10:00–10:30).',
          ],
        },
      ),
    )

    await pickPatient(user, form)
    await fillBooking(user, form)
    await user.click(within(form).getByRole('button', { name: 'Book appointment' }))

    await waitFor(() =>
      expect(
        screen.getByText(
          'Scheduling conflict: this provider already has an appointment overlapping this time (MC-2026-000002, 10:00–10:30).',
        ),
      ).toBeInTheDocument(),
    )
  })

  it('requires a patient before booking', async () => {
    const { user, form } = await openForm()
    await fillBooking(user, form)
    await user.click(within(form).getByRole('button', { name: 'Book appointment' }))
    await waitFor(() =>
      expect(
        screen.getByText('Search for and select a patient first.'),
      ).toBeInTheDocument(),
    )
    expect(vi.mocked(createAppointment)).not.toHaveBeenCalled()
  })

  it('only offers Doctor-role staff as providers', async () => {
    const { form } = await openForm()
    const providerSelect = within(form).getByLabelText(
      'Provider',
    ) as HTMLSelectElement
    const options = Array.from(providerSelect.options).map((o) => o.textContent)
    expect(options).toContain('Dr Sara Khan (STF-2026-0001)')
    expect(options).not.toContain(expect.stringContaining('Nadia Nurse'))
  })

  it('offers doctors from the full staff list, not just page 1 (M4-T05)', async () => {
    // The reference lists are paginated at 20: with more than 20 active
    // staff, page 1 alone hides doctors from the picker. The page must
    // use the full list (listAllStaff) so every Active doctor is
    // bookable; the page-following itself is covered in the lib tests.
    const doctorPage2 = {
      id: 7,
      staff_id: 'STF-2026-0002',
      full_name: 'Dr Second Page',
      job_title: 'Doctor',
      department: 2,
      role: 'doctor',
      user: 5,
      status: 'active',
      created_by: null,
      created_at: '2026-11-26T00:00:00Z',
      updated_at: '2026-11-26T00:00:00Z',
    }
    vi.mocked(listAllStaff).mockResolvedValue([
      {
        id: 5,
        staff_id: 'STF-2026-0001',
        full_name: 'Dr Sara Khan',
        job_title: 'Doctor',
        department: 2,
        role: 'doctor',
        user: 2,
        status: 'active',
        created_by: null,
        created_at: '2026-11-26T00:00:00Z',
        updated_at: '2026-11-26T00:00:00Z',
      },
      doctorPage2,
    ] as never)
    const { form } = await openForm()
    const providerSelect = within(form).getByLabelText(
      'Provider',
    ) as HTMLSelectElement
    const options = Array.from(providerSelect.options).map((o) => o.textContent)
    expect(options).toContain('Dr Sara Khan (STF-2026-0001)')
    expect(options).toContain('Dr Second Page (STF-2026-0002)')
  })
})
