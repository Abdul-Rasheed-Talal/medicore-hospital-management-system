import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import LabRequestsPage from '@/pages/LabRequestsPage'
import { ApiError } from '@/lib/api'
import {
  createLabRequest,
  listLabRequests,
  type LabRequest,
  type LabRequestListItem,
} from '@/lib/laboratory'
import { listEncounters, type EncounterListItem } from '@/lib/encounters'
import type { SessionUser } from '@/context/AuthContext'

const navigateMock = vi.fn()

vi.mock('react-router-dom', async (importOriginal) => {
  const original = await importOriginal<typeof import('react-router-dom')>()
  return { ...original, useNavigate: () => navigateMock }
})

vi.mock('@/lib/laboratory', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/laboratory')>()
  return {
    ...original,
    listLabRequests: vi.fn(),
    createLabRequest: vi.fn(),
  }
})

vi.mock('@/lib/encounters', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/encounters')>()
  return { ...original, listEncounters: vi.fn() }
})

const labUser: SessionUser = {
  id: 5,
  username: 'labtech1',
  first_name: 'Lab',
  last_name: 'Tech',
  role: 'lab_technician',
  must_change_password: false,
}

const doctorUser: SessionUser = {
  id: 2,
  username: 'doctor1',
  first_name: 'Sara',
  last_name: 'Khan',
  role: 'doctor',
  must_change_password: false,
}

const adminUser: SessionUser = {
  ...doctorUser,
  id: 4,
  username: 'admin',
  role: 'admin',
}

const receptionistUser: SessionUser = {
  ...doctorUser,
  id: 1,
  username: 'receptionist1',
  role: 'receptionist',
}

let currentUser: SessionUser | null = labUser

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

function labRow(overrides: Partial<LabRequestListItem> = {}): LabRequestListItem {
  return {
    id: 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee',
    patient: {
      id: '11111111-1111-1111-1111-111111111111',
      mrn: 'MC-2026-000001',
      full_name: 'Ahmed Raza',
    },
    encounter: {
      id: 'cccccccc-cccc-cccc-cccc-cccccccccccc',
      status: 'Finalized',
      encounter_datetime: twoHoursAgo(),
    },
    requester: { id: 2, username: 'doctor1', full_name: 'Dr Sara Khan' },
    test_name: 'Complete blood count',
    specimen_type: null,
    collected_at: null,
    collected_by: null,
    status: 'Requested',
    results: [],
    created_by: 'doctor1',
    created_at: anHourAgo(),
    updated_at: anHourAgo(),
    cancelled_by: null,
    cancelled_at: null,
    cancellation_reason: null,
    ...overrides,
  }
}

function finalisedEncounter(
  overrides: Partial<EncounterListItem> = {},
): EncounterListItem {
  return {
    id: 'cccccccc-cccc-cccc-cccc-cccccccccccc',
    patient: {
      id: '11111111-1111-1111-1111-111111111111',
      mrn: 'MC-2026-000001',
      full_name: 'Ahmed Raza',
    },
    appointment: null,
    clinician: { id: 2, username: 'doctor1', full_name: 'Dr Sara Khan' },
    encounter_datetime: twoHoursAgo(),
    reason_for_visit: 'Fever for three days',
    status: 'Finalized',
    created_at: twoHoursAgo(),
    ...overrides,
  }
}

const emptyPage = { count: 0, next: null, previous: null, results: [] }

function renderPage() {
  return render(
    <MemoryRouter>
      <LabRequestsPage />
    </MemoryRouter>,
  )
}

beforeEach(() => {
  vi.mocked(listLabRequests).mockReset()
  vi.mocked(createLabRequest).mockReset()
  vi.mocked(listEncounters).mockReset()
  currentUser = labUser
})

