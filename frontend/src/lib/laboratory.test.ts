import { describe, expect, it, vi, beforeEach } from 'vitest'
import {
  LAB_STATUSES,
  advanceLabRequest,
  cancelLabRequest,
  canCancelLabRequest,
  canCreateLabRequests,
  canEnterLabResults,
  canProcessLabRequests,
  canViewLabRequests,
  createLabRequest,
  createResultCorrection,
  enterLabResult,
  formatLabDateTime,
  getLabRequest,
  getLabResult,
  listLabRequests,
  nextLabStatus,
  type LabRequest,
  type LabResult,
} from '@/lib/laboratory'

function jsonResponse(status: number, payload: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  } as Response
}

/** Datetimes derived from the clock at run time — never a hard-coded
 * calendar date (M4-T06 lesson). */
function anHourAgo(): string {
  return new Date(Date.now() - 3600_000).toISOString()
}

function twoHoursAgo(): string {
  return new Date(Date.now() - 2 * 3600_000).toISOString()
}

const labRequest: LabRequest = {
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
}

const labResult: LabResult = {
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
}

describe('laboratory API client', () => {
  const fetchMock = vi.fn()

  beforeEach(() => {
    fetchMock.mockReset()
    vi.stubGlobal('fetch', fetchMock)
  })

  it('lists lab requests with status and page filters', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(200, {
        count: 1,
        next: null,
        previous: null,
        results: [labRequest],
      }),
    )
    const page = await listLabRequests({ status: 'Requested', page: 2 })
    expect(page.results).toHaveLength(1)
    const url = String(fetchMock.mock.calls[0][0])
    expect(url).toContain('/api/lab-requests/?')
    expect(url).toContain('status=Requested')
    expect(url).toContain('page=2')
  })

  it('lists lab requests filtered by patient and encounter', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(200, { count: 0, next: null, previous: null, results: [] }),
    )
    await listLabRequests({
      patient: '11111111-1111-1111-1111-111111111111',
      encounter: 'cccccccc-cccc-cccc-cccc-cccccccccccc',
    })
    const url = String(fetchMock.mock.calls[0][0])
    expect(url).toContain('patient=11111111-1111-1111-1111-111111111111')
    expect(url).toContain('encounter=cccccccc-cccc-cccc-cccc-cccccccccccc')
  })

  it('gets one lab request by id', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, labRequest))
    const got = await getLabRequest('eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee')
    expect(got.id).toBe(labRequest.id)
    expect(String(fetchMock.mock.calls[0][0])).toBe(
      '/api/lab-requests/eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee/',
    )
  })

  it('creates a lab request with patient, encounter and test name', async () => {
    fetchMock.mockResolvedValue(jsonResponse(201, labRequest))
    const created = await createLabRequest({
      patient: '11111111-1111-1111-1111-111111111111',
      encounter: 'cccccccc-cccc-cccc-cccc-cccccccccccc',
      test_name: 'Complete blood count',
      specimen_type: 'Venous blood',
    })
    expect(created.id).toBe(labRequest.id)
    expect(fetchMock.mock.calls[0][0]).toBe('/api/lab-requests/')
    expect(fetchMock.mock.calls[0][1].method).toBe('POST')
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      patient: '11111111-1111-1111-1111-111111111111',
      encounter: 'cccccccc-cccc-cccc-cccc-cccccccccccc',
      test_name: 'Complete blood count',
      specimen_type: 'Venous blood',
    })
  })

  it('advances a request to the next status with specimen details', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(200, { ...labRequest, status: 'Collected' }),
    )
    const advanced = await advanceLabRequest(
      'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee',
      {
        status: 'Collected',
        specimen_type: 'Venous blood',
        collected_at: anHourAgo(),
      },
    )
    expect(advanced.status).toBe('Collected')
    expect(String(fetchMock.mock.calls[0][0])).toBe(
      '/api/lab-requests/eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee/advance/',
    )
    expect(fetchMock.mock.calls[0][1].method).toBe('POST')
    const body = JSON.parse(fetchMock.mock.calls[0][1].body)
    expect(body.status).toBe('Collected')
    expect(body.specimen_type).toBe('Venous blood')
    expect(body.collected_at).toBeDefined()
  })

  it('cancels a request with a reason', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(200, { ...labRequest, status: 'Cancelled' }),
    )
    const cancelled = await cancelLabRequest(
      'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee',
      'Wrong test ordered',
    )
    expect(cancelled.status).toBe('Cancelled')
    expect(String(fetchMock.mock.calls[0][0])).toBe(
      '/api/lab-requests/eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee/cancel/',
    )
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      reason: 'Wrong test ordered',
    })
  })

  it('enters a result with value, unit and reference range', async () => {
    fetchMock.mockResolvedValue(jsonResponse(201, labResult))
    const result = await enterLabResult(
      'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee',
      { value: '5.2', unit: '10^9/L', reference_range: '4.0–11.0' },
    )
    expect(result.id).toBe(labResult.id)
    expect(String(fetchMock.mock.calls[0][0])).toBe(
      '/api/lab-requests/eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee/results/',
    )
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      value: '5.2',
      unit: '10^9/L',
      reference_range: '4.0–11.0',
    })
  })

  it('gets one lab result by id', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, labResult))
    const got = await getLabResult('ffffffff-ffff-ffff-ffff-ffffffffffff')
    expect(got.id).toBe(labResult.id)
    expect(String(fetchMock.mock.calls[0][0])).toBe(
      '/api/lab-results/ffffffff-ffff-ffff-ffff-ffffffffffff/',
    )
  })

  it('records a result correction with field, new value and reason', async () => {
    const correction = {
      id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      field: 'value',
      old_value: '5.2',
      new_value: '5.4',
      author: 'labtech1',
      reason: 'Transcription error',
      created_at: anHourAgo(),
    }
    fetchMock.mockResolvedValue(jsonResponse(201, correction))
    const created = await createResultCorrection(
      'ffffffff-ffff-ffff-ffff-ffffffffffff',
      { field: 'value', new_value: '5.4', reason: 'Transcription error' },
    )
    expect(created.new_value).toBe('5.4')
    expect(String(fetchMock.mock.calls[0][0])).toBe(
      '/api/lab-results/ffffffff-ffff-ffff-ffff-ffffffffffff/corrections/',
    )
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      field: 'value',
      new_value: '5.4',
      reason: 'Transcription error',
    })
  })

  it('surfaces backend field errors without swallowing them (M5-T04 lesson)', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(400, { test_name: ['Test name is required.'] }),
    )
    await expect(
      createLabRequest({
        patient: '11111111-1111-1111-1111-111111111111',
        encounter: 'cccccccc-cccc-cccc-cccc-cccccccccccc',
        test_name: '',
      }),
    ).rejects.toMatchObject({
      fieldErrors: { test_name: ['Test name is required.'] },
    })
  })

  it('surfaces a backend business-rule error as detail text', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(400, {
        encounter: ['A test request may only be created on a finalised encounter.'],
      }),
    )
    await expect(
      createLabRequest({
        patient: '11111111-1111-1111-1111-111111111111',
        encounter: 'cccccccc-cccc-cccc-cccc-cccccccccccc',
        test_name: 'Complete blood count',
      }),
    ).rejects.toMatchObject({
      detail: expect.stringContaining('finalised encounter'),
    })
  })

  it('formats a lab datetime in Asia/Karachi', () => {
    expect(formatLabDateTime('2026-12-03T05:00:00Z')).toContain('10:00')
    expect(formatLabDateTime('2026-12-03T05:00:00Z')).toContain('Dec')
  })

  it('knows the next status in the chain, and that Completed/Cancelled are terminal', () => {
    expect(nextLabStatus('Requested')).toBe('Collected')
    expect(nextLabStatus('Collected')).toBe('Received')
    expect(nextLabStatus('Received')).toBe('In-progress')
    expect(nextLabStatus('In-progress')).toBeNull()
    expect(nextLabStatus('Completed')).toBeNull()
    expect(nextLabStatus('Cancelled')).toBeNull()
    expect(LAB_STATUSES).toEqual([
      'Requested',
      'Collected',
      'Received',
      'In-progress',
      'Completed',
      'Cancelled',
    ])
  })
})

