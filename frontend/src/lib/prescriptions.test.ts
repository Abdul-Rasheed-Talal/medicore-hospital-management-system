import { describe, expect, it, vi, beforeEach } from 'vitest'
import {
  PRESCRIPTION_STATUSES,
  canViewPrescriptions,
  cancelPrescription,
  createPrescription,
  finalizePrescription,
  formatPrescriptionDateTime,
  getPrescription,
  listPrescriptions,
  updatePrescription,
  type Prescription,
} from '@/lib/prescriptions'
import { ApiError } from '@/lib/api'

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

const prescription: Prescription = {
  id: '99999999-9999-9999-9999-999999999999',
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
}

describe('prescriptions API client', () => {
  const fetchMock = vi.fn()

  beforeEach(() => {
    fetchMock.mockReset()
    vi.stubGlobal('fetch', fetchMock)
  })

  it('lists own prescriptions with encounter, patient, status and page filters', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(200, {
        count: 1,
        next: null,
        previous: null,
        results: [prescription],
      }),
    )
    const data = await listPrescriptions({
      encounter: prescription.encounter.id,
      patient: prescription.patient.id,
      status: 'Draft',
      page: 2,
    })
    expect(data.results).toHaveLength(1)
    const url = fetchMock.mock.calls[0][0] as string
    expect(url).toContain('/api/prescriptions/?')
    expect(url).toContain(`encounter=${prescription.encounter.id}`)
    expect(url).toContain(`patient=${prescription.patient.id}`)
    expect(url).toContain('status=Draft')
    expect(url).toContain('page=2')
  })

  it('lists without filters when no params are given', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(200, { count: 0, next: null, previous: null, results: [] }),
    )
    await listPrescriptions()
    expect(fetchMock.mock.calls[0][0]).toBe('/api/prescriptions/')
  })

  it('gets one prescription by id', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, prescription))
    const data = await getPrescription(prescription.id)
    expect(data.medication_name).toBe('Paracetamol')
    expect(fetchMock.mock.calls[0][0]).toBe(
      `/api/prescriptions/${prescription.id}/`,
    )
  })

  it('creates a prescription with the encounter and structured fields', async () => {
    fetchMock.mockResolvedValue(jsonResponse(201, prescription))
    const data = await createPrescription({
      encounter: prescription.encounter.id,
      medication_name: 'Paracetamol',
      strength: '500 mg',
      dosage: '1 tablet',
      route: 'Oral',
      frequency: 'Three times daily',
      duration: '5 days',
      instructions: 'After meals',
    })
    expect(data.status).toBe('Draft')
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('/api/prescriptions/')
    expect(init.method).toBe('POST')
    expect(JSON.parse(init.body as string)).toEqual({
      encounter: prescription.encounter.id,
      medication_name: 'Paracetamol',
      strength: '500 mg',
      dosage: '1 tablet',
      route: 'Oral',
      frequency: 'Three times daily',
      duration: '5 days',
      instructions: 'After meals',
    })
  })

  it('updates a draft with PATCH', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(200, { ...prescription, dosage: '2 tablets' }),
    )
    const data = await updatePrescription(prescription.id, {
      dosage: '2 tablets',
    })
    expect(data.dosage).toBe('2 tablets')
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe(`/api/prescriptions/${prescription.id}/`)
    expect(init.method).toBe('PATCH')
    expect(JSON.parse(init.body as string)).toEqual({ dosage: '2 tablets' })
  })

  it('finalises with a POST to finalize/', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(200, { ...prescription, status: 'Finalized' }),
    )
    const data = await finalizePrescription(prescription.id)
    expect(data.status).toBe('Finalized')
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe(`/api/prescriptions/${prescription.id}/finalize/`)
    expect(init.method).toBe('POST')
  })

  it('cancels with a reason', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(200, {
        ...prescription,
        status: 'Cancelled',
        cancellation_reason: 'Wrong medication',
      }),
    )
    const data = await cancelPrescription(prescription.id, 'Wrong medication')
    expect(data.status).toBe('Cancelled')
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe(`/api/prescriptions/${prescription.id}/cancel/`)
    expect(init.method).toBe('POST')
    expect(JSON.parse(init.body as string)).toEqual({
      reason: 'Wrong medication',
    })
  })

  it('surfaces backend field errors verbatim', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(400, {
        medication_name: ['This field may not be blank.'],
      }),
    )
    await expect(
      createPrescription({
        encounter: prescription.encounter.id,
        medication_name: '',
        strength: '500 mg',
        dosage: '1 tablet',
        route: 'Oral',
        frequency: 'Three times daily',
        duration: '5 days',
      }),
    ).rejects.toMatchObject({
      status: 400,
      fieldErrors: { medication_name: ['This field may not be blank.'] },
    } satisfies Partial<ApiError>)
  })

  it('surfaces the P-13 refusal detail verbatim', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(403, {
        detail:
          'A prescription may only be created on an encounter you authored.',
      }),
    )
    await expect(
      createPrescription({
        encounter: prescription.encounter.id,
        medication_name: 'Paracetamol',
        strength: '500 mg',
        dosage: '1 tablet',
        route: 'Oral',
        frequency: 'Three times daily',
        duration: '5 days',
      }),
    ).rejects.toMatchObject({
      status: 403,
      detail:
        'A prescription may only be created on an encounter you authored.',
    } satisfies Partial<ApiError>)
  })

  it('exposes the three prescription statuses', () => {
    expect(PRESCRIPTION_STATUSES).toEqual(['Draft', 'Finalized', 'Cancelled'])
  })

  it('formats datetimes in Asia/Karachi', () => {
    const iso = '2026-01-15T00:00:00Z'
    const formatted = formatPrescriptionDateTime(iso)
    // Midnight UTC is 05:00 in Karachi (UTC+5, no DST).
    expect(formatted).toContain('05:00')
    expect(formatted).toContain('15 Jan 2026')
  })
})

describe('prescription role gate (P-09, P-12)', () => {
  it('allows only Doctors', () => {
    expect(canViewPrescriptions('doctor')).toBe(true)
    expect(canViewPrescriptions('Doctor')).toBe(true)
  })

  it('denies every other role, including Admin and Pharmacist', () => {
    for (const role of [
      'admin',
      'receptionist',
      'nurse',
      'lab_technician',
      'pharmacist',
      'billing',
    ]) {
      expect(canViewPrescriptions(role)).toBe(false)
    }
  })

  it('denies missing roles', () => {
    expect(canViewPrescriptions(null)).toBe(false)
    expect(canViewPrescriptions(undefined)).toBe(false)
    expect(canViewPrescriptions('')).toBe(false)
  })
})