describe('LabRequestsPage — queue (US1-6, US2, FR-024, L-06)', () => {
  it('shows the lab queue with MRN and patient name only', async () => {
    vi.mocked(listLabRequests).mockResolvedValue({
      count: 1,
      next: null,
      previous: null,
      results: [labRow()],
    })
    renderPage()
    await waitFor(() =>
      expect(screen.getByText('Complete blood count')).toBeInTheDocument(),
    )
    expect(screen.getByText('Ahmed Raza')).toBeInTheDocument()
    expect(screen.getByText('MC-2026-000001')).toBeInTheDocument()
    // Status is text, not colour alone (Constitution VI). Scoped to
    // the table: the status filter dropdown holds the same word, and
    // both fixture rows are Requested.
    expect(
      within(screen.getByRole('table')).getAllByText('Requested'),
    ).toHaveLength(2)
    // L-06: no CNIC / B-Form anywhere in the lab UI.
    expect(document.body.textContent).not.toMatch(/national_id|CNIC|B-Form/)
    expect(vi.mocked(listLabRequests)).toHaveBeenCalledTimes(1)
  })

  it('filters the queue by status', async () => {
    vi.mocked(listLabRequests).mockResolvedValue({
      count: 0,
      next: null,
      previous: null,
      results: [],
    })
    const user = userEvent.setup()
    renderPage()
    await waitFor(() => expect(screen.getByText('No lab requests yet.')).toBeInTheDocument())
    const select = screen.getByLabelText('Status')
    await user.selectOptions(select, 'In-progress')
    await waitFor(() =>
      expect(vi.mocked(listLabRequests)).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'In-progress', page: 1 }),
      ),
    )
  })

  it('shows an empty queue state', async () => {
    vi.mocked(listLabRequests).mockResolvedValue(emptyPage)
    renderPage()
    await waitFor(() =>
      expect(screen.getByText('No lab requests yet.')).toBeInTheDocument(),
    )
  })

  it('shows a load error when the queue cannot be loaded', async () => {
    vi.mocked(listLabRequests).mockRejectedValue(
      new ApiError(500, 'Could not load lab requests.'),
    )
    renderPage()
    await waitFor(() =>
      expect(
        screen.getByText('Could not load lab requests.'),
      ).toBeInTheDocument(),
    )
  })

  it('has no approval UI anywhere (L-10: no approval step in v1)', async () => {
    vi.mocked(listLabRequests).mockResolvedValue({
      count: 1,
      next: null,
      previous: null,
      results: [labRow({ status: 'Completed' })],
    })
    renderPage()
    await waitFor(() =>
      expect(screen.getByText('Complete blood count')).toBeInTheDocument(),
    )
    expect(document.body.textContent).not.toMatch(/approve/i)
  })
})

describe('LabRequestsPage — create request (US1, FR-014, L-02, L-08)', () => {
  beforeEach(() => {
    currentUser = doctorUser
    vi.mocked(listLabRequests).mockResolvedValue(emptyPage)
    vi.mocked(listEncounters).mockResolvedValue({
      count: 1,
      next: null,
      previous: null,
      results: [finalisedEncounter()],
    })
  })

  it('lets a Doctor create a request from a finalised encounter', async () => {
    const created: LabRequest = labRow()
    vi.mocked(createLabRequest).mockResolvedValue(created)
    const user = userEvent.setup()
    renderPage()
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: /choose a finalised encounter/i }),
      ).toBeInTheDocument(),
    )
    // Pick the finalised encounter (search-and-pick, M5-T04 pattern).
    await user.click(
      screen.getByRole('button', { name: /choose a finalised encounter/i }),
    )
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: /Ahmed Raza.*MC-2026-000001/ }),
      ).toBeInTheDocument(),
    )
    await user.click(
      screen.getByRole('button', { name: /Ahmed Raza.*MC-2026-000001/ }),
    )
    await user.type(
      screen.getByLabelText('Test name'),
      'Complete blood count',
    )
    await user.click(
      screen.getByRole('button', { name: /create lab request/i }),
    )
    await waitFor(() =>
      expect(vi.mocked(createLabRequest)).toHaveBeenCalledWith({
        patient: '11111111-1111-1111-1111-111111111111',
        encounter: 'cccccccc-cccc-cccc-cccc-cccccccccccc',
        test_name: 'Complete blood count',
        specimen_type: undefined,
      }),
    )
    // The created request is announced with a link to open it.
    await waitFor(() =>
      expect(screen.getByText('Lab request created.')).toBeInTheDocument(),
    )
    expect(screen.getByRole('link', { name: /open request/i })).toHaveAttribute(
      'href',
      '/lab/eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee',
    )
  })

  it('surfaces the backend field error when the test name is missing (US1-2)', async () => {
    vi.mocked(createLabRequest).mockRejectedValue(
      new ApiError(400, 'test_name: Test name is required.', {
        test_name: ['Test name is required.'],
      }),
    )
    const user = userEvent.setup()
    renderPage()
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: /choose a finalised encounter/i }),
      ).toBeInTheDocument(),
    )
    await user.click(
      screen.getByRole('button', { name: /choose a finalised encounter/i }),
    )
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: /Ahmed Raza.*MC-2026-000001/ }),
      ).toBeInTheDocument(),
    )
    await user.click(
      screen.getByRole('button', { name: /Ahmed Raza.*MC-2026-000001/ }),
    )
    await user.click(
      screen.getByRole('button', { name: /create lab request/i }),
    )
    await waitFor(() =>
      expect(screen.getByText('Test name is required.')).toBeInTheDocument(),
    )
    expect(vi.mocked(createLabRequest)).toHaveBeenCalledTimes(1)
  })

  it('surfaces the backend error for a draft encounter (US1-4)', async () => {
    vi.mocked(createLabRequest).mockRejectedValue(
      new ApiError(400, 'A test request may only be created on a finalised encounter.', {
        encounter: ['A test request may only be created on a finalised encounter.'],
      }),
    )
    const user = userEvent.setup()
    renderPage()
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: /choose a finalised encounter/i }),
      ).toBeInTheDocument(),
    )
    await user.click(
      screen.getByRole('button', { name: /choose a finalised encounter/i }),
    )
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: /Ahmed Raza.*MC-2026-000001/ }),
      ).toBeInTheDocument(),
    )
    await user.click(
      screen.getByRole('button', { name: /Ahmed Raza.*MC-2026-000001/ }),
    )
    await user.type(
      screen.getByLabelText('Test name'),
      'Complete blood count',
    )
    await user.click(
      screen.getByRole('button', { name: /create lab request/i }),
    )
    await waitFor(() =>
      expect(
        screen.getByText(
          'A test request may only be created on a finalised encounter.',
        ),
      ).toBeInTheDocument(),
    )
  })

  it('requires an encounter before creating (US1-3: no standalone requests)', async () => {
    const user = userEvent.setup()
    renderPage()
    await waitFor(() =>
      expect(screen.getByLabelText('Test name')).toBeInTheDocument(),
    )
    await user.type(
      screen.getByLabelText('Test name'),
      'Complete blood count',
    )
    await user.click(
      screen.getByRole('button', { name: /create lab request/i }),
    )
    await waitFor(() =>
      expect(
        screen.getByText('Choose a finalised encounter first.'),
      ).toBeInTheDocument(),
    )
    expect(vi.mocked(createLabRequest)).not.toHaveBeenCalled()
  })

  it('shows only finalised encounters in the picker', async () => {
    renderPage()
    const user = userEvent.setup()
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: /choose a finalised encounter/i }),
      ).toBeInTheDocument(),
    )
    await user.click(
      screen.getByRole('button', { name: /choose a finalised encounter/i }),
    )
    await waitFor(() =>
      expect(vi.mocked(listEncounters)).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'Finalized' }),
      ),
    )
  })
})

