/**
 * Prescription tests round (Spec 006, M7-T05): frontend gap analysis
 * for the list/create page. T04 already covers own list, status
 * filter, empty/error states, absence of catalog/safety/print UI,
 * create happy path, optional instructions, encounter-required,
 * backend errors verbatim, ?encounter= preselection, and every
 * non-Doctor role gate with zero API calls. This file closes:
 * pagination Previous/Next (FR-024), status filter resetting to
 * page 1, and encounter-picker client filter + no-match + empty +
 * load error.
 */

import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import PrescriptionsPage from '@/pages/PrescriptionsPage'
import { ApiError } from '@/lib/api'
import {
  createPrescription,
  listPrescriptions,
  type Prescription,
} from '@/lib/prescriptions'
import { listEncounters, type EncounterListItem } from '@/lib/encounters'
import type { SessionUser } from '@/context/AuthContext'

vi.mock('@/lib/prescriptions', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/prescriptions')>()
  return {
    ...original,
    listPrescriptions: vi.fn(),
    createPrescription: vi.fn(),
  }
})

vi.mock('@/lib/encounters', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/encounters')>()
  return { ...original, listEncounters: vi.fn() }
})

const doctorUser: SessionUser = {
  id: 2,
  username: 'doctor1',
  first_name: 'Sara',
  last_name: 'Khan',
  role: 'doctor',
  must_change_password: false,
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

const ENCOUNTER_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc'

function prescriptionRow(
  overrides: Partial<Prescription> = {},
): Prescription {
  return {
    id: '99999999-9999-9999-9999-999999999999',
    patient: {
      id: '11111111-1111-1111-1111-111111111111',
      mrn: 'MC-2026-000001',
      full_name: 'Ahmed Raza',
    },
    encounter: {
      id: ENCOUNTER_ID,
      status: 'Finalized',
      encounter_datetime: twoHoursAgo(),
    },
    prescriber: { id: 2, username: 'doctor1', full_name: 'Dr Sara Khan' },
    medication_name: 'Paracetamol',
    strength: '500 mg',
    dosage: '1 tablet',
    route: 'Oral',
    frequency: 'Three times daily',
    duration: '5 days',
    instructions: 'After meals',
    status: 'Draft',
    created_by: 'doctor1',
    created_at: anHourAgo(),
    updated_at: anHourAgo(),
    finalised_by: null,
    finalised_at: null,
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
    id: ENCOUNTER_ID,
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

function renderPage(path = '/prescriptions') {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <PrescriptionsPage />
    </MemoryRouter>,
  )
}

beforeEach(() => {
  vi.mocked(listPrescriptions).mockReset()
  vi.mocked(createPrescription).mockReset()
  vi.mocked(listEncounters).mockReset()
  currentUser = doctorUser
})


describe('PrescriptionsPage — pagination (FR-024)', () => {
  it('Previous/Next move between pages with the right page param', async () => {
    vi.mocked(listPrescriptions)
      .mockResolvedValueOnce({
        count: 21,
        next: 'page2',
        previous: null,
        results: [prescriptionRow()],
      })
      .mockResolvedValueOnce({
        count: 21,
        next: null,
        previous: 'page1',
        results: [
          prescriptionRow({
            id: '88888888-8888-8888-8888-888888888888',
            medication_name: 'Ibuprofen',
          }),
        ],
      })
      .mockResolvedValueOnce({
        count: 21,
        next: 'page2',
        previous: null,
        results: [prescriptionRow()],
      })
    const user = userEvent.setup()
    renderPage()
    await waitFor(() =>
      expect(screen.getByText('21 prescriptions found.')).toBeInTheDocument(),
    )
    expect(screen.getByRole('button', { name: 'Previous' })).toBeDisabled()
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await waitFor(() =>
      expect(screen.getByText('Ibuprofen')).toBeInTheDocument(),
    )
    expect(vi.mocked(listPrescriptions)).toHaveBeenLastCalledWith(
      expect.objectContaining({ page: 2 }),
    )
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled()
    await user.click(screen.getByRole('button', { name: 'Previous' }))
    await waitFor(() =>
      expect(screen.getByText('Paracetamol')).toBeInTheDocument(),
    )
    expect(vi.mocked(listPrescriptions)).toHaveBeenLastCalledWith(
      expect.objectContaining({ page: 1 }),
    )
  })

  it('changing the status filter resets to page 1', async () => {
    vi.mocked(listPrescriptions).mockResolvedValue({
      count: 21,
      next: 'page2',
      previous: null,
      results: [prescriptionRow()],
    })
    const user = userEvent.setup()
    renderPage()
    await waitFor(() =>
      expect(screen.getByText('Paracetamol')).toBeInTheDocument(),
    )
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await waitFor(() =>
      expect(vi.mocked(listPrescriptions)).toHaveBeenLastCalledWith(
        expect.objectContaining({ page: 2 }),
      ),
    )
    await user.selectOptions(screen.getByLabelText('Status'), 'Cancelled')
    await waitFor(() =>
      expect(vi.mocked(listPrescriptions)).toHaveBeenLastCalledWith(
        expect.objectContaining({ status: 'Cancelled', page: 1 }),
      ),
    )
  })
})

describe('PrescriptionsPage — encounter picker gaps (P-13)', () => {
  it('filters finalised encounters client-side by name/MRN, with a no-match message', async () => {
    vi.mocked(listPrescriptions).mockResolvedValue(emptyPage)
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
            mrn: 'MC-2026-000002',
            full_name: 'Fatima Noor',
          },
        }),
      ],
    })
    const user = userEvent.setup()
    renderPage()
    await waitFor(() =>
      expect(screen.getByText('No prescriptions yet.')).toBeInTheDocument(),
    )
    await user.click(
      screen.getByRole('button', { name: 'Choose a finalised encounter' }),
    )
    expect(
      await screen.findByRole('button', { name: /Ahmed Raza/ }),
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Fatima Noor/ })).toBeInTheDocument()
    await user.type(
      screen.getByLabelText('Filter finalised encounters'),
      'MC-2026-000002',
    )
    await waitFor(() =>
      expect(
        screen.queryByRole('button', { name: /Ahmed Raza/ }),
      ).not.toBeInTheDocument(),
    )
    expect(screen.getByRole('button', { name: /Fatima Noor/ })).toBeInTheDocument()
    await user.clear(screen.getByLabelText('Filter finalised encounters'))
    await user.type(
      screen.getByLabelText('Filter finalised encounters'),
      'nobody',
    )
    expect(
      await screen.findByText('No finalised encounter matches that search.'),
    ).toBeInTheDocument()
  })

  it('shows the empty-picker message when the Doctor has no finalised encounters', async () => {
    vi.mocked(listPrescriptions).mockResolvedValue(emptyPage)
    vi.mocked(listEncounters).mockResolvedValue(emptyPage)
    const user = userEvent.setup()
    renderPage()
    await waitFor(() =>
      expect(screen.getByText('No prescriptions yet.')).toBeInTheDocument(),
    )
    await user.click(
      screen.getByRole('button', { name: 'Choose a finalised encounter' }),
    )
    expect(
      await screen.findByText('No finalised encounters yet.'),
    ).toBeInTheDocument()
  })

  it('surfaces an encounter-picker load error verbatim', async () => {
    vi.mocked(listPrescriptions).mockResolvedValue(emptyPage)
    vi.mocked(listEncounters).mockRejectedValue(
      new ApiError(500, 'Encounters service unavailable.'),
    )
    const user = userEvent.setup()
    renderPage()
    await waitFor(() =>
      expect(screen.getByText('No prescriptions yet.')).toBeInTheDocument(),
    )
    await user.click(
      screen.getByRole('button', { name: 'Choose a finalised encounter' }),
    )
    expect(
      await screen.findByText('Encounters service unavailable.'),
    ).toBeInTheDocument()
  })
})
