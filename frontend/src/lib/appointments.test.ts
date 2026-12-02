import { describe, expect, it, vi, beforeEach } from 'vitest'
import {
  canCompleteAppointments,
  canViewAppointments,
  canWriteAppointments,
  cancelAppointment,
  checkInAppointment,
  completeAppointment,
  createAppointment,
  getAppointment,
  karachiDateString,
  karachiDateTimeToIso,
  karachiTimeString,
  listAppointments,
  localDateString,
  noShowAppointment,
  rescheduleAppointment,
  type AppointmentInput,
} from '@/lib/appointments'

function jsonResponse(status: number, payload: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  } as Response
}

const appointment = {
  id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  patient: {
    id: '11111111-1111-1111-1111-111111111111',
    mrn: 'MC-2026-000001',
    full_name: 'Ahmed Raza',
  },
  provider: { id: 5, staff_id: 'STF-2026-0001', full_name: 'Dr Sara Khan' },
  department: { id: 2, code: 'OPD', name: 'Outpatient' },
  visit_type: { id: 3, name: 'Follow-up' },
  scheduled_start: '2026-12-02T05:00:00Z',
  scheduled_end: '2026-12-02T05:30:00Z',
  duration_minutes: 30,
  status: 'Scheduled',
  status_reason: null,
  notes: '',
  arrived_at: null,
  created_by: 'receptionist1',
  created_at: '2026-12-01T00:00:00Z',
  updated_at: '2026-12-01T00:00:00Z',
}

const booking: AppointmentInput = {
  patient: '11111111-1111-1111-1111-111111111111',
  provider: 5,
  visit_type: 3,
  scheduled_start: '2026-12-02T05:00:00Z',
  duration_minutes: 30,
  notes: 'First visit',
}

describe('appointments API client', () => {
  const fetchMock = vi.fn()

  beforeEach(() => {
    fetchMock.mockReset()
    vi.stubGlobal('fetch', fetchMock)
  })

  it('lists appointments with the date and filter params', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(200, { count: 1, next: null, previous: null, results: [appointment] }),
    )
    const page = await listAppointments({
      date: '2026-12-02',
      provider: 5,
      status: 'Scheduled',
      search: 'MC-2026-000001',
      page: 2,
    })
    expect(page.results).toHaveLength(1)
    const url = String(fetchMock.mock.calls[0][0])
    expect(url).toContain('/api/appointments/')
    expect(url).toContain('date=2026-12-02')
    expect(url).toContain('provider=5')
    expect(url).toContain('status=Scheduled')
    expect(url).toContain('search=MC-2026-000001')
    expect(url).toContain('page=2')
  })

  it('lists appointments with the date-range, department and patient params', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(200, { count: 0, next: null, previous: null, results: [] }),
    )
    await listAppointments({
      date_from: '2026-12-02',
      date_to: '2026-12-05',
      department: 2,
      patient: '11111111-1111-1111-1111-111111111111',
      page_size: 20,
      ordering: '-scheduled_start',
    })
    const url = String(fetchMock.mock.calls[0][0])
    expect(url).toContain('date_from=2026-12-02')
    expect(url).toContain('date_to=2026-12-05')
    expect(url).toContain('department=2')
    expect(url).toContain('patient=11111111-1111-1111-1111-111111111111')
    expect(url).toContain('page_size=20')
    expect(url).toContain('ordering=-scheduled_start')
  })

  it('gets one appointment by id', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, appointment))
    const result = await getAppointment(appointment.id)
    expect(result.patient.mrn).toBe('MC-2026-000001')
    expect(fetchMock.mock.calls[0][0]).toBe(
      `/api/appointments/${appointment.id}/`,
    )
  })

  it('creates an appointment with the booking payload', async () => {
    fetchMock.mockResolvedValue(jsonResponse(201, appointment))
    const result = await createAppointment(booking)
    expect(result.status).toBe('Scheduled')
    const [, options] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(options.method).toBe('POST')
    expect(JSON.parse(String(options.body))).toEqual(booking)
  })

  it('reschedules with a PATCH of the changed fields', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, appointment))
    await rescheduleAppointment(appointment.id, {
      scheduled_start: '2026-12-02T06:00:00Z',
      duration_minutes: 60,
    })
    const [url, options] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe(`/api/appointments/${appointment.id}/`)
    expect(options.method).toBe('PATCH')
    expect(JSON.parse(String(options.body))).toEqual({
      scheduled_start: '2026-12-02T06:00:00Z',
      duration_minutes: 60,
    })
  })

  it('posts check-in and complete to the action endpoints', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(200, { ...appointment, status: 'Arrived' }),
    )
    await checkInAppointment(appointment.id)
    expect(fetchMock.mock.calls[0][0]).toBe(
      `/api/appointments/${appointment.id}/check-in/`,
    )
    expect((fetchMock.mock.calls[0][1] as RequestInit).method).toBe('POST')

    fetchMock.mockResolvedValue(
      jsonResponse(200, { ...appointment, status: 'Completed' }),
    )
    await completeAppointment(appointment.id)
    expect(fetchMock.mock.calls[1][0]).toBe(
      `/api/appointments/${appointment.id}/complete/`,
    )
  })

  it('posts cancel and no-show with the mandatory reason', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(200, { ...appointment, status: 'Cancelled' }),
    )
    await cancelAppointment(appointment.id, { reason: 'Patient called off' })
    const [, options] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(options.method).toBe('POST')
    expect(JSON.parse(String(options.body))).toEqual({
      reason: 'Patient called off',
    })

    fetchMock.mockResolvedValue(
      jsonResponse(200, { ...appointment, status: 'No-show' }),
    )
    await noShowAppointment(appointment.id, { reason: 'Did not arrive' })
    expect(fetchMock.mock.calls[1][0]).toBe(
      `/api/appointments/${appointment.id}/no-show/`,
    )
    expect(JSON.parse(String((fetchMock.mock.calls[1][1] as RequestInit).body))).toEqual({
      reason: 'Did not arrive',
    })
  })
})

