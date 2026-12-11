/**
 * Laboratory tests round (Spec 007, M6-T05): frontend gap analysis
 * for the request detail page.
 *
 * The T04 suite covers the detail display, the advance flow, result
 * entry on In-progress, corrections, cancel, the form-sync probe,
 * and the Doctor read-only view plus the Admin gate. This file
 * closes the gaps a re-read of the page against Spec 007 turned up:
 *
 * - US2-3 / T03 judgement call #2 (panel): the result-entry form
 *   is shown on a Completed request too, and a second result can be
 *   entered there — the request stays Completed with two results.
 * - US2-5: a backend business-rule error on advance (not a field
 *   error) is surfaced as alert text.
 * - US2-6: a backend field error on cancel is surfaced.
 * - FR-015c: a backend field error on a correction is surfaced, and
 *   the correction form works for the unit field (prefill switches
 *   with the field).
 * - Judgement call #1 (T04): the advance form prefills the specimen
 *   type from the loaded request.
 * - Judgement call #4 (T04): an entered collected_at is sent with
 *   the advance.
 * - Permissions table: the requesting Doctor sees the cancel form
 *   on their own open request (cancel-own), with no advance or
 *   result-entry actions.
 * - Permissions table: Billing, Pharmacist, Nurse, and Receptionist
 *   see no lab access and make no lab API call (T04 covered Admin
 *   only on this page).
 * - L-05: a Cancelled request shows who cancelled it, when, and
 *   why — and offers no cancel form.
 * - US2-3: a request with no results yet says so.
 */

import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import LabRequestDetailPage from '@/pages/LabRequestDetailPage'
import { ApiError } from '@/lib/api'
import {
  advanceLabRequest,
  cancelLabRequest,
  createResultCorrection,
  enterLabResult,
  getLabRequest,
  type LabRequest,
  type LabResult,
} from '@/lib/laboratory'
import type { SessionUser } from '@/context/AuthContext'

