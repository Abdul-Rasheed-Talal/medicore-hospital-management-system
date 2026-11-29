import { api, ApiError } from '@/lib/api'
import type { Paginated } from '@/lib/organization'

/**
 * API client for patient registration (Spec 001, M3).
 *
 * The backend is authoritative on validation (FR-003) and permissions
 * (FR-011): Receptionist/Admin register and correct, Doctor is
 * read-only, Nurse / Lab / Pharmacist / Billing have no patient access
 * in v1. The frontend only hides controls; the backend enforces.
 *
 * Field names follow the API, not the spec prose: the payload field is
 * `sex` (values Male / Female / Other) — the form labels it "Gender".
 * List responses carry no national_id in any form (D-07/D-12); the
 * detail response carries the full number only for Receptionist/Admin
 * and the masked form for everyone else.
 */

export type Sex = 'Male' | 'Female' | 'Other'

export type PatientStatus = 'Active' | 'Inactive' | 'Merged' | 'Archived'

export type MatchedOn = 'name_dob' | 'national_id' | 'phone'

export function matchedOnLabel(matchedOn: MatchedOn): string {
  switch (matchedOn) {
    case 'name_dob':
      return 'Name + date of birth'
    case 'national_id':
      return 'CNIC / B-Form number'
    case 'phone':
      return 'Phone number'
  }
}

export interface PatientSummary {
  id: string
  mrn: string
  full_name: string
  date_of_birth: string
  sex: Sex
  phone: string
  blood_group: string | null
  status: PatientStatus
  created_at: string
}

export interface DuplicateCandidatePayload {
  patient_id: string
  mrn: string
  full_name: string
  date_of_birth: string
  matched_on: MatchedOn
  blocking: boolean
}

export interface PatientDetail extends PatientSummary {
  address: string
  emergency_contact_name: string
  emergency_contact_phone: string
  /** Full dashed number — present only for Receptionist/Admin. */
  national_id?: string
  /** Masked form (last 4 digits) — present for every permitted role. */
  national_id_masked: string
  created_by: string | null
  updated_at: string
  /** Empty in v1; appointments/encounters fill it once they exist. */
  visit_history: unknown[]
  /** Non-blocking phone-match candidates, on a 201 only (US3-6). */
  warnings?: DuplicateCandidatePayload[]
}

export interface PatientInput {
  full_name: string
  date_of_birth: string
  sex: Sex
  phone: string
  national_id: string
  blood_group: string | null
  address: string
  emergency_contact_name: string
  emergency_contact_phone: string
}

export interface PatientCorrection {
  id: string
  field: string
  old_value: string | null
  new_value: string | null
  author: string | null
  created_at: string
}

export interface DuplicateCandidateRecord {
  id: string
  patient_id: string
  mrn: string
  full_name: string
  date_of_birth: string
  matched_on: MatchedOn
  is_blocking: boolean
  decision: 'pending' | 'different_person' | 'same_person'
  decided_by: string | null
  decided_at: string | null
  reason: string
  created_at: string
}

export interface DuplicateReviewResult {
  decision: 'different_person' | 'same_person'
  patient_id: string | null
}

export interface MergeResult {
  kept_mrn: string
  archived_mrn: string
}

/** The 409 duplicate-warning payload (api-contract §7.1), raised as an
 * error so the registration form can open the review dialog instead of
 * showing a plain error. */
export class DuplicateConflictError extends Error {
  status = 409
  candidates: DuplicateCandidatePayload[]
  duplicateReviewId: string
  duplicateReviewIds: string[]

  constructor(payload: {
    detail?: string
    /** Raw 409 payload straight from JSON — `matched_on` is an
     * unchecked string here; it is cast to MatchedOn on the way in. */
    candidates: Array<{
      patient_id: string
      mrn: string
      full_name: string
      date_of_birth: string
      matched_on: string
      blocking: boolean
    }>
    duplicate_review_id: string
    duplicate_review_ids: string[]
  }) {
    super(payload.detail ?? 'A possible duplicate patient record exists.')
    this.candidates = payload.candidates.map((candidate) => ({
      ...candidate,
      matched_on: candidate.matched_on as MatchedOn,
    }))
    this.duplicateReviewId = payload.duplicate_review_id
    this.duplicateReviewIds = payload.duplicate_review_ids
  }
}

