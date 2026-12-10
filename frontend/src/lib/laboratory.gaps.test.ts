/**
 * Laboratory tests round (Spec 007, M6-T05): API-client gap analysis.
 *
 * The T04 lib suite covers list (status/page, patient/encounter),
 * get, create, advance, cancel, result entry, get result, create
 * correction, error surfacing, datetime formatting, nextLabStatus,
 * and most role helpers. This file closes the gaps:
 *
 * - FR-015c: listResultCorrections calls the corrections endpoint
 *   and returns the paginated history.
 * - Permissions table: only Lab staff may correct results
 *   (canCorrectLabResults) — the one role helper T04 did not cover.
 * - FR-024: listLabRequests accepts a requester filter and an
 *   ordering (the client builds the query the backend offers).
 * - FR-015a: entering a result and creating a correction propagate
 *   a backend 400 as an ApiError with field errors (the write paths
 *   T04 covered only through the pages).
 */

import { describe, expect, it, vi, beforeEach } from 'vitest'
import {
  canCorrectLabResults,
  createResultCorrection,
  enterLabResult,
  listLabRequests,
  listResultCorrections,
  type LabResultCorrection,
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

describe('laboratory API client gaps', () => {
  const fetchMock = vi.fn()

  beforeEach(() => {
    fetchMock.mockReset()
    vi.stubGlobal('fetch', fetchMock)
  })

  it('lists result corrections from the corrections endpoint', async () => {
    const correction: LabResultCorrection = {
      id: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
      field: 'value',
      old_value: '5.2',
      new_value: '5.4',
      author: 'labtech1',
      reason: 'Transcription error.',
      created_at: anHourAgo(),
    }
    fetchMock.mockResolvedValue(
      jsonResponse(200, {
        count: 1,
        next: null,
        previous: null,
        results: [correction],
      }),
    )
    const page = await listResultCorrections(
      'ffffffff-ffff-ffff-ffff-ffffffffffff',
    )
    expect(page.results).toHaveLength(1)
    expect(page.results[0].old_value).toBe('5.2')
    expect(String(fetchMock.mock.calls[0][0])).toBe(
      '/api/lab-results/ffffffff-ffff-ffff-ffff-ffffffffffff/corrections/',
    )
  })

  it('only Lab staff may correct results', () => {
    expect(canCorrectLabResults('lab_technician')).toBe(true)
    for (const role of [
      'doctor',
      'admin',
      'receptionist',
      'nurse',
      'pharmacist',
      'billing',
    ]) {
      expect(canCorrectLabResults(role)).toBe(false)
    }
    expect(canCorrectLabResults(null)).toBe(false)
    expect(canCorrectLabResults(undefined)).toBe(false)
  })

  it('lists lab requests filtered by requester and ordering', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(200, { count: 0, next: null, previous: null, results: [] }),
    )
    await listLabRequests({ requester: 2, ordering: '-created_at' })
    const url = String(fetchMock.mock.calls[0][0])
    expect(url).toContain('/api/lab-requests/?')
    expect(url).toContain('requester=2')
    expect(url).toContain('ordering=-created_at')
  })

  it('a refused result entry surfaces the backend field errors', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(400, { unit: ['Unit is required.'] }),
    )
    await expect(
      enterLabResult('eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee', {
        value: '5.2',
        unit: '',
        reference_range: '4.0–11.0',
      }),
    ).rejects.toMatchObject({
      status: 400,
      fieldErrors: { unit: ['Unit is required.'] },
    })
  })

  it('a refused correction surfaces the backend field errors', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(400, { reason: ['A reason is required for a correction.'] }),
    )
    await expect(
      createResultCorrection('ffffffff-ffff-ffff-ffff-ffffffffffff', {
        field: 'value',
        new_value: '5.4',
        reason: '',
      }),
    ).rejects.toMatchObject({
      status: 400,
      fieldErrors: { reason: ['A reason is required for a correction.'] },
    })
  })
})