vi.mock('@/lib/laboratory', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/laboratory')>()
  return {
    ...original,
    getLabRequest: vi.fn(),
    advanceLabRequest: vi.fn(),
    cancelLabRequest: vi.fn(),
    enterLabResult: vi.fn(),
    createResultCorrection: vi.fn(),
  }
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

const REQUEST_ID = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee'

function labResult(overrides: Partial<LabResult> = {}): LabResult {
  return {
    id: 'ffffffff-ffff-ffff-ffff-ffffffffffff',
    value: '5.2',
    unit: '10^9/L',
    reference_range: '4.0–11.0',
    author: 'labtech1',
    entered_at: anHourAgo(),
    approved_by: null,
    approved_at: null,
    approval_status: 'Not required',
    corrections: [],
    created_at: anHourAgo(),
    ...overrides,
  }
}

function labRequest(overrides: Partial<LabRequest> = {}): LabRequest {
  return {
    id: REQUEST_ID,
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

function renderDetail() {
  return render(
    <MemoryRouter initialEntries={[`/lab/${REQUEST_ID}`]}>
      <Routes>
        <Route path="/lab/:id" element={<LabRequestDetailPage />} />
      </Routes>
    </MemoryRouter>,
  )
}

beforeEach(() => {
  vi.mocked(getLabRequest).mockReset()
  vi.mocked(advanceLabRequest).mockReset()
  vi.mocked(cancelLabRequest).mockReset()
  vi.mocked(enterLabResult).mockReset()
  vi.mocked(createResultCorrection).mockReset()
  currentUser = labUser
})

describe('LabRequestDetailPage gaps — panel result on Completed (US2-3, T03 #2)', () => {
  it('shows the result-entry form on a Completed request and a second result keeps it Completed', async () => {
    const first = labResult()
    const second = labResult({
      id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      value: '11.5',
      unit: 'g/dL',
      reference_range: '12.0–15.5',
    })
    vi.mocked(getLabRequest)
      .mockResolvedValueOnce(
        labRequest({ status: 'Completed', results: [first] }),
      )
      .mockResolvedValue(
        labRequest({ status: 'Completed', results: [first, second] }),
      )
    vi.mocked(enterLabResult).mockResolvedValue(second)
    const user = userEvent.setup()
    renderDetail()
    await waitFor(() =>
      expect(screen.getByText('Complete blood count')).toBeInTheDocument(),
    )
    // The panel form is offered on Completed, with the panel wording.
    expect(
      screen.getByRole('form', { name: 'Enter a result' }),
    ).toBeInTheDocument()
    expect(
      screen.getByText(/A further result may be added afterwards/),
    ).toBeInTheDocument()
    await user.type(screen.getByLabelText('Result value'), '11.5')
    await user.type(screen.getByLabelText('Unit'), 'g/dL')
    await user.type(screen.getByLabelText('Reference range'), '12.0–15.5')
    await user.click(screen.getByRole('button', { name: 'Enter result' }))
    await waitFor(() =>
      expect(vi.mocked(enterLabResult)).toHaveBeenCalledWith(REQUEST_ID, {
        value: '11.5',
        unit: 'g/dL',
        reference_range: '12.0–15.5',
      }),
    )
    await waitFor(() =>
      expect(screen.getByText('11.5')).toBeInTheDocument(),
    )
    expect(screen.getByText('Result entered.')).toBeInTheDocument()
    // Both results listed; the request is still Completed.
    expect(screen.getByText('5.2')).toBeInTheDocument()
    expect(screen.getByText('11.5')).toBeInTheDocument()
    expect(screen.getByText('Completed')).toBeInTheDocument()
  })
})

describe('LabRequestDetailPage gaps — error paths (US2-5, US2-6, FR-015c)', () => {
  it('surfaces a backend business-rule error when advancing', async () => {
    vi.mocked(getLabRequest).mockResolvedValue(labRequest())
    vi.mocked(advanceLabRequest).mockRejectedValue(
      new ApiError(400, 'Cannot move a request from Requested to Received.'),
    )
    const user = userEvent.setup()
    renderDetail()
    await waitFor(() =>
      expect(screen.getByText('Complete blood count')).toBeInTheDocument(),
    )
    await user.type(screen.getByLabelText('Specimen type'), 'Venous blood')
    await user.click(screen.getByRole('button', { name: 'Mark collected' }))
    await waitFor(() =>
      expect(
        screen.getByText('Cannot move a request from Requested to Received.'),
      ).toBeInTheDocument(),
    )
  })

  it('surfaces a backend field error when cancelling', async () => {
    vi.mocked(getLabRequest).mockResolvedValue(labRequest())
    vi.mocked(cancelLabRequest).mockRejectedValue(
      new ApiError(400, 'Invalid reason.', {
        reason: ['A reason is required to cancel a request.'],
      }),
    )
    const user = userEvent.setup()
    renderDetail()
    await waitFor(() =>
      expect(screen.getByText('Complete blood count')).toBeInTheDocument(),
    )
    await user.type(
      screen.getByLabelText('Cancellation reason'),
      'Ordered in error.',
    )
    await user.click(screen.getByRole('button', { name: 'Cancel request' }))
    await waitFor(() =>
      expect(
        screen.getByText(/reason: A reason is required to cancel a request\./),
      ).toBeInTheDocument(),
    )
  })

  it('surfaces a backend field error on a correction', async () => {
    vi.mocked(getLabRequest).mockResolvedValue(
      labRequest({ status: 'Completed', results: [labResult()] }),
    )
    vi.mocked(createResultCorrection).mockRejectedValue(
      new ApiError(400, 'Invalid correction.', {
        new_value: ['The corrected value cannot be blank.'],
      }),
    )
    const user = userEvent.setup()
    renderDetail()
    await waitFor(() =>
      expect(screen.getByText('Complete blood count')).toBeInTheDocument(),
    )
    const form = screen.getByRole('form', {
      name: 'Record a correction for result 5.2 10^9/L',
    })
    // The client-side blank check would stop an empty value, so type
    // a value and let the backend refuse it instead. The input is
    // prefilled with the current value, so typing appends to it.
    await user.type(within(form).getByLabelText('Corrected value'), '9.9')
    await user.type(
      screen.getByLabelText('Reason for the correction'),
      'Rechecked.',
    )
    await user.click(screen.getByRole('button', { name: 'Record correction' }))
    await waitFor(() =>
      expect(
        screen.getByText('The corrected value cannot be blank.'),
      ).toBeInTheDocument(),
    )
  })

  it('lets Lab staff correct the unit field, prefilled from the result', async () => {
    vi.mocked(getLabRequest).mockResolvedValue(
      labRequest({ status: 'Completed', results: [labResult()] }),
    )
    vi.mocked(createResultCorrection).mockResolvedValue({
      id: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
      field: 'unit',
      old_value: '10^9/L',
      new_value: '10^3/uL',
      author: 'labtech1',
      reason: 'Unit as printed.',
      created_at: anHourAgo(),
    })
    const user = userEvent.setup()
    renderDetail()
    await waitFor(() =>
      expect(screen.getByText('Complete blood count')).toBeInTheDocument(),
    )
    await user.selectOptions(screen.getByLabelText('What to correct'), 'unit')
    const valueInput = screen.getByLabelText('Corrected value')
    // Prefill switches with the field: the unit, not the value.
    // Wait for it — the prefill is effect-derived state (same
    // flake shape as the specimen-type prefill, M6-T06).
    await waitFor(() =>
      expect(valueInput).toHaveValue('10^9/L'),
    )
    await user.clear(valueInput)
    await user.type(valueInput, '10^3/uL')
    await user.type(
      screen.getByLabelText('Reason for the correction'),
      'Unit as printed.',
    )
    await user.click(screen.getByRole('button', { name: 'Record correction' }))
    await waitFor(() =>
      expect(vi.mocked(createResultCorrection)).toHaveBeenCalledWith(
        'ffffffff-ffff-ffff-ffff-ffffffffffff',
        { field: 'unit', new_value: '10^3/uL', reason: 'Unit as printed.' },
      ),
    )
  })
})

describe('LabRequestDetailPage gaps — advance form (T04 #1, #4)', () => {
  it('prefills the specimen type from the loaded request', async () => {
    vi.mocked(getLabRequest).mockResolvedValue(
      labRequest({ specimen_type: 'Venous blood' }),
    )
    renderDetail()
    await waitFor(() =>
      expect(screen.getByText('Complete blood count')).toBeInTheDocument(),
    )
    // The prefill is effect-derived state (judgement call #1): the
    // request text appearing does not prove the effect has run yet,
    // so wait for the prefilled value instead of asserting it
    // synchronously — asserting here flaked in full-suite runs
    // (M6-T06: failed 4 of 5 runs before this fix, passed alone
    // every time).
    await waitFor(() =>
      expect(screen.getByLabelText('Specimen type')).toHaveValue(
        'Venous blood',
      ),
    )
  })

  it('sends an entered collected_at with the advance', async () => {
    vi.mocked(getLabRequest).mockResolvedValue(labRequest())
    vi.mocked(advanceLabRequest).mockResolvedValue(
      labRequest({ status: 'Collected', specimen_type: 'Venous blood' }),
    )
    const user = userEvent.setup()
    renderDetail()
    await waitFor(() =>
      expect(screen.getByText('Complete blood count')).toBeInTheDocument(),
    )
    await user.type(screen.getByLabelText('Specimen type'), 'Venous blood')
    const collectedAt = screen.getByLabelText(
      'Collected at (optional — defaults to now)',
    )
    // A datetime-local value, derived from the clock at run time.
    const past = new Date(Date.now() - 3600_000)
    const local = [
      past.getFullYear(),
      String(past.getMonth() + 1).padStart(2, '0'),
      String(past.getDate()).padStart(2, '0'),
    ].join('-')
    const time = [
      String(past.getHours()).padStart(2, '0'),
      String(past.getMinutes()).padStart(2, '0'),
    ].join(':')
    await user.type(collectedAt, `${local}T${time}`)
    await user.click(screen.getByRole('button', { name: 'Mark collected' }))
    await waitFor(() =>
      expect(vi.mocked(advanceLabRequest)).toHaveBeenCalledWith(
        REQUEST_ID,
        expect.objectContaining({
          status: 'Collected',
          specimen_type: 'Venous blood',
          collected_at: `${local}T${time}`,
        }),
      ),
    )
  })
})

describe('LabRequestDetailPage gaps — Doctor cancel-own (US2-6)', () => {
  it('a Doctor sees the cancel form on their own open request, with no advance or result-entry actions', async () => {
    currentUser = doctorUser
    vi.mocked(getLabRequest).mockResolvedValue(labRequest())
    const user = userEvent.setup()
    renderDetail()
    await waitFor(() =>
      expect(screen.getByText('Complete blood count')).toBeInTheDocument(),
    )
    expect(
      screen.getByRole('form', { name: 'Cancel request' }),
    ).toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: /Mark (collected|received|in-progress)/ }),
    ).not.toBeInTheDocument()
    expect(
      screen.queryByRole('form', { name: 'Enter a result' }),
    ).not.toBeInTheDocument()
    await user.type(
      screen.getByLabelText('Cancellation reason'),
      'Wrong test ordered.',
    )
    vi.mocked(cancelLabRequest).mockResolvedValue(
      labRequest({
        status: 'Cancelled',
        cancelled_by: 'doctor1',
        cancellation_reason: 'Wrong test ordered.',
      }),
    )
    await user.click(screen.getByRole('button', { name: 'Cancel request' }))
    await waitFor(() =>
      expect(vi.mocked(cancelLabRequest)).toHaveBeenCalledWith(
        REQUEST_ID,
        'Wrong test ordered.',
      ),
    )
    expect(screen.getByText('Request cancelled.')).toBeInTheDocument()
  })
})

