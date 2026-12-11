import { api } from '@/lib/api'
import type { Paginated } from '@/lib/organization'

/**
 * API client for laboratory requests and results (Spec 007, M6).
 *
 * The backend is authoritative on validation (FR-021) and permissions
 * (permissions table): a Doctor creates a request on a finalised
 * encounter and cancels their own requests before completion; Lab
 * staff advance status, enter results, and correct completed results;
 * Admin has NO lab access at all; Receptionist / Nurse / Pharmacist /
 * Billing have no lab access in v1. The frontend only hides controls
 * and shows the field errors the backend returns.
 *
 * There is NO approval step in v1 (L-10): a result entered by Lab
 * staff completes the request, approval_status is always
 * "Not required", and there is no approve endpoint to call — so this
 * client has no approve function, and no page built on it may show
 * an approve action.
 *
 * Field names follow the API: `test_name` is free text in v1 (L-08,
 * no catalog); `specimen_type` is optional at creation and required
 * at the Collected step (T03 judgement call #3); a result carries
 * `value`, `unit`, and `reference_range`, all required (L-07);
 * corrections target `value`, `unit`, or `reference_range` with a
 * reason (L-12). Results are nested in the request detail (T03
 * judgement call #7) — there is no separate results list endpoint.
 *
 * List rows carry the patient as MRN + name ONLY — the backend never
 * sends national_id in a lab representation (L-06), and this client
 * has no patient-detail fetch to display more.
 *
 * Judgement calls (for the M6-T06 review):
 * 1. `nextLabStatus` returns the single permitted next state, or
 *    null when the request is In-progress (reached Completed only by
 *    entering a result), Completed, or Cancelled — the UI never
 *    offers an advance naming Completed or Cancelled (T03 judgement
 *    call #1).
 * 2. The result-entry form is shown for In-progress AND Completed
 *    requests (T03 judgement call #2: a Completed request may take a
 *    further panel result). CONFIRMED in M6-T06: US2-4 was amended
 *    so results are entered only from In-progress or Completed —
 *    the client does not gate result entry by status beyond what
 *    the backend enforces.
 */

export type LabRequestStatus =
  | 'Requested'
  | 'Collected'
  | 'Received'
  | 'In-progress'
  | 'Completed'
  | 'Cancelled'

export const LAB_STATUSES: LabRequestStatus[] = [
  'Requested',
  'Collected',
  'Received',
  'In-progress',
  'Completed',
  'Cancelled',
]

/** The single permitted next state, or null when no advance exists. */
export function nextLabStatus(
  status: LabRequestStatus,
): LabRequestStatus | null {
  switch (status) {
    case 'Requested':
      return 'Collected'
    case 'Collected':
      return 'Received'
    case 'Received':
      return 'In-progress'
    default:
      return null
  }
}

export type LabResultField = 'value' | 'unit' | 'reference_range'

export const LAB_RESULT_FIELDS: LabResultField[] = [
  'value',
  'unit',
  'reference_range',
]

export function labResultFieldLabel(field: LabResultField | string): string {
  switch (field) {
    case 'value':
      return 'Result value'
    case 'unit':
      return 'Unit'
    case 'reference_range':
      return 'Reference range'
    default:
      return field
  }
}

export interface LabPatientRef {
  id: string
  mrn: string
  full_name: string
}

export interface LabUserRef {
  id: number
  username: string
  full_name: string
}

export interface LabEncounterRef {
  id: string
  status: string
  encounter_datetime: string
}

export interface LabResultCorrection {
  id: string
  field: string
  old_value: string
  new_value: string
  author: string | null
  reason: string
  created_at: string
}

export interface LabResult {
  id: string
  value: string
  unit: string
  reference_range: string
  author: string | null
  entered_at: string
  approved_by: string | null
  approved_at: string | null
  approval_status: string
  corrections: LabResultCorrection[]
  created_at: string
}

export interface LabRequest {
  id: string
  patient: LabPatientRef
  encounter: LabEncounterRef
  requester: LabUserRef
  test_name: string
  specimen_type: string | null
  collected_at: string | null
  collected_by: string | null
  status: LabRequestStatus
  results: LabResult[]
  created_by: string | null
  created_at: string
  updated_at: string
  cancelled_by: string | null
  cancelled_at: string | null
  cancellation_reason: string | null
}

export type LabRequestListItem = LabRequest

export interface LabRequestCreateInput {
  patient: string
  encounter: string
  test_name: string
  specimen_type?: string
}

