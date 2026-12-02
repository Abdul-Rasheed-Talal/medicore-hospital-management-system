import { api } from '@/lib/api'
import type { Paginated } from '@/lib/organization'

/**
 * API client for appointments (Spec 004, M4).
 *
 * The backend is authoritative on validation (FR-002) and permissions
 * (FR-012): Receptionist/Admin book and manage, Doctor is read-only on
 * their own appointments (and may complete their own Arrived ones),
 * Nurse reads only their own department's schedule, Lab / Pharmacist /
 * Billing have no appointment access in v1. The frontend only hides
 * controls; the backend enforces.
 *
 * Field names follow the API: `scheduled_start` / `scheduled_end` are
 * ISO datetimes (UTC on the wire, displayed in Asia/Karachi);
 * `duration_minutes` defaults to 30 and stays on the 30-minute grid
 * (D-09/D-14). Schedule rows carry patient name + MRN only — no
 * national_id in any form (FR-016).
 *
 * Judgement calls (for the M4-T06 review):
 * 1. The staff endpoint has no role filter, so the booking form's
 *    provider picker lists Active staff and filters to Doctor-role
 *    profiles client-side.
 * 2. The slot picker offers all 48 half-hour slots (00:00–23:30) — the
 *    spec fixes the :00/:30 grid (D-14) but defines no clinic hours,
 *    so no hours are invented here; the backend stays authoritative.
 */

export type AppointmentStatus =
  | 'Scheduled'
  | 'Arrived'
  | 'Completed'
  | 'Cancelled'
  | 'No-show'

export const APPOINTMENT_STATUSES: AppointmentStatus[] = [
  'Scheduled',
  'Arrived',
  'Completed',
  'Cancelled',
  'No-show',
]

export interface AppointmentPatientRef {
  id: string
  mrn: string
  full_name: string
}

export interface AppointmentProviderRef {
  id: number
  staff_id: string
  full_name: string
}

export interface AppointmentDepartmentRef {
  id: number
  code: string
  name: string
}

export interface AppointmentVisitTypeRef {
  id: number
  name: string
}

export interface Appointment {
  id: string
  patient: AppointmentPatientRef
  provider: AppointmentProviderRef
  department: AppointmentDepartmentRef
  visit_type: AppointmentVisitTypeRef
  scheduled_start: string
  scheduled_end: string
  duration_minutes: number
  status: AppointmentStatus
  status_reason: string | null
  notes: string
  arrived_at: string | null
  created_by: string | null
  created_at: string
  updated_at: string
}

export interface AppointmentInput {
  patient: string
  provider: number
  visit_type: number
  department?: number | null
  scheduled_start: string
  duration_minutes?: number
  scheduled_end?: string
  notes?: string
}

/** Terminal states accept no further change (D-01). */
export const TERMINAL_STATUSES: AppointmentStatus[] = [
  'Completed',
  'Cancelled',
  'No-show',
]

export function isTerminalStatus(status: AppointmentStatus): boolean {
  return TERMINAL_STATUSES.includes(status)
}

// --- Role gates (Spec 004 permissions table) --------------------------
// Role values are the stored lowercase values ('admin', 'doctor', …);
// compare case-insensitively so a display-case value still gates
// correctly.

export const APPOINTMENT_VIEW_ROLES = [
  'receptionist',
  'admin',
  'doctor',
  'nurse',
]

export const APPOINTMENT_WRITE_ROLES = ['receptionist', 'admin']

export const APPOINTMENT_COMPLETE_ROLES = [
  'receptionist',
  'admin',
  'doctor',
]

export function canViewAppointments(role: string | null | undefined): boolean {
  return (
    typeof role === 'string' &&
    APPOINTMENT_VIEW_ROLES.includes(role.toLowerCase())
  )
}

export function canWriteAppointments(
  role: string | null | undefined,
): boolean {
  return (
    typeof role === 'string' &&
    APPOINTMENT_WRITE_ROLES.includes(role.toLowerCase())
  )
}

/** May mark an Arrived appointment Completed. A Doctor's list is
 * already scoped to their own appointments by the backend, so anything
 * they see is theirs to complete; the backend still enforces "own". */
export function canCompleteAppointments(
  role: string | null | undefined,
): boolean {
  return (
    typeof role === 'string' &&
    APPOINTMENT_COMPLETE_ROLES.includes(role.toLowerCase())
  )
}