describe('LabRequestDetailPage gaps — role gates and states', () => {
  it.each(['billing', 'pharmacist', 'nurse', 'receptionist'])(
    '%s sees no lab access and makes no lab API call',
    async (role) => {
      currentUser = {
        ...doctorUser,
        id: 9,
        username: `${role}1`,
        role,
      }
      renderDetail()
      await waitFor(() =>
        expect(
          screen.getByText('Your role has no lab access in v1.'),
        ).toBeInTheDocument(),
      )
      expect(vi.mocked(getLabRequest)).not.toHaveBeenCalled()
    },
  )

  it('a Cancelled request shows who cancelled it, when, and why — and no cancel form', async () => {
    vi.mocked(getLabRequest).mockResolvedValue(
      labRequest({
        status: 'Cancelled',
        cancelled_by: 'labtech1',
        cancelled_at: anHourAgo(),
        cancellation_reason: 'Wrong test ordered.',
      }),
    )
    renderDetail()
    await waitFor(() =>
      expect(screen.getByText('Complete blood count')).toBeInTheDocument(),
    )
    expect(screen.getByText(/Wrong test ordered\./)).toBeInTheDocument()
    expect(screen.getByText(/labtech1/)).toBeInTheDocument()
    expect(
      screen.queryByRole('form', { name: 'Cancel request' }),
    ).not.toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: /Mark (collected|received|in-progress)/ }),
    ).not.toBeInTheDocument()
  })

  it('a request with no results yet says so', async () => {
    vi.mocked(getLabRequest).mockResolvedValue(labRequest())
    renderDetail()
    await waitFor(() =>
      expect(screen.getByText('Complete blood count')).toBeInTheDocument(),
    )
    expect(screen.getByText('No results entered yet.')).toBeInTheDocument()
    // No approval status is shown before any result exists (L-10).
    expect(document.body.textContent).not.toMatch(/Not required/)
  })
})
