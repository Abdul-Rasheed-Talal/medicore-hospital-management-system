import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import PrescriptionDetailPage from '@/pages/PrescriptionDetailPage'
import { ApiError } from '@/lib/api'
import {
  cancelPrescription,
  finalizePrescription,
  getPrescription,
  updatePrescription,
  type Prescription,
} from '@/lib/prescriptions'
import type { SessionUser } from '@/context/AuthContext'

vi.mock('@/lib/prescriptions', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/prescriptions')>()
  return {
    ...original,
    getPrescription: vi.fn(),
    updatePrescription: vi.fn(),
    finalizePrescription: vi.fn(),
    cancelPrescription: vi.fn(),
  }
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

const PRESCRIPTION_ID = '99999999-9999-9999-9999-999999999999'

function prescription(overrides: Partial<Prescription> = {}): Prescription {
  return {
    id: PRESCRIPTION_ID,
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

function renderPage() {
  return render(
    <MemoryRouter initialEntries={[`/prescriptions/${PRESCRIPTION_ID}`]}>
      <Routes>
        <Route path="prescriptions/:id" element={<PrescriptionDetailPage />} />
      </Routes>
    </MemoryRouter>,
  )
}

beforeEach(() => {
  vi.mocked(getPrescription).mockReset()
  vi.mocked(updatePrescription).mockReset()
  vi.mocked(finalizePrescription).mockReset()
  vi.mocked(cancelPrescription).mockReset()
  currentUser = doctorUser
})

describe('PrescriptionDetailPage — view (US3, P-12)', () => {
  it('shows the structured fields, patient MRN + name and encounter context', async () => {
    vi.mocked(getPrescription).mockResolvedValue(prescription())
    renderPage()
    await waitFor(() =>
      expect(screen.getByText('Paracetamol')).toBeInTheDocument(),
    )
    expect(screen.getByText(/Ahmed Raza/)).toBeInTheDocument()
    expect(screen.getByText(/MC-2026-000001/)).toBeInTheDocument()
    // Prescriber in the header line and the details list.
    expect(screen.getAllByText(/Dr Sara Khan/).length).toBeGreaterThan(0)
    // Encounter context only — status + datetime, no notes/diagnoses.
    expect(screen.getByText(/Finalized/)).toBeInTheDocument()
    expect(document.body.textContent).not.toMatch(
      /national_id|CNIC|B-Form|Clinical notes|diagnos/i,
    )
  })

  it('shows a load error when the prescription cannot be loaded', async () => {
    vi.mocked(getPrescription).mockRejectedValue(
      new ApiError(403, 'You do not have permission to perform this action.'),
    )
    renderPage()
    expect(
      await screen.findByText(
        'You do not have permission to perform this action.',
      ),
    ).toBeInTheDocument()
  })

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
    expect(vi.mocked(getPrescription)).not.toHaveBeenCalled()
  })
})

describe('PrescriptionDetailPage — draft edit, finalise, cancel (US2)', () => {
  it('prefills the edit form from the loaded draft', async () => {
    vi.mocked(getPrescription).mockResolvedValue(prescription())
    renderPage()
    // Effect-derived prefill: waitFor the value, never assert
    // synchronously after text appears (M6 flaky-test lesson).
    await waitFor(() =>
      expect(screen.getByLabelText('Medication name')).toHaveValue(
        'Paracetamol',
      ),
    )
    await waitFor(() =>
      expect(screen.getByLabelText('Dosage')).toHaveValue('1 tablet'),
    )
    await waitFor(() =>
      expect(screen.getByLabelText(/Instructions/)).toHaveValue('After meals'),
    )
  })

  it('saves draft edits with PATCH', async () => {
    vi.mocked(getPrescription).mockResolvedValue(prescription())
    vi.mocked(updatePrescription).mockResolvedValue(
      prescription({ dosage: '2 tablets' }),
    )
    const user = userEvent.setup()
    renderPage()
    await waitFor(() =>
      expect(screen.getByLabelText('Dosage')).toHaveValue('1 tablet'),
    )
    await user.clear(screen.getByLabelText('Dosage'))
    await user.type(screen.getByLabelText('Dosage'), '2 tablets')
    await user.click(screen.getByRole('button', { name: 'Save changes' }))
    await waitFor(() =>
      expect(vi.mocked(updatePrescription)).toHaveBeenCalledWith(
        PRESCRIPTION_ID,
        expect.objectContaining({ dosage: '2 tablets' }),
      ),
    )
    expect(await screen.findByText(/Changes saved/)).toBeInTheDocument()
  })

  it('surfaces backend field errors on edit verbatim', async () => {
    vi.mocked(getPrescription).mockResolvedValue(prescription())
    vi.mocked(updatePrescription).mockRejectedValue(
      new ApiError(400, 'dosage: This field may not be blank.', {
        dosage: ['This field may not be blank.'],
      }),
    )
    const user = userEvent.setup()
    renderPage()
    await waitFor(() =>
      expect(screen.getByLabelText('Dosage')).toHaveValue('1 tablet'),
    )
    await user.clear(screen.getByLabelText('Dosage'))
    await user.click(screen.getByRole('button', { name: 'Save changes' }))
    expect(
      await screen.findByText('This field may not be blank.'),
    ).toBeInTheDocument()
  })

  it('typed edits survive a same-record refetch (form-sync discipline)', async () => {
    // First load, then a refetch of the SAME record (e.g. after a
    // failed action reload) must not wipe typed-but-unsaved edits.
    vi.mocked(getPrescription).mockResolvedValue(prescription())
    vi.mocked(finalizePrescription).mockRejectedValue(
      new ApiError(400, 'Something refused the finalise.'),
    )
    const user = userEvent.setup()
    renderPage()
    await waitFor(() =>
      expect(screen.getByLabelText('Dosage')).toHaveValue('1 tablet'),
    )
    await user.clear(screen.getByLabelText('Dosage'))
    await user.type(screen.getByLabelText('Dosage'), '2 tablets')
    // A failed finalise leaves the page on the same record; the
    // typed edit must still be there afterwards.
    await user.click(
      screen.getByRole('button', { name: 'Finalize prescription' }),
    )
    expect(
      await screen.findByText('Something refused the finalise.'),
    ).toBeInTheDocument()
    expect(screen.getByLabelText('Dosage')).toHaveValue('2 tablets')
  })

  it('finalises a draft', async () => {
    vi.mocked(getPrescription).mockResolvedValue(prescription())
    vi.mocked(finalizePrescription).mockResolvedValue(
      prescription({
        status: 'Finalized',
        finalised_by: 'doctor1',
        finalised_at: anHourAgo(),
      }),
    )
    const user = userEvent.setup()
    renderPage()
    await waitFor(() =>
      expect(screen.getByText('Paracetamol')).toBeInTheDocument(),
    )
    await user.click(
      screen.getByRole('button', { name: 'Finalize prescription' }),
    )
    await waitFor(() =>
      expect(vi.mocked(finalizePrescription)).toHaveBeenCalledWith(
        PRESCRIPTION_ID,
      ),
    )
    expect(
      await screen.findByText(/Prescription finalised/),
    ).toBeInTheDocument()
    // Finalized is read-only: no edit form, no finalise button.
    expect(screen.queryByLabelText('Dosage')).not.toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'Finalize prescription' }),
    ).not.toBeInTheDocument()
  })

  it('cancels a draft with a reason', async () => {
    vi.mocked(getPrescription).mockResolvedValue(prescription())
    vi.mocked(cancelPrescription).mockResolvedValue(
      prescription({
        status: 'Cancelled',
        cancelled_by: 'doctor1',
        cancelled_at: anHourAgo(),
        cancellation_reason: 'Wrong medication',
      }),
    )
    const user = userEvent.setup()
    renderPage()
    await waitFor(() =>
      expect(screen.getByText('Paracetamol')).toBeInTheDocument(),
    )
    await user.type(
      screen.getByLabelText('Cancellation reason'),
      'Wrong medication',
    )
    await user.click(
      screen.getByRole('button', { name: 'Cancel prescription' }),
    )
    await waitFor(() =>
      expect(vi.mocked(cancelPrescription)).toHaveBeenCalledWith(
        PRESCRIPTION_ID,
        'Wrong medication',
      ),
    )
    expect(
      await screen.findByText(/Prescription cancelled/),
    ).toBeInTheDocument()
    expect(screen.getByText(/Wrong medication/)).toBeInTheDocument()
  })

  it('requires a cancellation reason', async () => {
    vi.mocked(getPrescription).mockResolvedValue(prescription())
    const user = userEvent.setup()
    renderPage()
    await waitFor(() =>
      expect(screen.getByText('Paracetamol')).toBeInTheDocument(),
    )
    await user.click(
      screen.getByRole('button', { name: 'Cancel prescription' }),
    )
    expect(
      await screen.findByText('A reason is required to cancel a prescription.'),
    ).toBeInTheDocument()
    expect(vi.mocked(cancelPrescription)).not.toHaveBeenCalled()
  })
})