export interface LabRequestAdvanceInput {
  status: LabRequestStatus
  specimen_type?: string
  collected_at?: string
}

export interface LabResultCreateInput {
  value: string
  unit: string
  reference_range: string
}

export interface LabResultCorrectionInput {
  field: LabResultField
  new_value: string
  reason: string
}

// --- Role gates (Spec 007 permissions table) --------------------------
// Role values are the stored lowercase values ('admin', 'doctor',
// 'lab_technician', …); compare case-insensitively so a display-case
// value still gates correctly.

export const LAB_VIEW_ROLES = ['doctor', 'lab_technician']

export function canViewLabRequests(role: string | null | undefined): boolean {
  return (
    typeof role === 'string' &&
    LAB_VIEW_ROLES.includes(role.toLowerCase())
  )
}

/** May create a lab request — Doctor only (US1-5: a Receptionist is
 * denied by the backend, not just hidden in the UI). */
export function canCreateLabRequests(
  role: string | null | undefined,
): boolean {
  return typeof role === 'string' && role.toLowerCase() === 'doctor'
}

/** May advance processing status — Lab staff only (US2-7, L-03). */
export function canProcessLabRequests(
  role: string | null | undefined,
): boolean {
  return typeof role === 'string' && role.toLowerCase() === 'lab_technician'
}

/** May enter results — Lab staff only (US2-7, L-03). */
export function canEnterLabResults(
  role: string | null | undefined,
): boolean {
  return typeof role === 'string' && role.toLowerCase() === 'lab_technician'
}

/** May correct a completed result — Lab staff only (L-12). */
export function canCorrectLabResults(
  role: string | null | undefined,
): boolean {
  return typeof role === 'string' && role.toLowerCase() === 'lab_technician'
}

/** May cancel a request — the requesting Doctor (own requests) or Lab
 * staff, before completion only (US2-6, L-05). The backend checks
 * ownership and status; the UI only hides the form. */
export function canCancelLabRequest(
  role: string | null | undefined,
): boolean {
  return (
    typeof role === 'string' &&
    ['doctor', 'lab_technician'].includes(role.toLowerCase())
  )
}

/** Display a stored UTC datetime in Asia/Karachi (ADR-001). */
export function formatLabDateTime(iso: string): string {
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

// --- Lab requests (FR-014/FR-015) --------------------------------------

export function listLabRequests(params?: {
  patient?: string
  encounter?: string
  status?: LabRequestStatus
  requester?: number
  page?: number
  page_size?: number
  ordering?: string
}) {
  return api<Paginated<LabRequestListItem>>(
    `/api/lab-requests/${query({
      patient: params?.patient,
      encounter: params?.encounter,
      status: params?.status,
      requester: params?.requester,
      page: params?.page,
      page_size: params?.page_size,
      ordering: params?.ordering,
    })}`,
  )
}

export function getLabRequest(id: string) {
  return api<LabRequest>(`/api/lab-requests/${id}/`)
}

export function createLabRequest(data: LabRequestCreateInput) {
  return api<LabRequest>('/api/lab-requests/', {
    method: 'POST',
    body: JSON.stringify(data),
  })
}

export function advanceLabRequest(id: string, data: LabRequestAdvanceInput) {
  return api<LabRequest>(`/api/lab-requests/${id}/advance/`, {
    method: 'POST',
    body: JSON.stringify(data),
  })
}

export function cancelLabRequest(id: string, reason: string) {
  return api<LabRequest>(`/api/lab-requests/${id}/cancel/`, {
    method: 'POST',
    body: JSON.stringify({ reason }),
  })
}

export function enterLabResult(id: string, data: LabResultCreateInput) {
  return api<LabResult>(`/api/lab-requests/${id}/results/`, {
    method: 'POST',
    body: JSON.stringify(data),
  })
}

// --- Lab results (FR-015a/FR-015c) --------------------------------------

export function getLabResult(id: string) {
  return api<LabResult>(`/api/lab-results/${id}/`)
}

export function listResultCorrections(id: string) {
  return api<Paginated<LabResultCorrection>>(
    `/api/lab-results/${id}/corrections/`,
  )
}

export function createResultCorrection(
  id: string,
  data: LabResultCorrectionInput,
) {
  return api<LabResultCorrection>(`/api/lab-results/${id}/corrections/`, {
    method: 'POST',
    body: JSON.stringify(data),
  })
}