function isDuplicatePayload(
  data: unknown,
): data is {
  candidates: DuplicateCandidatePayload[]
  duplicate_review_id: string
  duplicate_review_ids: string[]
} {
  return (
    typeof data === 'object' &&
    data !== null &&
    Array.isArray((data as { candidates?: unknown }).candidates) &&
    typeof (data as { duplicate_review_id?: unknown }).duplicate_review_id ===
      'string' &&
    Array.isArray((data as { duplicate_review_ids?: unknown }).duplicate_review_ids)
  )
}

// --- Role gates (Spec 001 permissions table) --------------------------
// Role values are the stored lowercase values ('admin', 'doctor', …);
// compare case-insensitively so a display-case value still gates
// correctly.

export const PATIENT_SEARCH_ROLES = ['receptionist', 'admin', 'doctor']

export const PATIENT_WRITE_ROLES = ['receptionist', 'admin']

export function canSearchPatients(role: string | null | undefined): boolean {
  return (
    typeof role === 'string' &&
    PATIENT_SEARCH_ROLES.includes(role.toLowerCase())
  )
}

export function canWritePatients(role: string | null | undefined): boolean {
  return (
    typeof role === 'string' &&
    PATIENT_WRITE_ROLES.includes(role.toLowerCase())
  )
}

function query(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) search.set(key, String(value))
  }
  const text = search.toString()
  return text ? `?${text}` : ''
}

// --- Patients (FR-001–FR-010) -------------------------------------------

export function listPatients(params?: {
  search?: string
  status?: PatientStatus
  page?: number
  page_size?: number
  ordering?: string
}) {
  return api<Paginated<PatientSummary>>(
    `/api/patients/${query({
      search: params?.search,
      status: params?.status,
      page: params?.page,
      page_size: params?.page_size,
      ordering: params?.ordering,
    })}`,
  )
}

export function getPatient(id: string) {
  return api<PatientDetail>(`/api/patients/${id}/`)
}

export async function registerPatient(
  data: PatientInput & { duplicate_review_ids?: string[] },
): Promise<PatientDetail> {
  try {
    return await api<PatientDetail>('/api/patients/', {
      method: 'POST',
      body: JSON.stringify(data),
    })
  } catch (err) {
    // A 409 is not a plain error: it carries the duplicate candidates
    // and review ids the dialog needs (api-contract §7.1).
    if (err instanceof ApiError && err.status === 409 && isDuplicatePayload(err.data)) {
      throw new DuplicateConflictError({
        detail: err.detail,
        candidates: err.data.candidates,
        duplicate_review_id: err.data.duplicate_review_id,
        duplicate_review_ids: err.data.duplicate_review_ids,
      })
    }
    throw err
  }
}

export function correctPatient(
  id: string,
  data: Partial<PatientInput>,
) {
  return api<PatientDetail>(`/api/patients/${id}/`, {
    method: 'PATCH',
    body: JSON.stringify(data),
  })
}

export function resolveDuplicateReview(
  candidatePatientId: string,
  data: {
    duplicate_review_id: string
    decision: 'different_person' | 'same_person'
    reason: string
  },
) {
  return api<DuplicateReviewResult>(
    `/api/patients/${candidatePatientId}/duplicate-review/`,
    {
      method: 'POST',
      body: JSON.stringify(data),
    },
  )
}

export function listCorrections(id: string) {
  return api<Paginated<PatientCorrection>>(`/api/patients/${id}/corrections/`)
}

export function listDuplicates(id: string) {
  return api<Paginated<DuplicateCandidateRecord>>(
    `/api/patients/${id}/duplicates/`,
  )
}

export function changePatientStatus(
  id: string,
  data: { status: 'Inactive' | 'Archived'; reason: string },
) {
  return api<PatientDetail>(`/api/patients/${id}/status/`, {
    method: 'POST',
    body: JSON.stringify(data),
  })
}

export function mergePatients(
  keptPatientId: string,
  data: { losing_patient_id: string; reason: string },
) {
  return api<MergeResult>(`/api/patients/${keptPatientId}/merge/`, {
    method: 'POST',
    body: JSON.stringify(data),
  })
}
