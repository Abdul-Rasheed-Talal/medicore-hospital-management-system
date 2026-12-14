/**
 * Prescription tests round (Spec 006, M7-T05): frontend gap analysis
 * for the detail page. T04 already covers view, load error, every
 * non-Doctor role gate with zero API calls, edit prefill/save/field
 * errors, form-sync no-wipe, finalise, cancel Draft, reason
 * required, Finalized/Cancelled read-only states, and absence of
 * safety/dispensing/print UI. This file closes: cancelling a
 * Finalized prescription end to end (P-03 cancel-and-reissue arm),
 * cancel backend error surfacing verbatim, and clearing
 * instructions to empty on edit (P-01).
 */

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


describe('PrescriptionDetailPage — cancel Finalized (P-03, P-07)', () => {
  it('cancels a Finalized prescription with a reason end to end', async () => {
    vi.mocked(getPrescription).mockResolvedValue(
      prescription({
        status: 'Finalized',
        finalised_by: 'doctor1',
        finalised_at: anHourAgo(),
      }),
    )
    vi.mocked(cancelPrescription).mockResolvedValue(
      prescription({
        status: 'Cancelled',
        finalised_by: 'doctor1',
        finalised_at: anHourAgo(),
        cancelled_by: 'doctor1',
        cancelled_at: anHourAgo(),
        cancellation_reason: 'Changed treatment plan',
      }),
    )
    const user = userEvent.setup()
    renderPage()
    await waitFor(() =>
      expect(screen.getByText('Paracetamol')).toBeInTheDocument(),
    )
    await user.type(
      screen.getByLabelText('Cancellation reason'),
      'Changed treatment plan',
    )
    await user.click(
      screen.getByRole('button', { name: 'Cancel prescription' }),
    )
    await waitFor(() =>
      expect(vi.mocked(cancelPrescription)).toHaveBeenCalledWith(
        PRESCRIPTION_ID,
        'Changed treatment plan',
      ),
    )
    expect(
      await screen.findByText(/Prescription cancelled/),
    ).toBeInTheDocument()
    expect(screen.getByText(/Changed treatment plan/)).toBeInTheDocument()
    // Terminal: no cancel form remains.
    expect(
      screen.queryByLabelText('Cancellation reason'),
    ).not.toBeInTheDocument()
  })

  it('surfaces a cancel backend error verbatim and stays Finalized', async () => {
    vi.mocked(getPrescription).mockResolvedValue(
      prescription({
        status: 'Finalized',
        finalised_by: 'doctor1',
        finalised_at: anHourAgo(),
      }),
    )
    vi.mocked(cancelPrescription).mockRejectedValue(
      new ApiError(400, 'A Cancelled prescription cannot be cancelled.'),
    )
    const user = userEvent.setup()
    renderPage()
    await waitFor(() =>
      expect(screen.getByText('Paracetamol')).toBeInTheDocument(),
    )
    await user.type(
      screen.getByLabelText('Cancellation reason'),
      'Duplicate entry',
    )
    await user.click(
      screen.getByRole('button', { name: 'Cancel prescription' }),
    )
    expect(
      await screen.findByText(
        'A Cancelled prescription cannot be cancelled.',
      ),
    ).toBeInTheDocument()
    // Still Finalized: cancel form remains, no cancelled banner.
    expect(screen.getByLabelText('Cancellation reason')).toBeInTheDocument()
    expect(screen.queryByText(/Prescription cancelled/)).not.toBeInTheDocument()
  })

  it('clearing instructions on edit sends null (P-01 optional)', async () => {
    vi.mocked(getPrescription).mockResolvedValue(prescription())
    vi.mocked(updatePrescription).mockResolvedValue(
      prescription({ instructions: '' }),
    )
    const user = userEvent.setup()
    renderPage()
    await waitFor(() =>
      expect(screen.getByLabelText('Instructions (optional)')).toHaveValue(
        'After meals',
      ),
    )
    await user.clear(screen.getByLabelText('Instructions (optional)'))
    await user.click(screen.getByRole('button', { name: 'Save changes' }))
    await waitFor(() =>
      expect(vi.mocked(updatePrescription)).toHaveBeenCalledWith(
        PRESCRIPTION_ID,
        expect.objectContaining({ instructions: null }),
      ),
    )
  })
})
