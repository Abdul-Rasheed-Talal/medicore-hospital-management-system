/**
 * Laboratory tests round (Spec 007, M6-T05): frontend gap analysis
 * for the queue page.
 *
 * The T04 suite covers the queue display, status filter, empty
 * state, load error, no approve UI, the create form (happy path and
 * its field errors), and the Admin/Receptionist role gates. This file
 * closes the gaps a re-read of the page against Spec 007 turned up:
 *
 * - FR-024: the queue paginates — Previous/Next move between pages
 *   and call the API with the right page (the backend paginates at
 *   20; the T04 suite never exercised the buttons).
 * - US1-1: a successful create shows the "Lab request created."
 *   confirmation with an "Open request" link to the new request.
 * - Judgement call #3 (T04): the encounter picker filters
 *   client-side by typed patient name or MRN.
 * - The picker shows "No finalised encounters yet." when the
 *   Doctor has none, and surfaces a load error when the encounters
 *   call fails.
 * - Permissions table: Billing, Pharmacist, and Nurse see no lab
 *   access and make no lab API call (T04 covered Admin and
 *   Receptionist only).
 * - FR-024: the total count ("N lab requests found.") is shown.
 */

import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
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
  must_change_password: false
}

const doctorUser: SessionUser = {
  id: 2,
  username: 'doctor1',
  first_name: 'Sara',
  last_name: 'Khan',
  role: 'doctor',
  must_change_password: false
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

describe('LabRequestsPage gaps — pagination (FR-024)', () => {
  it('moves between pages with Previous/Next and asks the API for the right page', async () => {
    vi.mocked(listLabRequests)
      .mockResolvedValueOnce({
        count: 21,
        next: 'http://localhost/api/lab-requests/?page=2',
        previous: null,
        results: [labRow()],
      })
      .mockResolvedValueOnce({
        count: 21,
        next: null,
        previous: 'http://localhost/api/lab-requests/?page=1',
        results: [labRow({ test_name: 'Lipid profile' })],
      })
      .mockResolvedValueOnce({
        count: 21,
        next: 'http://localhost/api/lab-requests/?page=2',
        previous: null,
        results: [labRow()],
      })
    const user = userEvent.setup()
    renderPage()
    await waitFor(() =>
      expect(screen.getByText('Complete blood count')).toBeInTheDocument(),
    )
    expect(screen.getByText('21 lab requests found.')).toBeInTheDocument()
    const next = screen.getByRole('button', { name: 'Next' })
    expect(next).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Previous' })).toBeDisabled()
    await user.click(next)
    await waitFor(() =>
      expect(screen.getByText('Lipid profile')).toBeInTheDocument(),
    )
    expect(vi.mocked(listLabRequests)).toHaveBeenCalledWith(
      expect.objectContaining({ page: 2 }),
    )
    await user.click(screen.getByRole('button', { name: 'Previous' }))
    await waitFor(() =>
      expect(screen.getByText('Complete blood count')).toBeInTheDocument(),
    )
    expect(vi.mocked(listLabRequests)).toHaveBeenCalledWith(
      expect.objectContaining({ page: 1 }),
    )
  })

  it('shows the total count for a single request', async () => {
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
    expect(screen.getByText('1 lab request found.')).toBeInTheDocument()
  })
})

describe('LabRequestsPage gaps — create confirmation (US1-1)', () => {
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

  it('shows a confirmation with an Open request link after creating', async () => {
    const created: LabRequest = labRow()
    vi.mocked(createLabRequest).mockResolvedValue(created)
    const user = userEvent.setup()
    renderPage()
    await waitFor(() =>
      expect(screen.getByText('Request a test')).toBeInTheDocument(),
    )
    await user.click(
      screen.getByRole('button', { name: 'Choose a finalised encounter' }),
    )
    await user.click(
      screen.getByRole('button', {
        name: /Ahmed Raza \(MC-2026-000001\)/,
      }),
    )
    await user.type(screen.getByLabelText('Test name'), 'Complete blood count')
    await user.click(screen.getByRole('button', { name: 'Create lab request' }))
    await waitFor(() =>
      expect(screen.getByText('Lab request created.')).toBeInTheDocument(),
    )
    const link = screen.getByRole('link', { name: 'Open request' })
    expect(link.getAttribute('href')).toBe(`/lab/${created.id}`)
    expect(
      screen.getByRole('button', { name: 'Dismiss' }),
    ).toBeInTheDocument()
  })

  it('filters the encounter picker by typed patient name or MRN', async () => {
    vi.mocked(listEncounters).mockResolvedValue({
      count: 2,
      next: null,
      previous: null,
      results: [
        finalisedEncounter(),
        finalisedEncounter({
          id: 'dddddddd-dddd-dddd-dddd-dddddddddddd',
          patient: {
            id: '22222222-2222-2222-2222-222222222222',
            mrn: 'MC-2026-000042',
            full_name: 'Bilal Ahmed',
          },
        }),
      ],
    })
    const user = userEvent.setup()
    renderPage()
    await waitFor(() =>
      expect(screen.getByText('Request a test')).toBeInTheDocument(),
    )
    await user.click(
      screen.getByRole('button', { name: 'Choose a finalised encounter' }),
    )
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: /Bilal Ahmed/ }),
      ).toBeInTheDocument(),
    )
    await user.type(
      screen.getByLabelText('Filter finalised encounters'),
      'Bilal',
    )
    expect(
      screen.getByRole('button', { name: /Bilal Ahmed/ }),
    ).toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: /Ahmed Raza/ }),
    ).not.toBeInTheDocument()
    await user.clear(screen.getByLabelText('Filter finalised encounters'))
    await user.type(
      screen.getByLabelText('Filter finalised encounters'),
      'MC-2026-000001',
    )
    expect(
      screen.getByRole('button', { name: /Ahmed Raza/ }),
    ).toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: /Bilal Ahmed/ }),
    ).not.toBeInTheDocument()
  })

  it('says so when the Doctor has no finalised encounters yet', async () => {
    vi.mocked(listEncounters).mockResolvedValue(emptyPage)
    const user = userEvent.setup()
    renderPage()
    await waitFor(() =>
      expect(screen.getByText('Request a test')).toBeInTheDocument(),
    )
    await user.click(
      screen.getByRole('button', { name: 'Choose a finalised encounter' }),
    )
    await waitFor(() =>
      expect(
        screen.getByText('No finalised encounters yet.'),
      ).toBeInTheDocument(),
    )
  })

  it('surfaces a load error when the encounters call fails', async () => {
    vi.mocked(listEncounters).mockRejectedValue(
      new ApiError(500, 'Could not load encounters.'),
    )
    const user = userEvent.setup()
    renderPage()
    await waitFor(() =>
      expect(screen.getByText('Request a test')).toBeInTheDocument(),
    )
    await user.click(
      screen.getByRole('button', { name: 'Choose a finalised encounter' }),
    )
    await waitFor(() =>
      expect(
        screen.getByText('Could not load encounters.'),
      ).toBeInTheDocument(),
    )
  })
})

describe('LabRequestsPage gaps — role gates (permissions table)', () => {
  it.each(['billing', 'pharmacist', 'nurse'])(
    '%s sees no lab access and makes no lab API call',
    async (role) => {
      currentUser = {
        ...doctorUser,
        id: 9,
        username: `${role}1`,
        role,
      }
      renderPage()
      await waitFor(() =>
        expect(
          screen.getByText('Your role has no lab access in v1.'),
        ).toBeInTheDocument(),
      )
      expect(vi.mocked(listLabRequests)).not.toHaveBeenCalled()
      expect(vi.mocked(listEncounters)).not.toHaveBeenCalled()
    },
  )
})
