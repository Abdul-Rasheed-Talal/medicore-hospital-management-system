import { describe, expect, it, vi, beforeEach } from 'vitest'
import {
  DuplicateConflictError,
  canSearchPatients,
  canWritePatients,
  changePatientStatus,
  correctPatient,
  getPatient,
  listCorrections,
  listDuplicates,
  listPatients,
  mergePatients,
  registerPatient,
  resolveDuplicateReview,
  type PatientInput,
} from '@/lib/patients'

function jsonResponse(status: number, payload: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  } as Response
}

const patientSummary = {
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

const patientDetail = {
  ...patientSummary,
  address: 'Street 4, Bhakkar',
  emergency_contact_name: 'Sara Raza',
  emergency_contact_phone: '+923001234568',
  national_id: '35202-1234567-1',
  national_id_masked: '*********5671',
  created_by: 'receptionist1',
  updated_at: '2026-11-29T00:00:00Z',
  visit_history: [],
}

const registration: PatientInput = {
  full_name: 'Ahmed Raza',
  date_of_birth: '1990-05-14',
  sex: 'Male',
  phone: '+923001234567',
  national_id: '35202-1234567-1',
  blood_group: 'O+',
  address: 'Street 4, Bhakkar',
  emergency_contact_name: 'Sara Raza',
  emergency_contact_phone: '+923001234568',
}

const duplicatePayload = {
  detail: 'A possible duplicate patient record exists.',
  code: 'duplicate_candidate',
  candidates: [
    {
      patient_id: '22222222-2222-2222-2222-222222222222',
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

describe('patients API client', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn())
  })

  it('lists patients from the paginated endpoint', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse(200, {
        count: 1,
        next: null,
        previous: null,
        results: [patientSummary],
      }),
    )
    const data = await listPatients()
    expect(fetch).toHaveBeenCalledWith(
      '/api/patients/',
      expect.objectContaining({ credentials: 'include' }),
    )
    expect(data.results).toHaveLength(1)
    expect(data.results[0].mrn).toBe('MC-2026-000001')
  })

  it('builds the search, status and page query', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse(200, { count: 0, next: null, previous: null, results: [] }),
    )
    await listPatients({ search: 'Ahmed', status: 'Active', page: 2 })
    expect(fetch).toHaveBeenCalledWith(
      '/api/patients/?search=Ahmed&status=Active&page=2',
      expect.objectContaining({ credentials: 'include' }),
    )
  })

  it('registers a patient with a POST', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse(201, patientDetail))
    const created = await registerPatient(registration)
    expect(fetch).toHaveBeenCalledWith(
      '/api/patients/',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify(registration),
      }),
    )
    expect(created.mrn).toBe('MC-2026-000001')
  })

  it('throws a DuplicateConflictError with candidates on a 409', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse(409, duplicatePayload))
    let caught: unknown
    try {
      await registerPatient(registration)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(DuplicateConflictError)
    const conflict = caught as DuplicateConflictError
    expect(conflict.status).toBe(409)
    expect(conflict.candidates).toHaveLength(1)
    expect(conflict.candidates[0].mrn).toBe('MC-2026-000001')
    expect(conflict.candidates[0].matched_on).toBe('name_dob')
    expect(conflict.duplicateReviewId).toBe(
      '33333333-3333-3333-3333-333333333333',
    )
    expect(conflict.duplicateReviewIds).toEqual([
      '33333333-3333-3333-3333-333333333333',
    ])
  })

  it('passes a 201 with phone warnings through', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse(201, {
        ...patientDetail,
        warnings: [
          {
            patient_id: '22222222-2222-2222-2222-222222222222',
            mrn: 'MC-2026-000001',
            full_name: 'Ahmed Raza',
            date_of_birth: '1990-05-14',
            matched_on: 'phone',
            blocking: false,
          },
        ],
      }),
    )
    const created = await registerPatient(registration)
    expect(created.warnings).toHaveLength(1)
    expect(created.warnings?.[0].matched_on).toBe('phone')
  })

  it('gets one patient by id', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse(200, patientDetail))
    const patient = await getPatient('11111111-1111-1111-1111-111111111111')
    expect(fetch).toHaveBeenCalledWith(
      '/api/patients/11111111-1111-1111-1111-111111111111/',
      expect.objectContaining({ credentials: 'include' }),
    )
    expect(patient.national_id_masked).toBe('*********5671')
  })

  it('corrects a patient with a PATCH', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse(200, { ...patientDetail, phone: '+923009999999' }),
    )
    const updated = await correctPatient(
      '11111111-1111-1111-1111-111111111111',
      { phone: '+923009999999' },
    )
    expect(fetch).toHaveBeenCalledWith(
      '/api/patients/11111111-1111-1111-1111-111111111111/',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({ phone: '+923009999999' }),
      }),
    )
    expect(updated.phone).toBe('+923009999999')
  })

  it('resolves a duplicate review on the candidate patient', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse(200, {
        decision: 'different_person',
        patient_id: null,
      }),
    )
    const result = await resolveDuplicateReview(
      '22222222-2222-2222-2222-222222222222',
      {
        duplicate_review_id: '33333333-3333-3333-3333-333333333333',
        decision: 'different_person',
        reason: 'Different person, same name.',
      },
    )
    expect(fetch).toHaveBeenCalledWith(
      '/api/patients/22222222-2222-2222-2222-222222222222/duplicate-review/',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          duplicate_review_id: '33333333-3333-3333-3333-333333333333',
          decision: 'different_person',
          reason: 'Different person, same name.',
        }),
      }),
    )
    expect(result.decision).toBe('different_person')
  })

  it('lists corrections and duplicate history for a patient', async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(
        jsonResponse(200, {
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
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse(200, { count: 0, next: null, previous: null, results: [] }),
      )
    const corrections = await listCorrections(
      '11111111-1111-1111-1111-111111111111',
    )
    const duplicates = await listDuplicates(
      '11111111-1111-1111-1111-111111111111',
    )
    expect(fetch).toHaveBeenNthCalledWith(
      1,
      '/api/patients/11111111-1111-1111-1111-111111111111/corrections/',
      expect.objectContaining({ credentials: 'include' }),
    )
    expect(fetch).toHaveBeenNthCalledWith(
      2,
      '/api/patients/11111111-1111-1111-1111-111111111111/duplicates/',
      expect.objectContaining({ credentials: 'include' }),
    )
    expect(corrections.results[0].field).toBe('phone')
    expect(duplicates.results).toHaveLength(0)
  })

  it('changes a patient status with a reason', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse(200, { ...patientDetail, status: 'Inactive' }),
    )
    const updated = await changePatientStatus(
      '11111111-1111-1111-1111-111111111111',
      { status: 'Inactive', reason: 'No longer attending.' },
    )
    expect(fetch).toHaveBeenCalledWith(
      '/api/patients/11111111-1111-1111-1111-111111111111/status/',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          status: 'Inactive',
          reason: 'No longer attending.',
        }),
      }),
    )
    expect(updated.status).toBe('Inactive')
  })

  it('merges a losing record into the kept one (Admin only)', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse(200, {
        kept_mrn: 'MC-2026-000001',
        archived_mrn: 'MC-2026-000002',
      }),
    )
    const result = await mergePatients('11111111-1111-1111-1111-111111111111', {
      losing_patient_id: '22222222-2222-2222-2222-222222222222',
      reason: 'Same person, duplicate record.',
    })
    expect(fetch).toHaveBeenCalledWith(
      '/api/patients/11111111-1111-1111-1111-111111111111/merge/',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          losing_patient_id: '22222222-2222-2222-2222-222222222222',
          reason: 'Same person, duplicate record.',
        }),
      }),
    )
    expect(result.archived_mrn).toBe('MC-2026-000002')
  })

  it('gates patient search and writes by role (Spec 001 permissions)', () => {
    // Receptionist, Admin and Doctor may search; Nurse/Lab/Pharmacist/
    // Billing have no patient search in v1 (least privilege, D-05).
    expect(canSearchPatients('receptionist')).toBe(true)
    expect(canSearchPatients('admin')).toBe(true)
    expect(canSearchPatients('doctor')).toBe(true)
    expect(canSearchPatients('nurse')).toBe(false)
    expect(canSearchPatients('lab_technician')).toBe(false)
    expect(canSearchPatients('pharmacist')).toBe(false)
    expect(canSearchPatients('billing')).toBe(false)
    expect(canSearchPatients(null)).toBe(false)
    // Only Receptionist and Admin may register or correct.
    expect(canWritePatients('receptionist')).toBe(true)
    expect(canWritePatients('admin')).toBe(true)
    expect(canWritePatients('doctor')).toBe(false)
    expect(canWritePatients('nurse')).toBe(false)
  })
})