describe('LabRequestsPage — role gates (Spec 007 permissions table)', () => {
  it('Lab staff see the queue but no create form', async () => {
    vi.mocked(listLabRequests).mockResolvedValue({
      count: 1,
      next: null,
      previous: null,
      results: [labRow()],
    })
    renderPage()
    await waitFor(() =>
      expect(screen.getByText('Complete blood count')).toBeInTheDocument(),
    )
    expect(
      screen.queryByRole('button', { name: /create lab request/i }),
    ).not.toBeInTheDocument()
    expect(
      screen.queryByText(/request a test/i),
    ).not.toBeInTheDocument()
  })

  it('Admin sees no lab access and makes no lab API call', async () => {
    currentUser = adminUser
    renderPage()
    await waitFor(() =>
      expect(
        screen.getByText('Your role has no lab access in v1.'),
      ).toBeInTheDocument(),
    )
    expect(vi.mocked(listLabRequests)).not.toHaveBeenCalled()
    expect(vi.mocked(listEncounters)).not.toHaveBeenCalled()
  })

  it('Receptionist sees no lab access and makes no lab API call', async () => {
    currentUser = receptionistUser
    renderPage()
    await waitFor(() =>
      expect(
        screen.getByText('Your role has no lab access in v1.'),
      ).toBeInTheDocument(),
    )
    expect(vi.mocked(listLabRequests)).not.toHaveBeenCalled()
  })

  it('a Doctor sees their own requests and the create form', async () => {
    currentUser = doctorUser
    vi.mocked(listLabRequests).mockResolvedValue({
      count: 1,
      next: null,
      previous: null,
      results: [labRow()],
    })
    vi.mocked(listEncounters).mockResolvedValue({
      count: 0,
      next: null,
      previous: null,
      results: [],
    })
    renderPage()
    await waitFor(() =>
      expect(screen.getByText('Complete blood count')).toBeInTheDocument(),
    )
    expect(screen.getByLabelText('Test name')).toBeInTheDocument()
  })
})
