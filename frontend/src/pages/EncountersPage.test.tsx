import { describe, expect, it, vi, beforeEach } from 'vitest'
import {
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import EncountersPage from '@/pages/EncountersPage'
import { ApiError } from '@/lib/api'
import {
  listEncounters,
  startEncounter,
  type Encounter,
  type EncounterListItem,
} from '@/lib/encounters'
import { listPatients } from '@/lib/patients'
import type { SessionUser } from '@/context/AuthContext'

const navigateMock = vi.fn()

vi.mock('react-router-dom', async (importOriginal) => {
  const original = await importOriginal<typeof import('react-router-dom')>()
  return { ...original, useNavigate: () => navigateMock }
})

vi.mock('@/lib/encounters', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/encounters')>()
  return {
    ...original,
    listEncounters: vi.fn(),
    startEncounter: vi.fn(),
  }
})

vi.mock('@/lib/patients', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/patients')>()
  return { ...original, listPatients: vi.fn() }
})

const doctorUser: SessionUser = {
  id: 2,
  username: 'doctor1',
  first_name: 'Sara',
  last_name: 'Khan',
  role: 'doctor',
  must_change_password: false,
}

const receptionistUser: SessionUser = {
  ...doctorUser,
  id: 1,
  username: 'receptionist1',
  role: 'receptionist',
}

const adminUser: SessionUser = {
  ...doctorUser,
  id: 4,
  username: 'admin',
  role: 'admin',
}

let currentUser: SessionUser | null = doctorUser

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

/** Datetimes derived from the clock at run time — never a hard-coded
 * calendar date (M4-T06 lesson). */
function anHourAgo(): string {
  return new Date(Date.now() - 3600_000).toISOString()
}

function twoHoursAgo(): string {
  return new Date(Date.now() - 2 * 3600_000).toISOString()
}

function draftEncounter(overrides: Partial<EncounterListItem> = {}): EncounterListItem {
  return {
    id: 'cccccccc-cccc-cccc-cccc-cccccccccccc',
    patient: {
      id: '11111111-1111-1111-1111-111111111111',
      mrn: 'MC-2026-000001',
      full_name: 'Ahmed Raza',
    },
    appointment: {
      id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      scheduled_start: twoHoursAgo(),
      status: 'Arrived',
    },
    clinician: { id: 2, username: 'doctor1', full_name: 'Dr Sara Khan' },
    encounter_datetime: anHourAgo(),
    reason_for_visit: 'Fever for three days',
    status: 'Draft',
    created_at: anHourAgo(),
    ...overrides,
  }
}

const emptyPage = { count: 0, next: null, previous: null, results: [] }

function renderPage() {
  return render(
    <MemoryRouter>
      <EncountersPage />
    </MemoryRouter>,
  )
}

