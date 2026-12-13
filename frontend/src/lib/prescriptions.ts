import { api } from '@/lib/api'
import type { Paginated } from '@/lib/organization'

/**
 * API client for prescriptions (Spec 006, M7).
 *
 * The backend is authoritative on validation (FR-021) and permissions
 * (permissions table): a Doctor creates a prescription only on their
 * own finalised encounter (P-13), sees only their own prescriptions
 * (P-12), and only the prescriber edits a Draft, finalises, or
 * cancels (P-07). Admin has NO prescription access in v1, and
 * neither do Receptionist / Nurse / Lab Technician / Pharmacist
 * (P-09) / Billing. The frontend only hides controls and shows the
 * field errors the backend returns.
 *
 * One record is exactly one medication (P-11); the six structured
 * fields are free text with no catalog in v1 (P-06), so this client
 * has no catalog/autocomplete/suggestion call, and no page built on
 * it may suggest a medication, dose, or duration (FR-013d). There is
 * no safety checking (P-08), no dispensing (P-09), and no print step
 * (P-10) — so there are no such endpoints to call.
 *
 * List and detail rows carry the patient as MRN + name ONLY — the
 * backend never sends national_id in a prescription representation —
 * and the encounter as id + status + datetime only, never notes or
 * diagnoses (api-contract §10).
 *
 * Judgement calls (for the M7-T06 review):
 * 1. A single `canViewPrescriptions` gate covers list, detail,
 *    create, edit, finalise, and cancel: every prescription action
 *    is Doctor-only, and object-level prescriber checks are the
 *    backend's (P-07, P-12). Unlike laboratory there is no second
 *    role with partial access to split gates for.
 */

export type PrescriptionStatus = 'Draft' | 'Finalized' | 'Cancelled'

export const PRESCRIPTION_STATUSES: PrescriptionStatus[] = [
  'Draft',
  'Finalized',
  'Cancelled',
]

export interface PrescriptionPatientRef {
  id: string
  mrn: string
  full_name: string
}

export interface PrescriptionUserRef {
  id: number
  username: string
  full_name: string
}

export interface PrescriptionEncounterRef {
  id: string
  status: string
  encounter_datetime: string
}

export interface Prescription {
  id: string
  patient: PrescriptionPatientRef
  encounter: PrescriptionEncounterRef
  prescriber: PrescriptionUserRef
  medication_name: string
  strength: string
  dosage: string
  route: string
  frequency: string
  duration: string
  instructions: string | null
  status: PrescriptionStatus
  created_by: string | null
  created_at: string
  updated_at: string
  finalised_by: string | null
  finalised_at: string | null
  cancelled_by: string | null
  cancelled_at: string | null
  cancellation_reason: string | null
}

export type PrescriptionListItem = Prescription

export interface PrescriptionCreateInput {
  encounter: string
  medication_name: string
  strength: string
  dosage: string
  route: string
  frequency: string
  duration: string
  instructions?: string
}

export interface PrescriptionUpdateInput {
  medication_name?: string
  strength?: string
  dosage?: string
  route?: string
  frequency?: string
  duration?: string
  instructions?: string | null
}

// --- Role gate (Spec 006 permissions table) ---------------------------
// Role values are the stored lowercase values ('admin', 'doctor',
// 'pharmacist', …); compare case-insensitively so a display-case
// value still gates correctly.

/** May use prescriptions at all — Doctor only (P-09, P-12). Every
 * other role, including Admin and Pharmacist, has no prescription
 * access in v1 and must make no prescription API call. */
export function canViewPrescriptions(
  role: string | null | undefined,
): boolean {
  return typeof role === 'string' && role.toLowerCase() === 'doctor'
}

/** Display a stored UTC datetime in Asia/Karachi (ADR-001). */
export function formatPrescriptionDateTime(iso: string): string {
  return new Date(iso).toLocaleString('en-GB', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Asia/Karachi',
  })
}

function query(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) search.set(key, String(value))
  }
  const text = search.toString()
  return text ? `?${text}` : ''
}

// --- Prescriptions (FR-013–FR-013d, FR-020–FR-024) ---------------------

export function listPrescriptions(params?: {
  encounter?: string
  patient?: string
  status?: PrescriptionStatus
  page?: number
  page_size?: number
  ordering?: string
}) {
  return api<Paginated<PrescriptionListItem>>(
    `/api/prescriptions/${query({
      encounter: params?.encounter,
      patient: params?.patient,
      status: params?.status,
      page: params?.page,
      page_size: params?.page_size,
      ordering: params?.ordering,
    })}`,
  )
}

export function getPrescription(id: string) {
  return api<Prescription>(`/api/prescriptions/${id}/`)
}

export function createPrescription(data: PrescriptionCreateInput) {
  return api<Prescription>('/api/prescriptions/', {
    method: 'POST',
    body: JSON.stringify(data),
  })
}

export function updatePrescription(
  id: string,
  data: PrescriptionUpdateInput,
) {
  return api<Prescription>(`/api/prescriptions/${id}/`, {
    method: 'PATCH',
    body: JSON.stringify(data),
  })
}

export function finalizePrescription(id: string) {
  return api<Prescription>(`/api/prescriptions/${id}/finalize/`, {
    method: 'POST',
  })
}

export function cancelPrescription(id: string, reason: string) {
  return api<Prescription>(`/api/prescriptions/${id}/cancel/`, {
    method: 'POST',
    body: JSON.stringify({ reason }),
  })
}
