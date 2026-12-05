import { describe, expect, it, vi, beforeEach } from 'vitest'
import {
  canStartEncounters,
  canViewEncounters,
  canWriteEncounters,
  createCorrection,
  deleteDiagnosis,
  finalizeEncounter,
  formatEncounterDateTime,
  getEncounter,
  listCorrections,
  listEncounters,
  startEncounter,
  updateEncounter,
  type Encounter,
} from '@/lib/encounters'

function jsonResponse(status: number, payload: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  } as Response
}

const encounter: Encounter = {
  id: 'cccccccc-cccc-cccc-cccc-cccccccccccc',
  patient: {
    id: '11111111-1111-1111-1111-111111111111',
    mrn: 'MC-2026-000001',
    full_name: 'Ahmed Raza',
  },
  appointment: {
    id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    scheduled_start: '2026-12-03T05:00:00Z',
    status: 'Arrived',
  },
  clinician: { id: 2, username: 'doctor1', full_name: 'Dr Sara Khan' },
  encounter_datetime: '2026-12-03T05:30:00Z',
  reason_for_visit: 'Fever for three days',
  status: 'Draft',
  notes: 'Temperature 101F, throat clear.',
  diagnoses: [
    {
      id: 'dddddddd-dddd-dddd-dddd-dddddddddddd',
      diagnosis_text: 'Viral fever',
      author: 'doctor1',
      created_at: '2026-12-03T05:45:00Z',
    },
  ],
  corrections: [],
  finalised_by: null,
  finalised_at: null,
  created_by: 'doctor1',
  created_at: '2026-12-03T05:30:00Z',
  updated_at: '2026-12-03T05:45:00Z',
}

