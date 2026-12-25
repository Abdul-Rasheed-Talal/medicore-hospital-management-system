import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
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

describe('LabRequestDetailPage — detail (US1-6, US3-2, L-06)', () => {
  it('shows the request with MRN and name only, and encounter context only', async () => {
    vi.mocked(getLabRequest).mockResolvedValue(labRequest())
    renderDetail()
    await waitFor(() =>
      expect(screen.getByText('Complete blood count')).toBeInTheDocument(),
    )
    // Patient name and MRN share one header line, so match them as
    // substrings; the MRN is also in the Patient row.
    expect(screen.getByText(/Ahmed Raza/)).toBeInTheDocument()
    expect(screen.getByText(/MC-2026-000001/)).toBeInTheDocument()
    expect(screen.getByText('Requested')).toBeInTheDocument()
    // Encounter context: id, status, datetime — no notes, diagnosis,
    // or prescriptions (L-06). Status shares its line with the
    // datetime, so match it as a substring.
    expect(screen.getByText(/Finalized/)).toBeInTheDocument()
    expect(document.body.textContent).not.toMatch(
      /national_id|CNIC|B-Form|diagnosis|prescription|clinical notes/i,
    )
    // Lab staff never link out to the patient's full record.
    expect(document.querySelector('a[href^="/patients/"]')).toBeNull()
  })

  it('shows a load error when the request cannot be loaded', async () => {
    vi.mocked(getLabRequest).mockRejectedValue(
      new ApiError(404, 'Not found.'),
    )
    renderDetail()
    await waitFor(() =>
      expect(screen.getByText('Not found.')).toBeInTheDocument(),
    )
  })

  it('has no approval UI anywhere (L-10: no approval step in v1)', async () => {
    vi.mocked(getLabRequest).mockResolvedValue(
      labRequest({ status: 'Completed', results: [labResult()] }),
    )
    renderDetail()
    await waitFor(() =>
      expect(screen.getByText('Complete blood count')).toBeInTheDocument(),
    )
    expect(document.body.textContent).not.toMatch(/approve/i)
  })
})

describe('LabRequestDetailPage — advance (US2-1, US2-2, US2-5)', () => {
  it('lets Lab staff mark a request Collected with specimen details', async () => {
    vi.mocked(getLabRequest).mockResolvedValue(labRequest())
    vi.mocked(advanceLabRequest).mockResolvedValue(
      labRequest({ status: 'Collected', specimen_type: 'Venous blood' }),
    )
    const user = userEvent.setup()
    renderDetail()
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: /mark collected/i }),
      ).toBeInTheDocument(),
    )
    await user.type(screen.getByLabelText('Specimen type'), 'Venous blood')
    await user.click(screen.getByRole('button', { name: /mark collected/i }))
    await waitFor(() =>
      expect(vi.mocked(advanceLabRequest)).toHaveBeenCalledWith(
        REQUEST_ID,
        expect.objectContaining({
          status: 'Collected',
          specimen_type: 'Venous blood',
        }),
      ),
    )
    await waitFor(() =>
      expect(
        screen.getByText('Request marked Collected.'),
      ).toBeInTheDocument(),
    )
  })

  it('surfaces the backend error when specimen details are missing', async () => {
    vi.mocked(getLabRequest).mockResolvedValue(labRequest())
    vi.mocked(advanceLabRequest).mockRejectedValue(
      new ApiError(400, 'specimen_type: Specimen type is required at collection.', {
        specimen_type: ['Specimen type is required at collection.'],
      }),
    )
    const user = userEvent.setup()
    renderDetail()
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: /mark collected/i }),
      ).toBeInTheDocument(),
    )
    await user.click(screen.getByRole('button', { name: /mark collected/i }))
    await waitFor(() =>
      expect(
        screen.getByText('Specimen type is required at collection.'),
      ).toBeInTheDocument(),
    )
  })

  it('advances Collected to Received without specimen fields', async () => {
    vi.mocked(getLabRequest).mockResolvedValue(
      labRequest({
        status: 'Collected',
        specimen_type: 'Venous blood',
        collected_at: anHourAgo(),
        collected_by: 'labtech1',
      }),
    )
    vi.mocked(advanceLabRequest).mockResolvedValue(
      labRequest({ status: 'Received', specimen_type: 'Venous blood' }),
    )
    const user = userEvent.setup()
    renderDetail()
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: /mark received/i }),
      ).toBeInTheDocument(),
    )
    expect(screen.queryByLabelText('Specimen type')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /mark received/i }))
    await waitFor(() =>
      expect(vi.mocked(advanceLabRequest)).toHaveBeenCalledWith(
        REQUEST_ID,
        expect.objectContaining({ status: 'Received' }),
      ),
    )
  })

  it('offers no advance action on a Completed request (L-05: terminal)', async () => {
    vi.mocked(getLabRequest).mockResolvedValue(
      labRequest({ status: 'Completed', results: [labResult()] }),
    )
    renderDetail()
    await waitFor(() =>
      expect(screen.getByText('Complete blood count')).toBeInTheDocument(),
    )
    expect(
      screen.queryByRole('button', { name: /mark (collected|received|in-progress)/i }),
    ).not.toBeInTheDocument()
  })

