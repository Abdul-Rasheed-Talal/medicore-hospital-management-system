import { describe, expect, it, vi, beforeEach } from 'vitest'
import {
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import PatientProfilePage from '@/pages/PatientProfilePage'
import { ApiError } from '@/lib/api'
import {
  changePatientStatus,
  correctPatient,
  getPatient,
  listCorrections,
  listDuplicates,
  listPatients,
  mergePatients,
} from '@/lib/patients'
import { listEncounters, formatEncounterDateTime } from '@/lib/encounters'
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
    getPatient: vi.fn(),
    listCorrections: vi.fn(),
    listDuplicates: vi.fn(),
    correctPatient: vi.fn(),
    changePatientStatus: vi.fn(),
    mergePatients: vi.fn(),
    listPatients: vi.fn(),
  }
})

vi.mock('@/lib/encounters', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/encounters')>()
  return { ...original, listEncounters: vi.fn() }
})

const receptionistUser: SessionUser = {
  id: 1,
  username: 'receptionist1',
  first_name: 'Receptionist',
  last_name: '',
  role: 'receptionist',
  must_change_password: false,
}

const adminUser: SessionUser = {
  ...receptionistUser,
  id: 4,
  username: 'admin',
  role: 'admin',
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

const PATIENT_ID = '11111111-1111-1111-1111-111111111111'

const patientDetail = {
  id: PATIENT_ID,
  mrn: 'MC-2026-000001',
  full_name: 'Ahmed Raza',
  date_of_birth: '1990-05-14',
  sex: 'Male',
  phone: '+923001234567',
  blood_group: 'O+',
  address: 'Street 4, Bhakkar',
  emergency_contact_name: 'Sara Raza',
  emergency_contact_phone: '+923001234568',
  national_id: '35202-1234567-1',
  national_id_masked: '*********5671',
  status: 'Active',
  created_by: 'receptionist1',
  created_at: '2026-11-29T00:00:00Z',
  updated_at: '2026-11-29T00:00:00Z',
  visit_history: [],
}

const doctorDetail = {
  ...patientDetail,
  national_id: undefined,
}

const correctionsPage = {
  count: 1,
  next: null,
  previous: null,
  results: [
    {
      id: '44444444-4444-4444-4444-444444444444',
      field: 'phone',
      old_value: '+923001234567',
      new_value: '+923009999999',
      author: 'receptionist1',
      created_at: '2026-11-29T01:00:00Z',
    },
  ],
}

const duplicatesPage = {
  count: 1,
  next: null,
  previous: null,
  results: [
    {
      id: '33333333-3333-3333-3333-333333333333',
      patient_id: PATIENT_ID,
      mrn: 'MC-2026-000001',
      full_name: 'Ahmed Raza',
      date_of_birth: '1990-05-14',
      matched_on: 'name_dob',
      is_blocking: true,
      decision: 'different_person',
      decided_by: 'receptionist1',
      decided_at: '2026-11-29T01:00:00Z',
      reason: 'Different person, same name.',
      created_at: '2026-11-29T00:30:00Z',
    },
  ],
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={[`/patients/${PATIENT_ID}`]}>
      <Routes>
        <Route path="/patients/:id" element={<PatientProfilePage />} />
      </Routes>
    </MemoryRouter>,
  )
}