describe('encounters API client', () => {
  const fetchMock = vi.fn()

  beforeEach(() => {
    fetchMock.mockReset()
    vi.stubGlobal('fetch', fetchMock)
  })

  it('lists encounters with patient, status and date filters', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(200, {
        count: 1,
        next: null,
        previous: null,
        results: [encounter],
      }),
    )
    const page = await listEncounters({
      patient: '11111111-1111-1111-1111-111111111111',
      status: 'Draft',
      date_from: '2026-12-01',
      date_to: '2026-12-03',
      page: 2,
    })
    expect(page.results).toHaveLength(1)
    const url = String(fetchMock.mock.calls[0][0])
    expect(url).toContain('/api/encounters/?')
    expect(url).toContain('patient=11111111-1111-1111-1111-111111111111')
    expect(url).toContain('status=Draft')
    expect(url).toContain('date_from=2026-12-01')
    expect(url).toContain('date_to=2026-12-03')
    expect(url).toContain('page=2')
  })

  it('lists encounters filtered by clinician', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(200, {
        count: 1,
        next: null,
        previous: null,
        results: [encounter],
      }),
    )
    await listEncounters({ clinician: 2 })
    const url = String(fetchMock.mock.calls[0][0])
    expect(url).toContain('/api/encounters/?')
    expect(url).toContain('clinician=2')
  })

  it('gets one encounter by id', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, encounter))
    const got = await getEncounter('cccccccc-cccc-cccc-cccc-cccccccccccc')
    expect(got.id).toBe(encounter.id)
    expect(String(fetchMock.mock.calls[0][0])).toBe(
      '/api/encounters/cccccccc-cccc-cccc-cccc-cccccccccccc/',
    )
  })

  it('starts an encounter from an arrived appointment', async () => {
    fetchMock.mockResolvedValue(jsonResponse(201, encounter))
    const created = await startEncounter({
      patient: '11111111-1111-1111-1111-111111111111',
      appointment: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      reason_for_visit: 'Fever for three days',
    })
    expect(created.status).toBe('Draft')
    expect(fetchMock.mock.calls[0][1].method).toBe('POST')
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      patient: '11111111-1111-1111-1111-111111111111',
      appointment: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      reason_for_visit: 'Fever for three days',
    })
  })

  it('starts a walk-in encounter with walk_in: true and no appointment', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(201, { ...encounter, appointment: null }),
    )
    await startEncounter({
      patient: '11111111-1111-1111-1111-111111111111',
      walk_in: true,
      reason_for_visit: 'Fever for three days',
    })
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      patient: '11111111-1111-1111-1111-111111111111',
      walk_in: true,
      reason_for_visit: 'Fever for three days',
    })
  })

  it('updates an own draft with a partial PATCH', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, encounter))
    await updateEncounter('cccccccc-cccc-cccc-cccc-cccccccccccc', {
      notes: 'Updated notes.',
      diagnoses: ['Viral fever'],
    })
    expect(fetchMock.mock.calls[0][1].method).toBe('PATCH')
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      notes: 'Updated notes.',
      diagnoses: ['Viral fever'],
    })
  })

  it('finalises an encounter with a POST to finalize/', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(200, { ...encounter, status: 'Finalized' }),
    )
    const finalised = await finalizeEncounter(
      'cccccccc-cccc-cccc-cccc-cccccccccccc',
    )
    expect(finalised.status).toBe('Finalized')
    expect(String(fetchMock.mock.calls[0][0])).toBe(
      '/api/encounters/cccccccc-cccc-cccc-cccc-cccccccccccc/finalize/',
    )
    expect(fetchMock.mock.calls[0][1].method).toBe('POST')
  })

  it('lists corrections for an encounter', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(200, {
        count: 0,
        next: null,
        previous: null,
        results: [],
      }),
    )
    const page = await listCorrections('cccccccc-cccc-cccc-cccc-cccccccccccc')
    expect(page.results).toHaveLength(0)
    expect(String(fetchMock.mock.calls[0][0])).toBe(
      '/api/encounters/cccccccc-cccc-cccc-cccc-cccccccccccc/corrections/',
    )
  })

  it('records a diagnosis correction with diagnosis_id', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(201, {
        id: 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee',
        field: 'diagnosis',
        diagnosis_entry: 'dddddddd-dddd-dddd-dddd-dddddddddddd',
        old_value: 'Viral fever',
        new_value: 'Bacterial fever',
        author: 'doctor1',
        reason: 'Lab result came back.',
        created_at: '2026-12-03T06:00:00Z',
      }),
    )
    const correction = await createCorrection(
      'cccccccc-cccc-cccc-cccc-cccccccccccc',
      {
        target: 'diagnosis',
        diagnosis_id: 'dddddddd-dddd-dddd-dddd-dddddddddddd',
        new_value: 'Bacterial fever',
        reason: 'Lab result came back.',
      },
    )
    expect(correction.new_value).toBe('Bacterial fever')
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      target: 'diagnosis',
      diagnosis_id: 'dddddddd-dddd-dddd-dddd-dddddddddddd',
      new_value: 'Bacterial fever',
      reason: 'Lab result came back.',
    })
  })

  it('deletes a diagnosis entry from a draft (204)', async () => {
    fetchMock.mockResolvedValue(jsonResponse(204, null))
    await deleteDiagnosis(
      'cccccccc-cccc-cccc-cccc-cccccccccccc',
      'dddddddd-dddd-dddd-dddd-dddddddddddd',
    )
    expect(String(fetchMock.mock.calls[0][0])).toBe(
      '/api/encounters/cccccccc-cccc-cccc-cccc-cccccccccccc/diagnoses/dddddddd-dddd-dddd-dddd-dddddddddddd/',
    )
    expect(fetchMock.mock.calls[0][1].method).toBe('DELETE')
  })

  it('formats an encounter datetime in Asia/Karachi', () => {
    // A fixed instant (not a relative date): 05:00 UTC is 10:00 PKT.
    expect(formatEncounterDateTime('2026-12-03T05:00:00Z')).toContain(
      '03 Dec 2026',
    )
    expect(formatEncounterDateTime('2026-12-03T05:00:00Z')).toContain('10:00')
  })

  it('gates encounter access by role (Spec 005 permissions table)', () => {
    // Doctor: full access. Receptionist: schedule context only.
    expect(canViewEncounters('doctor')).toBe(true)
    expect(canViewEncounters('receptionist')).toBe(true)
    // Admin has NO encounter access at all (E-12) — not even list.
    expect(canViewEncounters('admin')).toBe(false)
    expect(canViewEncounters('nurse')).toBe(false)
    expect(canViewEncounters('lab')).toBe(false)
    expect(canViewEncounters('pharmacist')).toBe(false)
    expect(canViewEncounters('billing')).toBe(false)
    expect(canViewEncounters(null)).toBe(false)
    // Only a Doctor starts, edits, finalises, or corrects.
    expect(canStartEncounters('doctor')).toBe(true)
    expect(canStartEncounters('receptionist')).toBe(false)
    expect(canStartEncounters('admin')).toBe(false)
    expect(canWriteEncounters('doctor')).toBe(true)
    expect(canWriteEncounters('receptionist')).toBe(false)
    expect(canWriteEncounters('admin')).toBe(false)
    // Role values compare case-insensitively, like the other libs.
    expect(canViewEncounters('Doctor')).toBe(true)
    expect(canStartEncounters('DOCTOR')).toBe(true)
  })
})