/** A date as YYYY-MM-DD in the browser's local time — the default day
 * for the schedule list. */
export function localDateString(date: Date): string {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

/** Display a stored UTC datetime in Asia/Karachi (ADR-001). */
export function formatAppointmentTime(iso: string): string {
  return new Date(iso).toLocaleTimeString('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Asia/Karachi',
  })
}

/** The Karachi calendar date (YYYY-MM-DD) of a stored UTC datetime —
 * what the booking/reschedule date inputs show. */
export function karachiDateString(iso: string): string {
  return new Date(iso).toLocaleDateString('en-CA', {
    timeZone: 'Asia/Karachi',
  })
}

/** The Karachi wall-clock time (HH:MM) of a stored UTC datetime —
 * what the slot picker shows. */
export function karachiTimeString(iso: string): string {
  return new Date(iso).toLocaleTimeString('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZone: 'Asia/Karachi',
  })
}

/** Combine a Karachi date + slot into the ISO datetime the API takes.
 * The +05:00 offset is explicit so the result does not depend on the
 * browser's own timezone. */
export function karachiDateTimeToIso(date: string, time: string): string {
  return new Date(`${date}T${time}:00+05:00`).toISOString()
}

export function formatAppointmentDateTime(iso: string): string {
  return new Date(iso).toLocaleString('en-GB', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Asia/Karachi',
  })
}

/** The 48 half-hour slots of the day (D-14 grid, no clinic hours
 * invented — see the module comment, judgement call #2). */
export function slotOptions(): string[] {
  const slots: string[] = []
  for (let hour = 0; hour < 24; hour++) {
    for (const minute of [0, 30]) {
      slots.push(
        `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
      )
    }
  }
  return slots
}

/** Durations the booking form offers (D-09: 30 default, multiple of
 * 30, up to the backend's 240 cap). */
export const DURATION_OPTIONS = [30, 60, 90, 120, 150, 180, 210, 240]

/** True while check-in is allowed: from 30 minutes before to 30
 * minutes after the start (D-11). */
export function isCheckInWindowOpen(
  scheduledStart: string,
  now: Date = new Date(),
): boolean {
  const start = new Date(scheduledStart).getTime()
  const windowMs = 30 * 60 * 1000
  return now.getTime() >= start - windowMs && now.getTime() <= start + windowMs
}

function query(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) search.set(key, String(value))
  }
  const text = search.toString()
  return text ? `?${text}` : ''
}

// --- Appointments (FR-001–FR-010) --------------------------------------

export function listAppointments(params?: {
  date?: string
  date_from?: string
  date_to?: string
  patient?: string
  provider?: number
  department?: number
  status?: AppointmentStatus
  search?: string
  page?: number
  page_size?: number
  ordering?: string
}) {
  return api<Paginated<Appointment>>(
    `/api/appointments/${query({
      date: params?.date,
      date_from: params?.date_from,
      date_to: params?.date_to,
      patient: params?.patient,
      provider: params?.provider,
      department: params?.department,
      status: params?.status,
      search: params?.search,
      page: params?.page,
      page_size: params?.page_size,
      ordering: params?.ordering,
    })}`,
  )
}

export function getAppointment(id: string) {
  return api<Appointment>(`/api/appointments/${id}/`)
}

export function createAppointment(data: AppointmentInput) {
  return api<Appointment>('/api/appointments/', {
    method: 'POST',
    body: JSON.stringify(data),
  })
}

export function rescheduleAppointment(
  id: string,
  data: Partial<AppointmentInput>,
) {
  return api<Appointment>(`/api/appointments/${id}/`, {
    method: 'PATCH',
    body: JSON.stringify(data),
  })
}

export function checkInAppointment(id: string) {
  return api<Appointment>(`/api/appointments/${id}/check-in/`, {
    method: 'POST',
  })
}

export function completeAppointment(id: string) {
  return api<Appointment>(`/api/appointments/${id}/complete/`, {
    method: 'POST',
  })
}

export function cancelAppointment(id: string, data: { reason: string }) {
  return api<Appointment>(`/api/appointments/${id}/cancel/`, {
    method: 'POST',
    body: JSON.stringify(data),
  })
}

export function noShowAppointment(id: string, data: { reason: string }) {
  return api<Appointment>(`/api/appointments/${id}/no-show/`, {
    method: 'POST',
    body: JSON.stringify(data),
  })
}