describe('appointment role gates (Spec 004 permissions table)', () => {
  it('Receptionist and Admin can view and write', () => {
    for (const role of ['receptionist', 'admin']) {
      expect(canViewAppointments(role)).toBe(true)
      expect(canWriteAppointments(role)).toBe(true)
      expect(canCompleteAppointments(role)).toBe(true)
    }
  })

  it('Doctor can view and complete, but not book or manage', () => {
    expect(canViewAppointments('doctor')).toBe(true)
    expect(canWriteAppointments('doctor')).toBe(false)
    expect(canCompleteAppointments('doctor')).toBe(true)
  })

  it('Nurse can view only', () => {
    expect(canViewAppointments('nurse')).toBe(true)
    expect(canWriteAppointments('nurse')).toBe(false)
    expect(canCompleteAppointments('nurse')).toBe(false)
  })

  it('Lab, Pharmacist and Billing have no appointment access in v1', () => {
    for (const role of ['lab_technician', 'pharmacist', 'billing']) {
      expect(canViewAppointments(role)).toBe(false)
      expect(canWriteAppointments(role)).toBe(false)
      expect(canCompleteAppointments(role)).toBe(false)
    }
  })

  it('role comparison is case-insensitive', () => {
    expect(canViewAppointments('Doctor')).toBe(true)
    expect(canWriteAppointments('Admin')).toBe(true)
  })
})

describe('localDateString', () => {
  it('formats a date as YYYY-MM-DD in local time', () => {
    const date = new Date(2026, 11, 2, 10, 30, 0)
    expect(localDateString(date)).toBe('2026-12-02')
  })
})

describe('Karachi date/time helpers', () => {
  it('reads the Karachi date and time of a stored UTC datetime', () => {
    // 10:00 in Karachi is 05:00 UTC.
    expect(karachiDateString('2026-12-02T05:00:00Z')).toBe('2026-12-02')
    expect(karachiTimeString('2026-12-02T05:00:00Z')).toBe('10:00')
  })

  it('combines a Karachi date + slot into an ISO datetime', () => {
    expect(karachiDateTimeToIso('2026-12-02', '10:00')).toBe(
      '2026-12-02T05:00:00.000Z',
    )
  })
})