describe('LabRequestDetailPage — result entry (US2-3, US2-4, L-07)', () => {
  it('lets Lab staff enter a result on an In-progress request', async () => {
    vi.mocked(getLabRequest).mockResolvedValue(
      labRequest({ status: 'In-progress' }),
    )
    vi.mocked(enterLabResult).mockResolvedValue(labResult())
    const user = userEvent.setup()
    renderDetail()
    await waitFor(() =>
      expect(screen.getByLabelText('Result value')).toBeInTheDocument(),
    )
    await user.type(screen.getByLabelText('Result value'), '5.2')
    await user.type(screen.getByLabelText('Unit'), '10^9/L')
    await user.type(screen.getByLabelText('Reference range'), '4.0–11.0')
    await user.click(screen.getByRole('button', { name: /enter result/i }))
    await waitFor(() =>
      expect(vi.mocked(enterLabResult)).toHaveBeenCalledWith(REQUEST_ID, {
        value: '5.2',
        unit: '10^9/L',
        reference_range: '4.0–11.0',
      }),
    )
  })

  it('surfaces backend field errors on result entry', async () => {
    vi.mocked(getLabRequest).mockResolvedValue(
      labRequest({ status: 'In-progress' }),
    )
    vi.mocked(enterLabResult).mockRejectedValue(
      new ApiError(400, 'unit: Unit is required.', {
        unit: ['Unit is required.'],
      }),
    )
    const user = userEvent.setup()
    renderDetail()
    await waitFor(() =>
      expect(screen.getByLabelText('Result value')).toBeInTheDocument(),
    )
    await user.type(screen.getByLabelText('Result value'), '5.2')
    await user.type(screen.getByLabelText('Reference range'), '4.0–11.0')
    await user.click(screen.getByRole('button', { name: /enter result/i }))
    await waitFor(() =>
      expect(screen.getByText('Unit is required.')).toBeInTheDocument(),
    )
  })

  it('shows no result-entry form on a Requested request (US2-4)', async () => {
    vi.mocked(getLabRequest).mockResolvedValue(labRequest())
    renderDetail()
    await waitFor(() =>
      expect(screen.getByText('Complete blood count')).toBeInTheDocument(),
    )
    expect(screen.queryByLabelText('Result value')).not.toBeInTheDocument()
  })
})

