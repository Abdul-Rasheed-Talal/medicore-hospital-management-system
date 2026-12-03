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
import PatientsPage from '@/pages/PatientsPage'
import { ApiError } from '@/lib/api'
import {
  DuplicateConflictError,
  listPatients,
  registerPatient,
  resolveDuplicateReview,
} from '@/lib/patients'
import type { SessionUser } from '@/context/AuthContext'

const navigateMock = vi.fn()

vi.mock('react-router-dom', async (importOriginal) => {
  const original = await importOriginal<typeof import('react-router-dom')>()
  return { ...original, useNavigate: () => navigateMock }
})

vi.mock('@/lib/patients', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/patients')>()
  return {
    ...original,
    listPatients: vi.fn(),
    registerPatient: vi.fn(),
    resolveDuplicateReview: vi.fn(),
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

const patientA = {
  id: '11111111-1111-1111-1111-111111111111',
  mrn: 'MC-2026-000001',
  full_name: 'Ahmed Raza',
  date_of_birth: '1990-05-14',
  sex: 'Male',
  phone: '+923001234567',
  blood_group: 'O+',
  status: 'Active',
  created_at: '2026-11-29T00:00:00Z',
}

const patientB = {
  ...patientA,
  id: '22222222-2222-2222-2222-222222222222',
  mrn: 'MC-2026-000002',
  full_name: 'Bilal Ahmed',
  date_of_birth: '1985-03-02',
  sex: 'Male',
  phone: '+923001111111',
  blood_group: 'A+',
  status: 'Active',
}

function patientsPage(
  results: unknown[],
  next: string | null = null,
  previous: string | null = null,
) {
  return {
    count: results.length,
    next,
    previous,
    results,
  }
}

function renderPage() {
  return render(
    <MemoryRouter>
      <PatientsPage />
    </MemoryRouter>,
  )
}

const registrationInput = {
  full_name: 'Bilal Ahmed',
  date_of_birth: '1985-03-02',
  sex: 'Male',
  phone: '+923001111111',
  national_id: '35202-7654321-9',
  blood_group: 'A+',
  address: '',
  emergency_contact_name: '',
  emergency_contact_phone: '',
}

async function fillRegistrationForm(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('button', { name: 'Register new patient' }))
  await user.type(screen.getByLabelText('Full name'), 'Bilal Ahmed')
  fireEvent.change(screen.getByLabelText('Date of birth'), {
    target: { value: '1985-03-02' },
  })
  await user.selectOptions(screen.getByLabelText('Gender'), 'Male')
  await user.type(screen.getByLabelText('Phone'), '+923001111111')
  await user.type(
    screen.getByLabelText('CNIC / B-Form number'),
    '35202-7654321-9',
  )
  await user.selectOptions(screen.getByLabelText('Blood group'), 'A+')
}

const createdPatient = {
  ...patientB,
  address: '',
  emergency_contact_name: '',
  emergency_contact_phone: '',
  national_id: '35202-7654321-9',
  national_id_masked: '*********3219',
  created_by: 'receptionist1',
  updated_at: '2026-11-29T00:00:00Z',
  visit_history: [],
}

const duplicatePayload = {
  detail: 'A possible duplicate patient record exists.',
  code: 'duplicate_candidate',
  candidates: [
    {
      patient_id: '11111111-1111-1111-1111-111111111111',
      mrn: 'MC-2026-000001',
      full_name: 'Ahmed Raza',
      date_of_birth: '1990-05-14',
      matched_on: 'name_dob',
      blocking: true,
    },
  ],
  duplicate_review_id: '33333333-3333-3333-3333-333333333333',
  duplicate_review_ids: ['33333333-3333-3333-3333-333333333333'],
  blocking: true,
}

describe('PatientsPage', () => {
  beforeEach(() => {
    currentUser = receptionistUser
    navigateMock.mockReset()
    vi.mocked(listPatients)
      .mockReset()
      .mockResolvedValue(patientsPage([patientA, patientB]) as never)
    vi.mocked(registerPatient).mockReset()
    vi.mocked(resolveDuplicateReview).mockReset()
  })

  it('renders the patient list without any CNIC column (US2)', async () => {
    renderPage()
    expect(await screen.findByText('Ahmed Raza')).toBeInTheDocument()
    expect(screen.getByText('MC-2026-000001')).toBeInTheDocument()
    expect(screen.getByText('+923001234567')).toBeInTheDocument()
    // List responses carry no national_id in any form (D-07/D-12), so
    // the table has no CNIC column at all.
    expect(
      screen.queryByRole('columnheader', { name: /CNIC/ }),
    ).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'MC-2026-000001' })).toHaveAttribute(
      'href',
      '/patients/11111111-1111-1111-1111-111111111111',
    )
  })

  it('refuses a name search under 3 characters and shows a hint (D-06)', async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('Ahmed Raza')
    await user.type(
      screen.getByLabelText('Search by MRN, name or phone'),
      'Ah',
    )
    await user.click(screen.getByRole('button', { name: 'Search' }))
    expect(
      screen.getByText('Enter at least 3 characters to search by name.'),
    ).toBeInTheDocument()
    // Only the mount load ran; no search request was sent.
    expect(listPatients).toHaveBeenCalledTimes(1)
    expect(listPatients).toHaveBeenCalledWith({})
  })

  it('searches by name and shows an explicit no-match state (US2-3)', async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('Ahmed Raza')
    vi.mocked(listPatients).mockResolvedValueOnce(
      patientsPage([]) as never,
    )
    await user.type(
      screen.getByLabelText('Search by MRN, name or phone'),
      'Nobody',
    )
    await user.click(screen.getByRole('button', { name: 'Search' }))
    await waitFor(() =>
      expect(listPatients).toHaveBeenCalledWith({ search: 'Nobody', page: 1 }),
    )
    expect(
      await screen.findByText('No patients match this search.'),
    ).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: 'Register new patient' }),
    ).toBeInTheDocument()
  })

  it('ignores a stale patient list response that resolves after a newer one (M4-T06)', async () => {
    // The same race M4-T05 fixed on the schedule page: the mount load
    // and a search can be in flight at once, and if the older one
    // resolves last it must not overwrite the newer results.
    const user = userEvent.setup()
    let resolveInitial!: (value: unknown) => void
    const initialPromise = new Promise((resolve) => {
      resolveInitial = resolve
    })
    vi.mocked(listPatients)
      .mockReturnValueOnce(initialPromise as never)
      .mockResolvedValueOnce(patientsPage([patientB]) as never)
    renderPage()
    // Search while the initial load is still pending.
    await user.type(
      screen.getByLabelText('Search by MRN, name or phone'),
      'Bilal',
    )
    await user.click(screen.getByRole('button', { name: 'Search' }))
    await waitFor(() =>
      expect(listPatients).toHaveBeenCalledWith({
        search: 'Bilal',
        page: 1,
      }),
    )
    // The search results (Bilal only) are shown; Ahmed Raza is not in them.
    await waitFor(() =>
      expect(screen.getByText('Bilal Ahmed')).toBeInTheDocument(),
    )
    expect(screen.queryByText('Ahmed Raza')).not.toBeInTheDocument()
    // Now let the stale initial load resolve — it must be ignored.
    resolveInitial(patientsPage([patientA, patientB]))
    await waitFor(() =>
      expect(vi.mocked(listPatients)).toHaveBeenCalledTimes(2),
    )
    expect(screen.getByText('Bilal Ahmed')).toBeInTheDocument()
    expect(screen.queryByText('Ahmed Raza')).not.toBeInTheDocument()
  })

  it('registers a patient and shows the issued MRN (US1-1)', async () => {
    const user = userEvent.setup()
    vi.mocked(registerPatient).mockResolvedValueOnce(createdPatient as never)
    renderPage()
    await screen.findByText('Ahmed Raza')
    await fillRegistrationForm(user)
    await user.click(screen.getByRole('button', { name: 'Register patient' }))
    await waitFor(() =>
      expect(registerPatient).toHaveBeenCalledWith(registrationInput),
    )
    expect(await screen.findByText('Patient registered.')).toBeInTheDocument()
    // The issued MRN is shown in the success panel (the same MRN also
    // appears in the refreshed list below it).
    const result = screen.getByRole('region', {
      name: 'Registration result',
    })
    expect(within(result).getByText('MC-2026-000002')).toBeInTheDocument()
    expect(
      screen.getByRole('link', { name: 'View patient profile' }),
    ).toHaveAttribute(
      'href',
      '/patients/22222222-2222-2222-2222-222222222222',
    )
  })

  it('shows backend field errors on the registration form (US1-2, US1-3)', async () => {
    const user = userEvent.setup()
    vi.mocked(registerPatient).mockRejectedValueOnce(
      new ApiError(400, 'full_name: Full name is required.', {
        full_name: ['Full name is required.'],
      }),
    )
    renderPage()
    await screen.findByText('Ahmed Raza')
    await fillRegistrationForm(user)
    await user.click(screen.getByRole('button', { name: 'Register patient' }))
    expect(
      await screen.findByText('Full name is required.'),
    ).toBeInTheDocument()
    expect(registerPatient).toHaveBeenCalled()
  })

  it('shows the phone-only warning non-blockingly on success (US3-6)', async () => {
    const user = userEvent.setup()
    vi.mocked(registerPatient).mockResolvedValueOnce({
      ...createdPatient,
      warnings: [
        {
          patient_id: '11111111-1111-1111-1111-111111111111',
          mrn: 'MC-2026-000001',
          full_name: 'Ahmed Raza',
          date_of_birth: '1990-05-14',
          matched_on: 'phone',
          blocking: false,
        },
      ],
    } as never)
    renderPage()
    await screen.findByText('Ahmed Raza')
    await fillRegistrationForm(user)
    await user.click(screen.getByRole('button', { name: 'Register patient' }))
    expect(await screen.findByText('Patient registered.')).toBeInTheDocument()
    expect(
      screen.getByText('Possible match — same phone number:'),
    ).toBeInTheDocument()
    expect(screen.getByText('Ahmed Raza (MC-2026-000001)')).toBeInTheDocument()
  })

  it('opens the duplicate dialog on a 409 and resolves as a different person (US3-1, US3-2)', async () => {
    const user = userEvent.setup()
    vi.mocked(registerPatient)
      .mockRejectedValueOnce(new DuplicateConflictError(duplicatePayload))
      .mockResolvedValueOnce(createdPatient as never)
    vi.mocked(resolveDuplicateReview).mockResolvedValueOnce({
      decision: 'different_person',
      patient_id: null,
    })
    renderPage()
    await screen.findByText('Ahmed Raza')
    await fillRegistrationForm(user)
    await user.click(screen.getByRole('button', { name: 'Register patient' }))
    const dialog = await screen.findByRole('dialog', {
      name: 'Possible duplicate patient',
    })
    expect(dialog).toBeInTheDocument()
    expect(screen.getByText('MC-2026-000001')).toBeInTheDocument()
    expect(screen.getByText('Name + date of birth')).toBeInTheDocument()
    // No record was created yet.
    expect(screen.queryByText('Patient registered.')).not.toBeInTheDocument()
    await user.type(
      screen.getByLabelText('Reason for your decision'),
      'Different person, same name.',
    )
    await user.click(
      screen.getByRole('button', { name: 'Register as a different person' }),
    )
    await waitFor(() =>
      expect(resolveDuplicateReview).toHaveBeenCalledWith(
        '11111111-1111-1111-1111-111111111111',
        {
          duplicate_review_id: '33333333-3333-3333-3333-333333333333',
          decision: 'different_person',
          reason: 'Different person, same name.',
        },
      ),
    )
    await waitFor(() =>
      expect(registerPatient).toHaveBeenNthCalledWith(2, {
        ...registrationInput,
        duplicate_review_ids: ['33333333-3333-3333-3333-333333333333'],
      }),
    )
    expect(await screen.findByText('Patient registered.')).toBeInTheDocument()
  })

  it('takes the user to the existing patient on "same person" (US3-3)', async () => {
    const user = userEvent.setup()
    vi.mocked(registerPatient).mockRejectedValueOnce(
      new DuplicateConflictError(duplicatePayload),
    )
    vi.mocked(resolveDuplicateReview).mockResolvedValueOnce({
      decision: 'same_person',
      patient_id: '11111111-1111-1111-1111-111111111111',
    })
    renderPage()
    await screen.findByText('Ahmed Raza')
    await fillRegistrationForm(user)
    await user.click(screen.getByRole('button', { name: 'Register patient' }))
    await screen.findByRole('dialog', { name: 'Possible duplicate patient' })
    await user.type(
      screen.getByLabelText('Reason for your decision'),
      'Same person, confirmed at the desk.',
    )
    await user.click(
      screen.getByRole('button', { name: 'This is this patient' }),
    )
    await waitFor(() =>
      expect(resolveDuplicateReview).toHaveBeenCalledWith(
        '11111111-1111-1111-1111-111111111111',
        {
          duplicate_review_id: '33333333-3333-3333-3333-333333333333',
          decision: 'same_person',
          reason: 'Same person, confirmed at the desk.',
        },
      ),
    )
    expect(navigateMock).toHaveBeenCalledWith(
      '/patients/11111111-1111-1111-1111-111111111111',
    )
  })

  it('blocks "different person" for a CNIC match and points at the existing record (US3-7)', async () => {
    const user = userEvent.setup()
    vi.mocked(registerPatient).mockRejectedValueOnce(
      new DuplicateConflictError({
        ...duplicatePayload,
        candidates: [
          {
            ...duplicatePayload.candidates[0],
            matched_on: 'national_id',
          },
        ],
      }),
    )
    renderPage()
    await screen.findByText('Ahmed Raza')
    await fillRegistrationForm(user)
    await user.click(screen.getByRole('button', { name: 'Register patient' }))
    await screen.findByRole('dialog', { name: 'Possible duplicate patient' })
    const dialog = screen.getByRole('dialog', {
      name: 'Possible duplicate patient',
    })
    expect(within(dialog).getByText('CNIC / B-Form number')).toBeInTheDocument()
    expect(
      screen.getByText(
        'A CNIC / B-Form number belongs to one person — this cannot be registered as a different person. Correct the existing record instead.',
      ),
    ).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: 'Register as a different person' }),
    ).toBeDisabled()
  })

  it('hides registration from Doctors, who are read-only (US2-4)', async () => {
    currentUser = doctorUser
    renderPage()
    expect(await screen.findByText('Ahmed Raza')).toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'Register new patient' }),
    ).not.toBeInTheDocument()
    expect(listPatients).toHaveBeenCalled()
  })

  it('denies patient search to Nurses in v1 (Spec 001 permissions)', async () => {
    currentUser = nurseUser
    renderPage()
    expect(
      await screen.findByText('Your role has no patient-search access in v1.'),
    ).toBeInTheDocument()
    expect(listPatients).not.toHaveBeenCalled()
  })

  it('pages through search results and back', async () => {
    const user = userEvent.setup()
    vi.mocked(listPatients)
      .mockResolvedValueOnce(
        patientsPage([patientA], 'http://x/api/patients/?page=2') as never,
      )
      .mockResolvedValueOnce(
        patientsPage(
          [patientB],
          null,
          'http://x/api/patients/?page=1',
        ) as never,
      )
    renderPage()
    expect(await screen.findByText('Ahmed Raza')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await waitFor(() =>
      expect(listPatients).toHaveBeenCalledWith({ page: 2 }),
    )
    expect(await screen.findByText('Bilal Ahmed')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Previous' }))
    await waitFor(() =>
      expect(listPatients).toHaveBeenCalledWith(
        expect.objectContaining({ page: 1 }),
      ),
    )
    expect(await screen.findByText('Ahmed Raza')).toBeInTheDocument()
  })

  it('filters the list by status', async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('Ahmed Raza')
    await user.selectOptions(screen.getByLabelText('Status'), 'Inactive')
    await waitFor(() =>
      expect(listPatients).toHaveBeenCalledWith({
        status: 'Inactive',
        page: 1,
      }),
    )
  })

  it('clears the search and reloads the full list', async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('Ahmed Raza')
    await user.type(
      screen.getByLabelText('Search by MRN, name or phone'),
      'Nobody',
    )
    await user.click(screen.getByRole('button', { name: 'Search' }))
    await waitFor(() =>
      expect(listPatients).toHaveBeenCalledWith({ search: 'Nobody', page: 1 }),
    )
    await user.click(screen.getByRole('button', { name: 'Clear' }))
    await waitFor(() =>
      expect(vi.mocked(listPatients).mock.calls.at(-1)).toEqual([{}]),
    )
    expect(screen.getByLabelText('Search by MRN, name or phone')).toHaveValue(
      '',
    )
  })

  it('shows a list load failure instead of an empty table', async () => {
    vi.mocked(listPatients).mockRejectedValueOnce(
      new ApiError(500, 'Could not load patients.'),
    )
    renderPage()
    expect(
      await screen.findByText('Could not load patients.'),
    ).toBeInTheDocument()
    expect(screen.queryByText('Ahmed Raza')).not.toBeInTheDocument()
  })

  it('validates phone and CNIC locally before calling the API (FR-003)', async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('Ahmed Raza')
    await fillRegistrationForm(user)
    // Capture the inputs now: once a field error renders inside its
    // label, getByLabelText('Phone') no longer matches the label text.
    const phoneInput = screen.getByLabelText('Phone')
    const nationalIdInput = screen.getByLabelText('CNIC / B-Form number')
    await user.clear(phoneInput)
    await user.type(phoneInput, '123')
    await user.click(screen.getByRole('button', { name: 'Register patient' }))
    expect(
      await screen.findByText('Phone must be 9-15 digits, optional leading +.'),
    ).toBeInTheDocument()
    expect(registerPatient).not.toHaveBeenCalled()

    await user.clear(phoneInput)
    await user.type(phoneInput, '+923001111111')
    await user.clear(nationalIdInput)
    await user.type(nationalIdInput, '12345')
    await user.click(screen.getByRole('button', { name: 'Register patient' }))
    expect(
      await screen.findByText(
        'CNIC / B-Form number must be exactly 13 digits.',
      ),
    ).toBeInTheDocument()
    expect(registerPatient).not.toHaveBeenCalled()
  })

  it('requires a reason before resolving a duplicate (US3-2)', async () => {
    const user = userEvent.setup()
    vi.mocked(registerPatient).mockRejectedValueOnce(
      new DuplicateConflictError(duplicatePayload),
    )
    renderPage()
    await screen.findByText('Ahmed Raza')
    await fillRegistrationForm(user)
    await user.click(screen.getByRole('button', { name: 'Register patient' }))
    await screen.findByRole('dialog', { name: 'Possible duplicate patient' })
    await user.click(
      screen.getByRole('button', { name: 'Register as a different person' }),
    )
    expect(
      await screen.findByText('A reason is required to resolve a duplicate.'),
    ).toBeInTheDocument()
    expect(resolveDuplicateReview).not.toHaveBeenCalled()
  })

  it('resolves every candidate on a multi-candidate 409, then re-submits (US3-1, US3-2)', async () => {
    const user = userEvent.setup()
    const twoCandidates = {
      ...duplicatePayload,
      candidates: [
        duplicatePayload.candidates[0],
        {
          patient_id: '22222222-2222-2222-2222-222222222222',
          mrn: 'MC-2026-000002',
          full_name: 'Bilal Ahmed',
          date_of_birth: '1985-03-02',
          matched_on: 'name_dob',
          blocking: true,
        },
      ],
      duplicate_review_ids: [
        '33333333-3333-3333-3333-333333333333',
        '44444444-4444-4444-4444-444444444444',
      ],
    }
    vi.mocked(registerPatient)
      .mockRejectedValueOnce(new DuplicateConflictError(twoCandidates))
      .mockResolvedValueOnce(createdPatient as never)
    vi.mocked(resolveDuplicateReview).mockResolvedValue({
      decision: 'different_person',
      patient_id: null,
    })
    renderPage()
    await screen.findByText('Ahmed Raza')
    await fillRegistrationForm(user)
    await user.click(screen.getByRole('button', { name: 'Register patient' }))
    const dialog = await screen.findByRole('dialog', {
      name: 'Possible duplicate patient',
    })
    // Both matches are listed — candidates pair with review ids by index.
    // The MRN sits inside "Name (MRN)" text, so match it by substring.
    expect(within(dialog).getByText(/MC-2026-000001/)).toBeInTheDocument()
    expect(within(dialog).getByText(/MC-2026-000002/)).toBeInTheDocument()
    await user.type(
      screen.getByLabelText('Reason for your decision'),
      'Two different people share the name.',
    )
    await user.click(
      screen.getByRole('button', { name: 'Register as a different person' }),
    )
    await waitFor(() =>
      expect(resolveDuplicateReview).toHaveBeenCalledTimes(2),
    )
    expect(resolveDuplicateReview).toHaveBeenNthCalledWith(
      1,
      '11111111-1111-1111-1111-111111111111',
      {
        duplicate_review_id: '33333333-3333-3333-3333-333333333333',
        decision: 'different_person',
        reason: 'Two different people share the name.',
      },
    )
    expect(resolveDuplicateReview).toHaveBeenNthCalledWith(
      2,
      '22222222-2222-2222-2222-222222222222',
      {
        duplicate_review_id: '44444444-4444-4444-4444-444444444444',
        decision: 'different_person',
        reason: 'Two different people share the name.',
      },
    )
    await waitFor(() =>
      expect(registerPatient).toHaveBeenNthCalledWith(2, {
        ...registrationInput,
        duplicate_review_ids: [
          '33333333-3333-3333-3333-333333333333',
          '44444444-4444-4444-4444-444444444444',
        ],
      }),
    )
    expect(await screen.findByText('Patient registered.')).toBeInTheDocument()
  })
})