describe('PrescriptionDetailPage — terminal states (P-03, P-07)', () => {
  it('a Finalized prescription is read-only except cancel', async () => {
    vi.mocked(getPrescription).mockResolvedValue(
      prescription({
        status: 'Finalized',
        finalised_by: 'doctor1',
        finalised_at: anHourAgo(),
      }),
    )
    renderPage()
    await waitFor(() =>
      expect(screen.getByText('Paracetamol')).toBeInTheDocument(),
    )
    expect(screen.queryByLabelText('Dosage')).not.toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'Save changes' }),
    ).not.toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'Finalize prescription' }),
    ).not.toBeInTheDocument()
    // Cancel-with-reason remains (change = cancel + reissue).
    expect(screen.getByLabelText('Cancellation reason')).toBeInTheDocument()
    expect(screen.getByText(/finalised by doctor1/i)).toBeInTheDocument()
  })

  it('a Cancelled prescription is fully read-only with the reason shown', async () => {
    vi.mocked(getPrescription).mockResolvedValue(
      prescription({
        status: 'Cancelled',
        cancelled_by: 'doctor1',
        cancelled_at: anHourAgo(),
        cancellation_reason: 'Patient allergic — reissued',
      }),
    )
    renderPage()
    await waitFor(() =>
      expect(screen.getByText('Paracetamol')).toBeInTheDocument(),
    )
    expect(screen.getByText(/Patient allergic — reissued/)).toBeInTheDocument()
    expect(screen.queryByLabelText('Dosage')).not.toBeInTheDocument()
    expect(
      screen.queryByLabelText('Cancellation reason'),
    ).not.toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'Cancel prescription' }),
    ).not.toBeInTheDocument()
  })

  it('has no safety, dispensing or print UI (P-08, P-09, P-10)', async () => {
    vi.mocked(getPrescription).mockResolvedValue(
      prescription({ status: 'Finalized', finalised_by: 'doctor1' }),
    )
    renderPage()
    await waitFor(() =>
      expect(screen.getByText('Paracetamol')).toBeInTheDocument(),
    )
    expect(document.body.textContent).not.toMatch(
      /print|dispense|interaction|allergy check|warning/i,
    )
  })
})