describe('LabRequestDetailPage — corrections (US3-1, FR-015c, L-12)', () => {
  it('lets Lab staff correct a completed result with a reason', async () => {
    const corrected = labResult({
      value: '5.4',
      corrections: [
        {
          id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
          field: 'value',
          old_value: '5.2',
          new_value: '5.4',
          author: 'labtech1',
          reason: 'Transcription error',
          created_at: anHourAgo(),
        },
      ],
    })
    vi.mocked(getLabRequest).mockResolvedValue(
      labRequest({ status: 'Completed', results: [labResult()] }),
    )
    vi.mocked(createResultCorrection).mockResolvedValue(corrected.corrections[0])
    const user = userEvent.setup()
    renderDetail()
    await waitFor(() =>
      expect(screen.getByText('5.2')).toBeInTheDocument(),
    )
    // The correction form prefills the current value; clear it first.
    const valueInput = screen.getByLabelText('Corrected value')
    await waitFor(() => expect(valueInput).toHaveValue('5.2'))
    await user.clear(valueInput)
    await waitFor(() => expect(valueInput).toHaveValue(''))
    await user.type(valueInput, '5.4')
    await user.type(
      screen.getByLabelText('Reason for the correction'),
      'Transcription error',
    )
    await user.click(
      screen.getByRole('button', { name: /record correction/i }),
    )
    await waitFor(() =>
      expect(vi.mocked(createResultCorrection)).toHaveBeenCalledWith(
        'ffffffff-ffff-ffff-ffff-ffffffffffff',
        { field: 'value', new_value: '5.4', reason: 'Transcription error' },
      ),
    )
  })

  it('shows the original value in the correction history (US3-1)', async () => {
    vi.mocked(getLabRequest).mockResolvedValue(
      labRequest({
        status: 'Completed',
        results: [
          labResult({
            value: '5.4',
            corrections: [
              {
                id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
                field: 'value',
                old_value: '5.2',
                new_value: '5.4',
                author: 'labtech1',
                reason: 'Transcription error',
                created_at: anHourAgo(),
              },
            ],
          }),
        ],
      }),
    )
    renderDetail()
    await waitFor(() =>
      expect(screen.getByText('Correction history')).toBeInTheDocument(),
    )
    expect(screen.getByText('Was:')).toBeInTheDocument()
    // The old value and the reason sit inside multi-node paragraphs,
    // so match them as substrings.
    expect(screen.getByText(/5\.2/)).toBeInTheDocument()
    expect(screen.getByText(/Transcription error/)).toBeInTheDocument()
  })

  it('requires a reason for a correction', async () => {
    vi.mocked(getLabRequest).mockResolvedValue(
      labRequest({ status: 'Completed', results: [labResult()] }),
    )
    const user = userEvent.setup()
    renderDetail()
    await waitFor(() =>
      expect(screen.getByLabelText('Corrected value')).toBeInTheDocument(),
    )
    const valueInput = screen.getByLabelText('Corrected value')
    await user.clear(valueInput)
    await user.type(valueInput, '5.4')
    await user.click(
      screen.getByRole('button', { name: /record correction/i }),
    )
    await waitFor(() =>
      expect(
        screen.getByText('A reason is required for a correction.'),
      ).toBeInTheDocument(),
    )
    expect(vi.mocked(createResultCorrection)).not.toHaveBeenCalled()
  })
})

  it('does not wipe a typed correction on one result when another result is corrected (M5-T05/M5-T06 form-sync precedent)', async () => {
    // PROBE: the correction form prefills from the result's current
    // value, so the sync effect must run only when a different result
    // loads. Correcting result B refetches the whole request (a new
    // object identity for the same ids) — a typed-but-unsaved
    // correction on result A must survive that reload.
    const first = labRequest({
      status: 'Completed',
      results: [
        labResult(),
        labResult({
          id: 'gggggggg-gggg-gggg-gggg-gggggggggggg',
          value: '7.1',
        }),
      ],
    })
    const refetched = labRequest({
      status: 'Completed',
      results: [
        labResult(),
        labResult({
          id: 'gggggggg-gggg-gggg-gggg-gggggggggggg',
          value: '7.2',
          corrections: [
            {
              id: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
              field: 'value',
              old_value: '7.1',
              new_value: '7.2',
              author: 'labtech1',
              reason: 'Re-run confirmed',
              created_at: anHourAgo(),
            },
          ],
        }),
      ],
    })
    vi.mocked(getLabRequest)
      .mockResolvedValueOnce(first)
      .mockResolvedValue(refetched)
    vi.mocked(createResultCorrection).mockResolvedValue(
      refetched.results[1].corrections[0],
    )
    const user = userEvent.setup()
    renderDetail()
    await waitFor(() =>
      expect(screen.getByText('Complete blood count')).toBeInTheDocument(),
    )
    const [firstValueInput] = screen.getAllByLabelText('Corrected value')
    await user.clear(firstValueInput)
    await user.type(firstValueInput, '5.3')
    // Correct the second result: this refetches the request.
    const [, secondValueInput] = screen.getAllByLabelText('Corrected value')
    const [, secondReasonInput] = screen.getAllByLabelText(
      'Reason for the correction',
    )
    await user.clear(secondValueInput)
    await user.type(secondValueInput, '7.2')
    await user.type(secondReasonInput, 'Re-run confirmed')
    const [, secondSubmit] = screen.getAllByRole('button', {
      name: /record correction/i,
    })
    await user.click(secondSubmit)
    await waitFor(() =>
      expect(vi.mocked(createResultCorrection)).toHaveBeenCalledWith(
        'gggggggg-gggg-gggg-gggg-gggggggggggg',
        { field: 'value', new_value: '7.2', reason: 'Re-run confirmed' },
      ),
    )
    await waitFor(() =>
      // The reason sits inside a multi-node history paragraph.
      expect(screen.getByText(/Re-run confirmed/)).toBeInTheDocument(),
    )
    // The typed correction on the first result survived the reload.
    expect(
      (screen.getAllByLabelText('Corrected value')[0] as HTMLInputElement)
        .value,
    ).toBe('5.3')
  })
})

