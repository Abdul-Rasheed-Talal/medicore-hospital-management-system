import { api } from '@/lib/api'
import type { Paginated } from '@/lib/organization'

/**
 * API client for encounters (Spec 005, M5).
 *
 * The backend is authoritative on validation (FR-021) and permissions
 * (permissions table): a Doctor starts, edits, finalises, and corrects
 * only their own encounters; a Receptionist sees schedule context only
 * (no clinical content); Admin has NO encounter access at all (E-12);
 * Nurse / Lab / Pharmacist / Billing have no encounter access in v1.
 * The frontend only hides controls; the backend enforces.
 *
 * Field names follow the API: `encounter_datetime` is an ISO datetime
 * (UTC on the wire, displayed in Asia/Karachi); `notes` is the single
 * "Clinical notes" text area (E-10); `diagnoses` are free-text entries
 * (E-03), appended by PATCH and removed by DELETE on a draft only
 * (T03 judgement call #4). Finalising does NOT change the linked
 * appointment status (E-15).
 *
 * List rows: a Doctor's rows carry reason_for_visit (the list payload
 * includes the full representation); a Receptionist's rows are the
 * schedule representation only — no clinical fields at runtime
 * (api-contract §9). The page reads clinical fields only for a
 * Doctor, so the optional `reason_for_visit` on the list item is
 * honest for both shapes.
 */

export type EncounterStatus = 'Draft' | 'Finalized'

export const ENCOUNTER_STATUSES: EncounterStatus[] = ['Draft', 'Finalized']

export interface EncounterPatientRef {
  id: string
  mrn: string
  full_name: string
}

export interface EncounterClinicianRef {
  id: number
  username: string
  full_name: string
}

export interface EncounterAppointmentRef {
  id: string
  scheduled_start: string
  status: string
}

export interface DiagnosisEntry {
  id: string
  diagnosis_text: string
  author: string | null
  created_at: string
}

export type CorrectionField = 'reason_for_visit' | 'notes' | 'diagnosis'

export const CORRECTION_FIELDS: CorrectionField[] = [
  'reason_for_visit',
  'notes',
  'diagnosis',
]

export function correctionFieldLabel(field: CorrectionField | string): string {
  switch (field) {
    case 'reason_for_visit':
      return 'Reason for visit'
    case 'notes':
      return 'Clinical notes'
    case 'diagnosis':
      return 'Diagnosis entry'
    default:
      return field
  }
}

export interface EncounterCorrection {
  id: string
  field: string
  diagnosis_entry: string | null
  old_value: string
  new_value: string
  author: string | null
  reason: string
  created_at: string
}

export interface EncounterListItem {
  id: string
  patient: EncounterPatientRef
  appointment: EncounterAppointmentRef | null
  clinician: EncounterClinicianRef
  encounter_datetime: string
  /** Present on a Doctor's rows; absent on a Receptionist's
   * schedule-context rows (see the module comment). */
  reason_for_visit?: string
  status: EncounterStatus
  created_at: string
}

export interface Encounter extends EncounterListItem {
  reason_for_visit: string
  notes: string | null
  diagnoses: DiagnosisEntry[]
  corrections: EncounterCorrection[]
  finalised_by: string | null
  finalised_at: string | null
  created_by: string | null
  updated_at: string
}

export interface EncounterStartInput {
  patient: string
  appointment?: string | null
  walk_in?: boolean
  encounter_datetime?: string
  reason_for_visit: string
}

export interface EncounterUpdateInput {
  reason_for_visit?: string
  encounter_datetime?: string
  notes?: string
  diagnoses?: string[]
}

export interface CorrectionInput {
  target: CorrectionField
  diagnosis_id?: string
  new_value: string
  reason: string
}

// --- Role gates (Spec 005 permissions table) --------------------------
// Role values are the stored lowercase values ('admin', 'doctor', …);
// compare case-insensitively so a display-case value still gates
// correctly.

export const ENCOUNTER_VIEW_ROLES = ['doctor', 'receptionist']

export const ENCOUNTER_WRITE_ROLES = ['doctor']

export function canViewEncounters(role: string | null | undefined): boolean {
  return (
    typeof role === 'string' &&
    ENCOUNTER_VIEW_ROLES.includes(role.toLowerCase())
  )
}

/** May start an encounter — Doctor only (US1-6: a Receptionist is
 * denied by the backend, not just hidden in the UI). */
export function canStartEncounters(role: string | null | undefined): boolean {
  return (
    typeof role === 'string' &&
    ENCOUNTER_WRITE_ROLES.includes(role.toLowerCase())
  )
}

/** May edit a draft, finalise, or correct — Doctor only (E-07/E-13). */
export function canWriteEncounters(role: string | null | undefined): boolean {
  return (
    typeof role === 'string' &&
    ENCOUNTER_WRITE_ROLES.includes(role.toLowerCase())
  )
}

/** Display a stored UTC datetime in Asia/Karachi (ADR-001). */
export function formatEncounterDateTime(iso: string): string {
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

// --- Encounters (FR-011–FR-024) ----------------------------------------

export function listEncounters(params?: {
  patient?: string
  status?: EncounterStatus
  clinician?: number
  date_from?: string
  date_to?: string
  page?: number
  page_size?: number
  ordering?: string
}) {
  return api<Paginated<EncounterListItem>>(
    `/api/encounters/${query({
      patient: params?.patient,
      status: params?.status,
      clinician: params?.clinician,
      date_from: params?.date_from,
      date_to: params?.date_to,
      page: params?.page,
      page_size: params?.page_size,
      ordering: params?.ordering,
    })}`,
  )
}

export function getEncounter(id: string) {
  return api<Encounter>(`/api/encounters/${id}/`)
}

export function startEncounter(data: EncounterStartInput) {
  return api<Encounter>('/api/encounters/', {
    method: 'POST',
    body: JSON.stringify(data),
  })
}

export function updateEncounter(
  id: string,
  data: EncounterUpdateInput,
) {
  return api<Encounter>(`/api/encounters/${id}/`, {
    method: 'PATCH',
    body: JSON.stringify(data),
  })
}

export function finalizeEncounter(id: string) {
  return api<Encounter>(`/api/encounters/${id}/finalize/`, {
    method: 'POST',
  })
}

export function listCorrections(id: string) {
  return api<Paginated<EncounterCorrection>>(
    `/api/encounters/${id}/corrections/`,
  )
}

export function createCorrection(id: string, data: CorrectionInput) {
  return api<EncounterCorrection>(`/api/encounters/${id}/corrections/`, {
    method: 'POST',
    body: JSON.stringify(data),
  })
}

export function deleteDiagnosis(id: string, entryId: string) {
  return api<void>(`/api/encounters/${id}/diagnoses/${entryId}/`, {
    method: 'DELETE',
  })
}