describe('EncountersPage (work queue)', () => {
  beforeEach(() => {
    vi.mocked(listEncounters).mockReset()
    vi.mocked(startEncounter).mockReset()
    vi.mocked(listPatients).mockReset()
    currentUser = doctorUser
  })

  it('shows the Doctor’s open drafts first (US1, E-14)', async () => {
    const draft = draftEncounter()
    vi.mocked(listEncounters).mockResolvedValue({
      count: 1,
      next: null,
      previous: null,
      results: [draft],
    })
    renderPage()
    await waitFor(() => {
      expect(screen.getByText('Ahmed Raza')).toBeInTheDocument()
    })
    expect(screen.getByText('Fever for three days')).toBeInTheDocument()
    // "Draft" also appears as a filter option — scope to the table.
    expect(
      within(screen.getByRole('table')).getByText('Draft'),
    ).toBeInTheDocument()
    // The work queue defaults to open drafts.
    expect(vi.mocked(listEncounters)).toHaveBeenCalledWith({
      status: 'Draft',
      page: 1,
    })
  })

  it('shows an empty state when there are no open encounters', async () => {
    vi.mocked(listEncounters).mockResolvedValue(emptyPage)
    renderPage()
    await waitFor(() => {
      expect(screen.getByText('No open encounters.')).toBeInTheDocument()
    })
  })

  it('filters by status (Finalized)', async () => {
    vi.mocked(listEncounters).mockResolvedValue(emptyPage)
    renderPage()
    await waitFor(() => {
      expect(screen.getByText('No open encounters.')).toBeInTheDocument()
    })
    const user = userEvent.setup()
    await user.selectOptions(screen.getByLabelText('Status'), 'Finalized')
    await waitFor(() => {
      expect(vi.mocked(listEncounters)).toHaveBeenCalledWith({
        status: 'Finalized',
        page: 1,
      })
    })
    expect(screen.getByText('No finalised encounters.')).toBeInTheDocument()
  })

  it('ignores a stale list response (M4-T05 race)', async () => {
    let resolveFirst: (value: unknown) => void = () => {}
    const first = new Promise((resolve) => {
      resolveFirst = resolve as (value: unknown) => void
    })
    vi.mocked(listEncounters)
      .mockReturnValueOnce(first as never)
      .mockResolvedValueOnce(emptyPage)
    renderPage()
    const user = userEvent.setup()
    await user.selectOptions(screen.getByLabelText('Status'), 'Finalized')
    // The first (Draft) response arrives last and must be ignored.
    resolveFirst({
      count: 1,
      next: null,
      previous: null,
      results: [draftEncounter()],
    })
    await waitFor(() => {
      expect(screen.getByText('No finalised encounters.')).toBeInTheDocument()
    })
    expect(screen.queryByText('Ahmed Raza')).not.toBeInTheDocument()
  })

  it('starts a walk-in encounter from the patient picker (US1-2, E-09)', async () => {
    vi.mocked(listEncounters).mockResolvedValue(emptyPage)
    vi.mocked(listPatients).mockResolvedValue({
      count: 1,
      next: null,
      previous: null,
      results: [
        {
          id: '11111111-1111-1111-1111-111111111111',
          mrn: 'MC-2026-000001',
          full_name: 'Ahmed Raza',
          date_of_birth: '1990-05-14',
          sex: 'Male',
          phone: '+923001234567',
          blood_group: 'O+',
          status: 'Active',
          created_at: anHourAgo(),
        },
      ],
    })
    const created: Encounter = {
      ...draftEncounter({ appointment: null }),
      reason_for_visit: 'Fever for three days',
      notes: null,
      diagnoses: [],
      corrections: [],
      finalised_by: null,
      finalised_at: null,
      created_by: 'doctor1',
      updated_at: anHourAgo(),
    }
    vi.mocked(startEncounter).mockResolvedValue(created)
    renderPage()
    await waitFor(() => {
      expect(screen.getByText('No open encounters.')).toBeInTheDocument()
    })
    const user = userEvent.setup()
    await user.type(
      screen.getByLabelText('Search patient by MRN or name'),
      'Ahmed',
    )
    await user.click(screen.getByRole('button', { name: 'Find patient' }))
    await waitFor(() => {
      expect(
        screen.getByRole('button', { name: 'Ahmed Raza (MC-2026-000001)' }),
      ).toBeInTheDocument()
    })
    await user.click(
      screen.getByRole('button', { name: 'Ahmed Raza (MC-2026-000001)' }),
    )
    await user.type(
      screen.getByLabelText('Reason for visit'),
      'Fever for three days',
    )
    await user.click(
      screen.getByRole('button', { name: 'Start walk-in encounter' }),
    )
    await waitFor(() => {
      expect(vi.mocked(startEncounter)).toHaveBeenCalledWith({
        patient: '11111111-1111-1111-1111-111111111111',
        walk_in: true,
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

  it('shows the one-open-draft refusal inline (US1-5, E-05)', async () => {
    vi.mocked(listEncounters).mockResolvedValue(emptyPage)
    vi.mocked(listPatients).mockResolvedValue({
      count: 1,
      next: null,
      previous: null,
      results: [
        {
          id: '11111111-1111-1111-1111-111111111111',
          mrn: 'MC-2026-000001',
          full_name: 'Ahmed Raza',
          date_of_birth: '1990-05-14',
          sex: 'Male',
          phone: '+923001234567',
          blood_group: 'O+',
          status: 'Active',
          created_at: anHourAgo(),
        },
      ],
    })
    vi.mocked(startEncounter).mockRejectedValue(
      new ApiError(
        400,
        'patient: An open (Draft) encounter already exists for this patient (cccccccc-cccc-cccc-cccc-cccccccccccc).',
        {
          patient: [
            'An open (Draft) encounter already exists for this patient (cccccccc-cccc-cccc-cccc-cccccccccccc).',
          ],
        },
      ),
    )
    renderPage()
    await waitFor(() => {
      expect(screen.getByText('No open encounters.')).toBeInTheDocument()
    })
    const user = userEvent.setup()
    await user.type(
      screen.getByLabelText('Search patient by MRN or name'),
      'Ahmed',
    )
    await user.click(screen.getByRole('button', { name: 'Find patient' }))
    await waitFor(() => {
      expect(
        screen.getByRole('button', { name: 'Ahmed Raza (MC-2026-000001)' }),
      ).toBeInTheDocument()
    })
    await user.click(
      screen.getByRole('button', { name: 'Ahmed Raza (MC-2026-000001)' }),
    )
    await user.type(
      screen.getByLabelText('Reason for visit'),
      'Fever for three days',
    )
    await user.click(
      screen.getByRole('button', { name: 'Start walk-in encounter' }),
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

  it('requires a patient and a reason before starting', async () => {
    vi.mocked(listEncounters).mockResolvedValue(emptyPage)
    renderPage()
    await waitFor(() => {
      expect(screen.getByText('No open encounters.')).toBeInTheDocument()
    })
    const user = userEvent.setup()
    await user.click(
      screen.getByRole('button', { name: 'Start walk-in encounter' }),
    )
    expect(
      screen.getByText('Search for and select a patient first.'),
    ).toBeInTheDocument()
    expect(vi.mocked(startEncounter)).not.toHaveBeenCalled()
  })

  it('shows a Receptionist the schedule context only — no clinical content, no start form (permissions table)', async () => {
    currentUser = receptionistUser
    const row = draftEncounter()
    vi.mocked(listEncounters).mockResolvedValue({
      count: 1,
      next: null,
      previous: null,
      results: [row],
    })
    renderPage()
    await waitFor(() => {
      expect(screen.getByText('Ahmed Raza')).toBeInTheDocument()
    })
    // Schedule context: patient, clinician, status — but never the
    // reason for visit or any clinical content.
    expect(screen.queryByText('Fever for three days')).not.toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'Start walk-in encounter' }),
    ).not.toBeInTheDocument()
    expect(screen.getByText('Dr Sara Khan')).toBeInTheDocument()
  })

  it('shows Admin no encounter UI at all and makes no API call (E-12)', async () => {
    currentUser = adminUser
    renderPage()
    await waitFor(() => {
      expect(
        screen.getByText('Your role has no encounter access in v1.'),
      ).toBeInTheDocument()
    })
    expect(vi.mocked(listEncounters)).not.toHaveBeenCalled()
  })

  // --- M5-T05 gap tests -------------------------------------------------

  it('pages through the queue with Next and Previous', async () => {
    const page1 = draftEncounter()
    const page2 = draftEncounter({
      id: 'dddddddd-dddd-dddd-dddd-dddddddddddd',
      patient: {
        id: '22222222-2222-2222-2222-222222222222',
        mrn: 'MC-2026-000002',
        full_name: 'Bilal Ahmed',
      },
      reason_for_visit: 'Sore throat',
    })
    vi.mocked(listEncounters)
      .mockResolvedValueOnce({
        count: 21,
        next: 'http://x/api/encounters/?page=2',
        previous: null,
        results: [page1],
      })
      .mockResolvedValueOnce({
        count: 21,
        next: null,
        previous: 'http://x/api/encounters/?page=1',
        results: [page2],
      })
      .mockResolvedValueOnce({
        count: 21,
        next: 'http://x/api/encounters/?page=2',
        previous: null,
        results: [page1],
      })
    renderPage()
    await waitFor(() => {
      expect(screen.getByText('Ahmed Raza')).toBeInTheDocument()
    })
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await waitFor(() => {
      expect(vi.mocked(listEncounters)).toHaveBeenCalledWith({
        status: 'Draft',
        page: 2,
      })
    })
    expect(screen.getByText('Bilal Ahmed')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Previous' }))
    await waitFor(() => {
      expect(vi.mocked(listEncounters)).toHaveBeenCalledWith({
        status: 'Draft',
        page: 1,
      })
    })
    expect(screen.getByText('Ahmed Raza')).toBeInTheDocument()
  })

  it('shows a load failure instead of the queue', async () => {
    vi.mocked(listEncounters).mockRejectedValue(
      new ApiError(500, 'Could not load encounters.'),
    )
    renderPage()
    await waitFor(() => {
      expect(
        screen.getByRole('alert'),
      ).toHaveTextContent('Could not load encounters.')
    })
    expect(screen.queryByRole('table')).not.toBeInTheDocument()
  })

  it('shows no-match feedback when the patient search finds nobody', async () => {
    vi.mocked(listEncounters).mockResolvedValue(emptyPage)
    vi.mocked(listPatients).mockResolvedValue(emptyPage)
    renderPage()
    await waitFor(() => {
      expect(screen.getByText('No open encounters.')).toBeInTheDocument()
    })
    const user = userEvent.setup()
    await user.type(
      screen.getByLabelText('Search patient by MRN or name'),
      'Nobody',
    )
    await user.click(screen.getByRole('button', { name: 'Find patient' }))
    await waitFor(() => {
      expect(
        screen.getByText('No patient matches that search.'),
      ).toBeInTheDocument()
    })
    expect(vi.mocked(startEncounter)).not.toHaveBeenCalled()
  })

  it('shows a generic backend error when the walk-in start fails', async () => {
    vi.mocked(listEncounters).mockResolvedValue(emptyPage)
    vi.mocked(listPatients).mockResolvedValue({
      count: 1,
      next: null,
      previous: null,
      results: [
        {
          id: '11111111-1111-1111-1111-111111111111',
          mrn: 'MC-2026-000001',
          full_name: 'Ahmed Raza',
          date_of_birth: '1990-05-14',
          sex: 'Male',
          phone: '+923001234567',
          blood_group: 'O+',
          status: 'Active',
          created_at: anHourAgo(),
        },
      ],
    })
    // A plain ApiError with no fieldErrors — the form shows the
    // detail, it does not crash (the one-open-draft test covers the
    // field-error path).
    vi.mocked(startEncounter).mockRejectedValue(
      new ApiError(400, 'Only Active patients can start an encounter.'),
    )
    renderPage()
    await waitFor(() => {
      expect(screen.getByText('No open encounters.')).toBeInTheDocument()
    })
    const user = userEvent.setup()
    await user.type(
      screen.getByLabelText('Search patient by MRN or name'),
      'Ahmed',
    )
    await user.click(screen.getByRole('button', { name: 'Find patient' }))
    await waitFor(() => {
      expect(
        screen.getByRole('button', { name: 'Ahmed Raza (MC-2026-000001)' }),
      ).toBeInTheDocument()
    })
    await user.click(
      screen.getByRole('button', { name: 'Ahmed Raza (MC-2026-000001)' }),
    )
    await user.type(
      screen.getByLabelText('Reason for visit'),
      'Fever for three days',
    )
    await user.click(
      screen.getByRole('button', { name: 'Start walk-in encounter' }),
    )
    await waitFor(() => {
      expect(
        screen.getByText('Only Active patients can start an encounter.'),
      ).toBeInTheDocument()
    })
    expect(screen.queryByText('Encounter started.')).not.toBeInTheDocument()
  })

  it('dismisses the walk-in success panel', async () => {
    vi.mocked(listEncounters).mockResolvedValue(emptyPage)
    vi.mocked(listPatients).mockResolvedValue({
      count: 1,
      next: null,
      previous: null,
      results: [
        {
          id: '11111111-1111-1111-1111-111111111111',
          mrn: 'MC-2026-000001',
          full_name: 'Ahmed Raza',
          date_of_birth: '1990-05-14',
          sex: 'Male',
          phone: '+923001234567',
          blood_group: 'O+',
          status: 'Active',
          created_at: anHourAgo(),
        },
      ],
    })
    const created: Encounter = {
      ...draftEncounter({ appointment: null }),
      reason_for_visit: 'Fever for three days',
      notes: null,
      diagnoses: [],
      corrections: [],
      finalised_by: null,
      finalised_at: null,
      created_by: 'doctor1',
      updated_at: anHourAgo(),
    }
    vi.mocked(startEncounter).mockResolvedValue(created)
    renderPage()
    await waitFor(() => {
      expect(screen.getByText('No open encounters.')).toBeInTheDocument()
    })
    const user = userEvent.setup()
    await user.type(
      screen.getByLabelText('Search patient by MRN or name'),
      'Ahmed',
    )
    await user.click(screen.getByRole('button', { name: 'Find patient' }))
    await waitFor(() => {
      expect(
        screen.getByRole('button', { name: 'Ahmed Raza (MC-2026-000001)' }),
      ).toBeInTheDocument()
    })
    await user.click(
      screen.getByRole('button', { name: 'Ahmed Raza (MC-2026-000001)' }),
    )
    await user.type(
      screen.getByLabelText('Reason for visit'),
      'Fever for three days',
    )
    await user.click(
      screen.getByRole('button', { name: 'Start walk-in encounter' }),
    )
    await waitFor(() => {
      expect(screen.getByText('Encounter started.')).toBeInTheDocument()
    })
    await user.click(screen.getByRole('button', { name: 'Dismiss' }))
    expect(screen.queryByText('Encounter started.')).not.toBeInTheDocument()
  })
})