describe('PatientProfilePage', () => {
  beforeEach(() => {
    currentUser = receptionistUser
    navigateMock.mockReset()
    vi.mocked(getPatient).mockReset().mockResolvedValue(patientDetail as never)
    vi.mocked(listCorrections)
      .mockReset()
      .mockResolvedValue(correctionsPage as never)
    vi.mocked(listDuplicates)
      .mockReset()
      .mockResolvedValue(duplicatesPage as never)
    vi.mocked(correctPatient).mockReset()
    vi.mocked(changePatientStatus).mockReset()
    vi.mocked(mergePatients).mockReset()
    vi.mocked(listPatients).mockReset()
    vi.mocked(listEncounters)
      .mockReset()
      .mockResolvedValue({
        count: 0,
        next: null,
        previous: null,
        results: [],
      } as never)
  })

  it('renders the patient summary with the full CNIC for Receptionist (US2, D-07)', async () => {
    renderPage()
    expect(await screen.findByText('Ahmed Raza')).toBeInTheDocument()
    expect(screen.getByText('MC-2026-000001')).toBeInTheDocument()
    // Full number for Receptionist; the masked form is what other
    // permitted roles see instead (covered by the Doctor test below).
    expect(screen.getByText('35202-1234567-1')).toBeInTheDocument()
    expect(screen.getByText('Active')).toBeInTheDocument()
    expect(screen.getByText('No visits recorded yet.')).toBeInTheDocument()
  })

  it('shows only the masked CNIC to Doctors and hides mutation controls (US2-4, D-07)', async () => {
    currentUser = doctorUser
    vi.mocked(getPatient).mockResolvedValue(doctorDetail as never)
    renderPage()
    expect(await screen.findByText('Ahmed Raza')).toBeInTheDocument()
    expect(screen.getByText('*********5671')).toBeInTheDocument()
    expect(screen.queryByText('35202-1234567-1')).not.toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'Save corrections' }),
    ).not.toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'Change status' }),
    ).not.toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'Merge records' }),
    ).not.toBeInTheDocument()
  })

  it('shows the correction and duplicate history (US3-4, US4-2)', async () => {
    renderPage()
    expect(await screen.findByText('Correction history')).toBeInTheDocument()
    const corrections = screen.getByRole('region', {
      name: 'Correction history',
    })
    expect(within(corrections).getByText('+923001234567')).toBeInTheDocument()
    expect(within(corrections).getByText('+923009999999')).toBeInTheDocument()
    expect(within(corrections).getByText('receptionist1')).toBeInTheDocument()
    const duplicates = screen.getByRole('region', {
      name: 'Duplicate history',
    })
    expect(
      within(duplicates).getByText('Name + date of birth'),
    ).toBeInTheDocument()
    expect(within(duplicates).getByText('Different person')).toBeInTheDocument()
    expect(
      within(duplicates).getByText('Different person, same name.'),
    ).toBeInTheDocument()
  })

  it('saves only the changed fields as corrections (US4-1)', async () => {
    const user = userEvent.setup()
    vi.mocked(correctPatient).mockResolvedValueOnce({
      ...patientDetail,
      phone: '+923009999999',
    } as never)
    renderPage()
    await screen.findByText('Ahmed Raza')
    const phoneInput = screen.getByLabelText('Phone')
    // The form fields are populated by a second effect after the patient
    // loads, so wait for the value instead of asserting immediately —
    // asserting on the first render races the effect (CI flake, PR #17).
    await waitFor(() =>
      expect(phoneInput).toHaveValue('+923001234567'),
    )
    await user.clear(phoneInput)
    await user.type(phoneInput, '+923009999999')
    await user.click(screen.getByRole('button', { name: 'Save corrections' }))
    await waitFor(() =>
      expect(correctPatient).toHaveBeenCalledWith(PATIENT_ID, {
        phone: '+923009999999',
      }),
    )
    expect(
      await screen.findByText('Corrections saved.'),
    ).toBeInTheDocument()
    expect(listCorrections).toHaveBeenCalledTimes(2)
  })

  it('does not call the API when nothing changed', async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('Ahmed Raza')
    // Wait for the form to be populated (same race as the test above)
    // before saving, or the diff sees empty fields as changes.
    await waitFor(() =>
      expect(screen.getByLabelText('Phone')).toHaveValue('+923001234567'),
    )
    await user.click(screen.getByRole('button', { name: 'Save corrections' }))
    expect(await screen.findByText('No changes to save.')).toBeInTheDocument()
    expect(correctPatient).not.toHaveBeenCalled()
  })

  it('changes status with a mandatory reason (FR-009)', async () => {
    const user = userEvent.setup()
    vi.mocked(changePatientStatus).mockResolvedValueOnce({
      ...patientDetail,
      status: 'Inactive',
    } as never)
    renderPage()
    await screen.findByText('Ahmed Raza')
    await user.selectOptions(
      screen.getByLabelText('New status'),
      'Inactive',
    )
    await user.click(screen.getByRole('button', { name: 'Change status' }))
    expect(
      await screen.findByText('A reason is required to change status.'),
    ).toBeInTheDocument()
    expect(changePatientStatus).not.toHaveBeenCalled()
    await user.type(
      screen.getByLabelText('Reason for status change'),
      'No longer attending.',
    )
    await user.click(screen.getByRole('button', { name: 'Change status' }))
    await waitFor(() =>
      expect(changePatientStatus).toHaveBeenCalledWith(PATIENT_ID, {
        status: 'Inactive',
        reason: 'No longer attending.',
      }),
    )
    expect(
      await screen.findByText('Status changed to Inactive.'),
    ).toBeInTheDocument()
  })

  it('keeps unsaved corrections when the status is changed (M5-T06)', async () => {
    const user = userEvent.setup()
    vi.mocked(changePatientStatus).mockResolvedValueOnce({
      ...patientDetail,
      status: 'Inactive',
    } as never)
    renderPage()
    await screen.findByText('Ahmed Raza')
    const phoneInput = screen.getByLabelText('Phone')
    // Wait for the form to be populated before typing (same race as
    // the "saves only the changed fields" test).
    await waitFor(() =>
      expect(phoneInput).toHaveValue('+923001234567'),
    )
    await user.clear(phoneInput)
    await user.type(phoneInput, '+923009999999')
    await user.selectOptions(
      screen.getByLabelText('New status'),
      'Inactive',
    )
    await user.type(
      screen.getByLabelText('Reason for status change'),
      'No longer attending.',
    )
    await user.click(screen.getByRole('button', { name: 'Change status' }))
    await waitFor(() =>
      expect(
        screen.getByText('Status changed to Inactive.'),
      ).toBeInTheDocument(),
    )
    // PROBE (M5-T06): the status change replaces the patient object,
    // and the form-sync effect re-runs on every patient change — the
    // typed-but-unsaved phone correction is silently wiped back to
    // the stored value. Same shape as the EncounterDetailPage bug
    // fixed in M5-T05.
    expect(phoneInput).toHaveValue('+923009999999')
  })

  it('merges a losing record by MRN for Admin only (US3-5)', async () => {
    const user = userEvent.setup()
    currentUser = adminUser
    const losing = {
      id: '22222222-2222-2222-2222-222222222222',
      mrn: 'MC-2026-000002',
      full_name: 'Bilal Ahmed',
      date_of_birth: '1985-03-02',
      sex: 'Male',
      phone: '+923001111111',
      blood_group: 'A+',
      status: 'Active',
      created_at: '2026-11-29T00:00:00Z',
    }
    vi.mocked(listPatients).mockResolvedValueOnce({
      count: 1,
      next: null,
      previous: null,
      results: [losing],
    } as never)
    vi.mocked(mergePatients).mockResolvedValueOnce({
      kept_mrn: 'MC-2026-000001',
      archived_mrn: 'MC-2026-000002',
    })
    renderPage()
    await screen.findByText('Ahmed Raza')
    await user.type(
      screen.getByLabelText('Losing patient MRN'),
      'MC-2026-000002',
    )
    await user.type(
      screen.getByLabelText('Reason for merge'),
      'Same person, duplicate record.',
    )
    await user.click(screen.getByRole('button', { name: 'Merge records' }))
    await waitFor(() =>
      expect(listPatients).toHaveBeenCalledWith({
        search: 'MC-2026-000002',
      }),
    )
    await waitFor(() =>
      expect(mergePatients).toHaveBeenCalledWith(PATIENT_ID, {
        losing_patient_id: '22222222-2222-2222-2222-222222222222',
        reason: 'Same person, duplicate record.',
      }),
    )
    expect(
      await screen.findByText('Merged MC-2026-000002 into MC-2026-000001.'),
    ).toBeInTheDocument()
  })

  it('hides the merge form from Receptionists (US3-5)', async () => {
    renderPage()
    expect(await screen.findByText('Ahmed Raza')).toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'Merge records' }),
    ).not.toBeInTheDocument()
  })

  it('denies patient access to Nurses in v1 (Spec 001 permissions)', async () => {
    currentUser = nurseUser
    renderPage()
    expect(
      await screen.findByText('Your role has no patient-search access in v1.'),
    ).toBeInTheDocument()
    expect(getPatient).not.toHaveBeenCalled()
  })

  it('shows a load failure instead of the profile', async () => {
    vi.mocked(getPatient).mockRejectedValueOnce(
      new ApiError(500, 'Could not load the patient.'),
    )
    renderPage()
    expect(
      await screen.findByText('Could not load the patient.'),
    ).toBeInTheDocument()
    expect(screen.queryByText('Ahmed Raza')).not.toBeInTheDocument()
  })

  it('validates corrections locally before calling the API (FR-003)', async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('Ahmed Raza')
    // Capture the inputs now: once a field error renders inside its
    // label, getByLabelText('Phone') no longer matches the label text.
    const phoneInput = screen.getByLabelText('Phone')
    const nationalIdInput = screen.getByLabelText('CNIC / B-Form number')
    await waitFor(() =>
      expect(phoneInput).toHaveValue('+923001234567'),
    )
    await user.clear(phoneInput)
    await user.type(phoneInput, '123')
    await user.click(screen.getByRole('button', { name: 'Save corrections' }))
    expect(
      await screen.findByText('Phone must be 9-15 digits, optional leading +.'),
    ).toBeInTheDocument()
    expect(correctPatient).not.toHaveBeenCalled()

    await user.clear(phoneInput)
    await user.type(phoneInput, '+923009999999')
    await user.clear(nationalIdInput)
    await user.type(nationalIdInput, '12345')
    await user.click(screen.getByRole('button', { name: 'Save corrections' }))
    expect(
      await screen.findByText(
        'CNIC / B-Form number must be exactly 13 digits.',
      ),
    ).toBeInTheDocument()
    expect(correctPatient).not.toHaveBeenCalled()
  })

  it('shows backend field errors when saving corrections (US4-1)', async () => {
    const user = userEvent.setup()
    vi.mocked(correctPatient).mockRejectedValueOnce(
      new ApiError(400, 'phone: Phone is invalid.', {
        phone: ['Phone is invalid.'],
      }),
    )
    renderPage()
    await screen.findByText('Ahmed Raza')
    const phoneInput = screen.getByLabelText('Phone')
    await waitFor(() =>
      expect(phoneInput).toHaveValue('+923001234567'),
    )
    await user.clear(phoneInput)
    await user.type(phoneInput, '+923009999999')
    await user.click(screen.getByRole('button', { name: 'Save corrections' }))
    expect(await screen.findByText('Phone is invalid.')).toBeInTheDocument()
  })

  it('shows a backend reason error when changing status (FR-009)', async () => {
    const user = userEvent.setup()
    vi.mocked(changePatientStatus).mockRejectedValueOnce(
      new ApiError(400, 'reason: A reason is required.', {
        reason: ['A reason is required when changing status.'],
      }),
    )
    renderPage()
    await screen.findByText('Ahmed Raza')
    await user.type(
      screen.getByLabelText('Reason for status change'),
      'No longer attending.',
    )
    await user.click(screen.getByRole('button', { name: 'Change status' }))
    expect(
      await screen.findByText('A reason is required when changing status.'),
    ).toBeInTheDocument()
  })

  it('requires an MRN and a reason before merging (US3-5)', async () => {
    const user = userEvent.setup()
    currentUser = adminUser
    renderPage()
    await screen.findByText('Ahmed Raza')
    await user.click(screen.getByRole('button', { name: 'Merge records' }))
    expect(
      await screen.findByText(
        'Enter the MRN of the record to merge into this one.',
      ),
    ).toBeInTheDocument()
    expect(listPatients).not.toHaveBeenCalled()
    await user.type(
      screen.getByLabelText('Losing patient MRN'),
      'MC-2026-000002',
    )
    await user.click(screen.getByRole('button', { name: 'Merge records' }))
    expect(
      await screen.findByText('A reason is required to merge patient records.'),
    ).toBeInTheDocument()
    expect(listPatients).not.toHaveBeenCalled()
  })

  it('reports a losing MRN that matches no patient (US3-5)', async () => {
    const user = userEvent.setup()
    currentUser = adminUser
    vi.mocked(listPatients).mockResolvedValueOnce({
      count: 0,
      next: null,
      previous: null,
      results: [],
    } as never)
    renderPage()
    await screen.findByText('Ahmed Raza')
    await user.type(
      screen.getByLabelText('Losing patient MRN'),
      'MC-2026-999999',
    )
    await user.type(
      screen.getByLabelText('Reason for merge'),
      'Same person, duplicate record.',
    )
    await user.click(screen.getByRole('button', { name: 'Merge records' }))
    expect(
      await screen.findByText('No patient found with that MRN.'),
    ).toBeInTheDocument()
    expect(mergePatients).not.toHaveBeenCalled()
  })
})