describe('LabRequestDetailPage — cancel (US2-6, L-05)', () => {
  it('lets Lab staff cancel a request with a reason', async () => {
    vi.mocked(getLabRequest).mockResolvedValue(labRequest())
    vi.mocked(cancelLabRequest).mockResolvedValue(
      labRequest({ status: 'Cancelled', cancellation_reason: 'Wrong test ordered' }),
    )
    const user = userEvent.setup()
    renderDetail()
    await waitFor(() =>
      expect(screen.getByLabelText('Cancellation reason')).toBeInTheDocument(),
    )
    await user.type(
      screen.getByLabelText('Cancellation reason'),
      'Wrong test ordered',
    )
    await user.click(screen.getByRole('button', { name: /cancel request/i }))
    await waitFor(() =>
      expect(vi.mocked(cancelLabRequest)).toHaveBeenCalledWith(
        REQUEST_ID,
        'Wrong test ordered',
      ),
    )
  })

  it('shows no cancel form on a Completed request (L-05)', async () => {
    vi.mocked(getLabRequest).mockResolvedValue(
      labRequest({ status: 'Completed', results: [labResult()] }),
    )
    renderDetail()
    await waitFor(() =>
      expect(screen.getByText('Complete blood count')).toBeInTheDocument(),
    )
    expect(screen.queryByLabelText('Cancellation reason')).not.toBeInTheDocument()
  })
})

describe('LabRequestDetailPage — role gates (Spec 007 permissions table, US2-7)', () => {
  it('a Doctor sees results read-only, no advance or result-entry actions', async () => {
    currentUser = doctorUser
    vi.mocked(getLabRequest).mockResolvedValue(
      labRequest({ status: 'In-progress' }),
    )
    renderDetail()
    await waitFor(() =>
      expect(screen.getByText('Complete blood count')).toBeInTheDocument(),
    )
    expect(
      screen.queryByRole('button', { name: /mark (collected|received|in-progress)/i }),
    ).not.toBeInTheDocument()
    expect(screen.queryByLabelText('Result value')).not.toBeInTheDocument()
    // The requesting Doctor may cancel their own request.
    expect(screen.getByLabelText('Cancellation reason')).toBeInTheDocument()
  })

  it('a Doctor sees the completed result but no correction form', async () => {
    currentUser = doctorUser
    vi.mocked(getLabRequest).mockResolvedValue(
      labRequest({ status: 'Completed', results: [labResult()] }),
    )
    renderDetail()
    await waitFor(() =>
      expect(screen.getByText('5.2')).toBeInTheDocument(),
    )
    expect(screen.getByText('10^9/L')).toBeInTheDocument()
    expect(screen.getByText('4.0–11.0')).toBeInTheDocument()
    expect(screen.queryByLabelText('Corrected value')).not.toBeInTheDocument()
  })

  it('Admin sees no lab access and makes no lab API call', async () => {
    currentUser = adminUser
    renderDetail()
    await waitFor(() =>
      expect(
        screen.getByText('Your role has no lab access in v1.'),
      ).toBeInTheDocument(),
    )
    expect(vi.mocked(getLabRequest)).not.toHaveBeenCalled()
  })
})
