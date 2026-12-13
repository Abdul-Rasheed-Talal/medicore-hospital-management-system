import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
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

describe('PrescriptionsPage — own list (US3, P-12)', () => {
  it('shows own prescriptions with patient MRN and name only', async () => {
    vi.mocked(listPrescriptions).mockResolvedValue({
      count: 1,
      next: null,
      previous: null,
      results: [prescriptionRow()],
    })
    renderPage()
    await waitFor(() =>
      expect(screen.getByText('Paracetamol')).toBeInTheDocument(),
    )
    expect(screen.getByText('Ahmed Raza')).toBeInTheDocument()
    expect(screen.getByText('MC-2026-000001')).toBeInTheDocument()
    // Status is text, not colour alone (Constitution VI). Scoped to
    // the table: the status filter dropdown holds the same word.
    expect(within(screen.getByRole('table')).getByText('Draft')).toBeInTheDocument()
    // No CNIC / B-Form anywhere in the prescriptions UI.
    expect(document.body.textContent).not.toMatch(/national_id|CNIC|B-Form/)
    expect(vi.mocked(listPrescriptions)).toHaveBeenCalledTimes(1)
  })

  it('filters the list by status', async () => {
    vi.mocked(listPrescriptions).mockResolvedValue(emptyPage)
    const user = userEvent.setup()
    renderPage()
    await waitFor(() =>
      expect(screen.getByText('No prescriptions yet.')).toBeInTheDocument(),
    )
    await user.selectOptions(screen.getByLabelText('Status'), 'Finalized')
    await waitFor(() =>
      expect(vi.mocked(listPrescriptions)).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'Finalized', page: 1 }),
      ),
    )
  })

  it('shows an empty state', async () => {
    vi.mocked(listPrescriptions).mockResolvedValue(emptyPage)
    renderPage()
    await waitFor(() =>
      expect(screen.getByText('No prescriptions yet.')).toBeInTheDocument(),
    )
  })

  it('shows a load error when the list cannot be loaded', async () => {
    vi.mocked(listPrescriptions).mockRejectedValue(
      new ApiError(500, 'Could not load prescriptions.'),
    )
    renderPage()
    await waitFor(() =>
      expect(
        screen.getByText('Could not load prescriptions.'),
      ).toBeInTheDocument(),
    )
  })

  it('has no catalog, suggestion, safety or print UI (P-06, P-08, P-10)', async () => {
    vi.mocked(listPrescriptions).mockResolvedValue({
      count: 1,
      next: null,
      previous: null,
      results: [prescriptionRow()],
    })
    renderPage()
    await waitFor(() =>
      expect(screen.getByText('Paracetamol')).toBeInTheDocument(),
    )
    expect(document.body.textContent).not.toMatch(
      /print|interaction|allergy|warning|suggested dose/i,
    )
    // No autocomplete on the medication input (P-06: free text only).
    expect(screen.getByLabelText('Medication name')).not.toHaveAttribute(
      'list',
    )
  })
})

describe('PrescriptionsPage — role gate (P-09, P-12)', () => {
  it.each([
    'admin',
    'receptionist',
    'nurse',
    'lab_technician',
    'pharmacist',
    'billing',
  ])('shows no-access and makes no API call for %s', async (role) => {
    currentUser = { ...doctorUser, id: 9, username: `${role}1`, role }
    renderPage()
    expect(
      await screen.findByText(/no prescription access/i),
    ).toBeInTheDocument()
    expect(vi.mocked(listPrescriptions)).not.toHaveBeenCalled()
    expect(vi.mocked(listEncounters)).not.toHaveBeenCalled()
  })
})