describe('laboratory role gates (Spec 007 permissions table)', () => {
  it('only Doctor and Lab Technician may view lab requests', () => {
    expect(canViewLabRequests('doctor')).toBe(true)
    expect(canViewLabRequests('lab_technician')).toBe(true)
    expect(canViewLabRequests('admin')).toBe(false)
    expect(canViewLabRequests('receptionist')).toBe(false)
    expect(canViewLabRequests('nurse')).toBe(false)
    expect(canViewLabRequests('pharmacist')).toBe(false)
    expect(canViewLabRequests('billing')).toBe(false)
    expect(canViewLabRequests(null)).toBe(false)
    expect(canViewLabRequests('Doctor')).toBe(true)
  })

  it('only a Doctor may create a lab request', () => {
    expect(canCreateLabRequests('doctor')).toBe(true)
    expect(canCreateLabRequests('lab_technician')).toBe(false)
    expect(canCreateLabRequests('admin')).toBe(false)
    expect(canCreateLabRequests('receptionist')).toBe(false)
  })

  it('only Lab staff may advance status or enter results', () => {
    expect(canProcessLabRequests('lab_technician')).toBe(true)
    expect(canEnterLabResults('lab_technician')).toBe(true)
    expect(canProcessLabRequests('doctor')).toBe(false)
    expect(canEnterLabResults('doctor')).toBe(false)
    expect(canProcessLabRequests('admin')).toBe(false)
    expect(canEnterLabResults('admin')).toBe(false)
  })

  it('the requesting Doctor or Lab staff may cancel', () => {
    expect(canCancelLabRequest('doctor')).toBe(true)
    expect(canCancelLabRequest('lab_technician')).toBe(true)
    expect(canCancelLabRequest('admin')).toBe(false)
    expect(canCancelLabRequest('receptionist')).toBe(false)
    expect(canCancelLabRequest('nurse')).toBe(false)
  })
})