describe('PatientProfilePage — encounter history (Spec 005)', () => {
  beforeEach(() => {
    vi.mocked(getPatient).mockReset().mockResolvedValue(patientDetail as never)
    vi.mocked(listCorrections)
      .mockReset()
      .mockResolvedValue(correctionsPage as never)
    vi.mocked(listDuplicates)
      .mockReset()
      .mockResolvedValue(duplicatesPage as never)
    vi.mocked(listEncounters)
      .mockReset()
      .mockResolvedValue({
        count: 0,
        next: null,
        previous: null,
        results: [],
      } as never)
  })

  const encounterRow = {
    id: 'cccccccc-cccc-cccc-cccc-cccccccccccc',
    patient: {
      id: PATIENT_ID,
      mrn: 'MC-2026-000001',
      full_name: 'Ahmed Raza',
    },
    appointment: {
      id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      scheduled_start: new Date(Date.now() - 2 * 3600_000).toISOString(),
      status: 'Arrived',
    },
    clinician: { id: 2, username: 'doctor1', full_name: 'Dr Sara Khan' },
    encounter_datetime: new Date(Date.now() - 3600_000).toISOString(),
    reason_for_visit: 'Fever for three days',
    status: 'Finalized',
    created_at: new Date(Date.now() - 3600_000).toISOString(),
  }

  it('shows a Doctor their own encounters with the reason for visit', async () => {
    currentUser = doctorUser
    vi.mocked(listEncounters).mockResolvedValue({
      count: 1,
      next: null,
      previous: null,
      results: [encounterRow],
    } as never)
    renderPage()
    expect(await screen.findByText('Ahmed Raza')).toBeInTheDocument()
    expect(screen.getByText('Encounter history')).toBeInTheDocument()
    expect(screen.getByText('Fever for three days')).toBeInTheDocument()
    expect(screen.getByText(/Dr Sara Khan · Finalized/)).toBeInTheDocument()
    expect(
      screen.getByRole('link', {
        name: formatEncounterDateTime(encounterRow.encounter_datetime),
      }),
    ).toHaveAttribute(
      'href',
      '/encounters/cccccccc-cccc-cccc-cccc-cccccccccccc',
    )
    expect(vi.mocked(listEncounters)).toHaveBeenCalledWith({
      patient: PATIENT_ID,
    })
  })

  it('shows a Receptionist schedule context only — no reason for visit', async () => {
    currentUser = receptionistUser
    vi.mocked(listEncounters).mockResolvedValue({
      count: 1,
      next: null,
      previous: null,
      results: [encounterRow],
    } as never)
    renderPage()
    expect(await screen.findByText('Ahmed Raza')).toBeInTheDocument()
    expect(screen.getByText('Encounter history')).toBeInTheDocument()
    expect(screen.queryByText('Fever for three days')).not.toBeInTheDocument()
    expect(screen.getByText(/Dr Sara Khan · Finalized/)).toBeInTheDocument()
  })

  it('shows Admin no encounter history at all and makes no API call (E-12)', async () => {
    currentUser = adminUser
    renderPage()
    expect(await screen.findByText('Ahmed Raza')).toBeInTheDocument()
    expect(screen.queryByText('Encounter history')).not.toBeInTheDocument()
    expect(vi.mocked(listEncounters)).not.toHaveBeenCalled()
  })

  it('shows an empty state when the patient has no encounters', async () => {
    currentUser = doctorUser
    renderPage()
    expect(await screen.findByText('Ahmed Raza')).toBeInTheDocument()
    expect(screen.getByText('No encounters recorded yet.')).toBeInTheDocument()
  })
})