describe('PrescriptionsPage — create (US1, P-01, P-06, P-13)', () => {
  beforeEach(() => {
    vi.mocked(listPrescriptions).mockResolvedValue(emptyPage)
    vi.mocked(listEncounters).mockResolvedValue({
      count: 1,
      next: null,
      previous: null,
      results: [finalisedEncounter()],
    })
  })

  async function pickEncounter(user: ReturnType<typeof userEvent.setup>) {
    await user.click(
      screen.getByRole('button', { name: 'Choose a finalised encounter' }),
    )
    await waitFor(() =>
      expect(vi.mocked(listEncounters)).toHaveBeenCalledWith({
        status: 'Finalized',
      }),
    )
    await user.click(
      await screen.findByRole('button', { name: /Ahmed Raza/ }),
    )
  }

  async function fillMedication(user: ReturnType<typeof userEvent.setup>) {
    await user.type(screen.getByLabelText('Medication name'), 'Paracetamol')
    await user.type(screen.getByLabelText('Strength'), '500 mg')
    await user.type(screen.getByLabelText('Dosage'), '1 tablet')
    await user.type(screen.getByLabelText('Route'), 'Oral')
    await user.type(screen.getByLabelText('Frequency'), 'Three times daily')
    await user.type(screen.getByLabelText('Duration'), '5 days')
  }

  it('lets a Doctor create a draft from a finalised encounter', async () => {
    vi.mocked(createPrescription).mockResolvedValue(prescriptionRow())
    const user = userEvent.setup()
    renderPage()
    await waitFor(() =>
      expect(screen.getByText('No prescriptions yet.')).toBeInTheDocument(),
    )
    await pickEncounter(user)
    await fillMedication(user)
    await user.type(screen.getByLabelText(/Instructions/), 'After meals')
    await user.click(screen.getByRole('button', { name: 'Create prescription' }))
    await waitFor(() =>
      expect(vi.mocked(createPrescription)).toHaveBeenCalledWith({
        encounter: ENCOUNTER_ID,
        medication_name: 'Paracetamol',
        strength: '500 mg',
        dosage: '1 tablet',
        route: 'Oral',
        frequency: 'Three times daily',
        duration: '5 days',
        instructions: 'After meals',
      }),
    )
    expect(
      await screen.findByText(/Prescription created/),
    ).toBeInTheDocument()
  })

  it('omits instructions when left blank', async () => {
    vi.mocked(createPrescription).mockResolvedValue(
      prescriptionRow({ instructions: null }),
    )
    const user = userEvent.setup()
    renderPage()
    await waitFor(() =>
      expect(screen.getByText('No prescriptions yet.')).toBeInTheDocument(),
    )
    await pickEncounter(user)
    await fillMedication(user)
    await user.click(screen.getByRole('button', { name: 'Create prescription' }))
    await waitFor(() =>
      expect(vi.mocked(createPrescription)).toHaveBeenCalledWith(
        expect.not.objectContaining({ instructions: expect.anything() }),
      ),
    )
  })

  it('requires choosing a finalised encounter first', async () => {
    const user = userEvent.setup()
    renderPage()
    await waitFor(() =>
      expect(screen.getByText('No prescriptions yet.')).toBeInTheDocument(),
    )
    await fillMedication(user)
    await user.click(screen.getByRole('button', { name: 'Create prescription' }))
    expect(
      await screen.findByText('Choose a finalised encounter first.'),
    ).toBeInTheDocument()
    expect(vi.mocked(createPrescription)).not.toHaveBeenCalled()
  })

  it('surfaces backend field errors verbatim', async () => {
    vi.mocked(createPrescription).mockRejectedValue(
      new ApiError(400, 'medication_name: This field may not be blank.', {
        medication_name: ['This field may not be blank.'],
      }),
    )
    const user = userEvent.setup()
    renderPage()
    await waitFor(() =>
      expect(screen.getByText('No prescriptions yet.')).toBeInTheDocument(),
    )
    await pickEncounter(user)
    // Medication name left blank: submitted so the backend's own
    // field error is the one shown (lab US1-2 precedent).
    await user.type(screen.getByLabelText('Strength'), '500 mg')
    await user.type(screen.getByLabelText('Dosage'), '1 tablet')
    await user.type(screen.getByLabelText('Route'), 'Oral')
    await user.type(screen.getByLabelText('Frequency'), 'Three times daily')
    await user.type(screen.getByLabelText('Duration'), '5 days')
    await user.click(screen.getByRole('button', { name: 'Create prescription' }))
    expect(
      await screen.findByText('This field may not be blank.'),
    ).toBeInTheDocument()
  })

  it('surfaces a backend refusal detail verbatim', async () => {
    vi.mocked(createPrescription).mockRejectedValue(
      new ApiError(
        403,
        'A prescription may only be created on an encounter you authored.',
      ),
    )
    const user = userEvent.setup()
    renderPage()
    await waitFor(() =>
      expect(screen.getByText('No prescriptions yet.')).toBeInTheDocument(),
    )
    await pickEncounter(user)
    await fillMedication(user)
    await user.click(screen.getByRole('button', { name: 'Create prescription' }))
    expect(
      await screen.findByText(
        'A prescription may only be created on an encounter you authored.',
      ),
    ).toBeInTheDocument()
  })

  it('preselects the encounter from ?encounter= (encounter history entry point)', async () => {
    renderPage(`/prescriptions?encounter=${ENCOUNTER_ID}`)
    // The picker loads the Doctor's finalised encounters and selects
    // the matching one without a click.
    await waitFor(() =>
      expect(vi.mocked(listEncounters)).toHaveBeenCalledWith({
        status: 'Finalized',
      }),
    )
    expect(
      await screen.findByText(/Selected: Ahmed Raza/),
    ).toBeInTheDocument()
  })
})
