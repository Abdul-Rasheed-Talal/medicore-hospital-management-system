import { describe, expect, it, vi, beforeEach } from 'vitest'
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import EncounterDetailPage from '@/pages/EncounterDetailPage'
import { ApiError } from '@/lib/api'
import {
  createCorrection,
  deleteDiagnosis,
  finalizeEncounter,
  getEncounter,
  updateEncounter,
  type Encounter,
} from '@/lib/encounters'
import {
  listPrescriptions,
  type Prescription,
} from '@/lib/prescriptions'
import type { SessionUser } from '@/context/AuthContext'

vi.mock('@/lib/encounters', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/encounters')>()
  return {
    ...original,
    getEncounter: vi.fn(),
    updateEncounter: vi.fn(),
    finalizeEncounter: vi.fn(),
    createCorrection: vi.fn(),
    deleteDiagnosis: vi.fn(),
  }
})

vi.mock('@/lib/prescriptions', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/prescriptions')>()
  return { ...original, listPrescriptions: vi.fn() }
})

const doctorUser: SessionUser = {
  id: 2,
  username: 'doctor1',
  first_name: 'Sara',
  last_name: 'Khan',
  role: 'doctor',
  must_change_password: false,
}

const receptionistUser: SessionUser = {
  ...doctorUser,
  id: 1,
  username: 'receptionist1',
  role: 'receptionist',
}

const adminUser: SessionUser = {
  ...doctorUser,
  id: 4,
  username: 'admin',
  role: 'admin',
}

let currentUser: SessionUser | null = doctorUser

vi.mock('@/context/AuthContext', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('@/context/AuthContext')>()
  return {
    ...original,
    useAuth: () => ({
      user: currentUser,
      loading: false,
      login: vi.fn(),
      logout: vi.fn(),
      changePassword: vi.fn(),
    }),
  }
})

const ENCOUNTER_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc'

/** Datetimes derived from the clock at run time — never a hard-coded
 * calendar date (M4-T06 lesson). */
function anHourAgo(): string {
  return new Date(Date.now() - 3600_000).toISOString()
}

function twoHoursAgo(): string {
  return new Date(Date.now() - 2 * 3600_000).toISOString()
}

function draftEncounter(overrides: Partial<Encounter> = {}): Encounter {
  return {
    id: ENCOUNTER_ID,
    patient: {
      id: '11111111-1111-1111-1111-111111111111',
      mrn: 'MC-2026-000001',
      full_name: 'Ahmed Raza',
    },
    appointment: {
      id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      scheduled_start: twoHoursAgo(),
      status: 'Arrived',
    },
    clinician: { id: 2, username: 'doctor1', full_name: 'Dr Sara Khan' },
    encounter_datetime: anHourAgo(),
    reason_for_visit: 'Fever for three days',
    status: 'Draft',
    notes: 'Temperature 101F, throat clear.',
    diagnoses: [
      {
        id: 'dddddddd-dddd-dddd-dddd-dddddddddddd',
        diagnosis_text: 'Viral fever',
        author: 'doctor1',
        created_at: anHourAgo(),
      },
    ],
    corrections: [],
    finalised_by: null,
    finalised_at: null,
    created_by: 'doctor1',
    created_at: anHourAgo(),
    updated_at: anHourAgo(),
    ...overrides,
  }
}

function renderDetail() {
  return render(
    <MemoryRouter initialEntries={[`/encounters/${ENCOUNTER_ID}`]}>
      <Routes>
        <Route path="/encounters/:id" element={<EncounterDetailPage />} />
      </Routes>
    </MemoryRouter>,
  )
}

describe('EncounterDetailPage', () => {
  beforeEach(() => {
    vi.mocked(getEncounter).mockReset()
    vi.mocked(updateEncounter).mockReset()
    vi.mocked(finalizeEncounter).mockReset()
    vi.mocked(createCorrection).mockReset()
    vi.mocked(deleteDiagnosis).mockReset()
    vi.mocked(listPrescriptions).mockReset()
    vi.mocked(listPrescriptions).mockResolvedValue({
      count: 0,
      next: null,
      previous: null,
      results: [],
    })
    currentUser = doctorUser
  })

  it('shows a draft with reason, notes, diagnoses and the Finalize button (US2)', async () => {
    vi.mocked(getEncounter).mockResolvedValue(draftEncounter())
    renderDetail()
    await waitFor(() => {
      expect(screen.getByDisplayValue('Fever for three days')).toBeInTheDocument()
    })
    expect(
      screen.getByDisplayValue('Temperature 101F, throat clear.'),
    ).toBeInTheDocument()
    expect(screen.getByText('Viral fever')).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: 'Finalize encounter' }),
    ).toBeInTheDocument()
    expect(screen.getByText('Draft')).toBeInTheDocument()
  })

  it('saves only the changed fields on a draft (diff pattern, US3-4)', async () => {
    const encounter = draftEncounter()
    vi.mocked(getEncounter).mockResolvedValue(encounter)
    vi.mocked(updateEncounter).mockImplementation(async (_id, data) => ({
      ...encounter,
      notes: data.notes ?? encounter.notes,
    }))
    renderDetail()
    await waitFor(() => {
      expect(screen.getByDisplayValue('Fever for three days')).toBeInTheDocument()
    })
    const user = userEvent.setup()
    const notes = screen.getByLabelText('Clinical notes')
    fireEvent.change(notes, { target: { value: 'Temperature 100F now.' } })
    await user.click(screen.getByRole('button', { name: 'Save changes' }))
    await waitFor(() => {
      expect(vi.mocked(updateEncounter)).toHaveBeenCalledWith(ENCOUNTER_ID, {
        notes: 'Temperature 100F now.',
      })
    })
    expect(screen.getByText('Changes saved.')).toBeInTheDocument()
  })

  it('appends a diagnosis via PATCH (US2-1)', async () => {
    const encounter = draftEncounter()
    vi.mocked(getEncounter).mockResolvedValue(encounter)
    vi.mocked(updateEncounter).mockImplementation(async (_id, data) => ({
      ...encounter,
      diagnoses: [
        ...encounter.diagnoses,
        {
          id: 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee',
          diagnosis_text: (data.diagnoses ?? [])[0] ?? '',
          author: 'doctor1',
          created_at: anHourAgo(),
        },
      ],
    }))
    renderDetail()
    await waitFor(() => {
      expect(screen.getByText('Viral fever')).toBeInTheDocument()
    })
    const user = userEvent.setup()
    await user.type(screen.getByLabelText('Add a diagnosis'), 'Sore throat')
    await user.click(screen.getByRole('button', { name: 'Add diagnosis' }))
    await waitFor(() => {
      expect(vi.mocked(updateEncounter)).toHaveBeenCalledWith(ENCOUNTER_ID, {
        diagnoses: ['Sore throat'],
      })
    })
    expect(screen.getByText('Sore throat')).toBeInTheDocument()
  })

  it('removes a diagnosis from a draft (T03 judgement #4)', async () => {
    const encounter = draftEncounter()
    vi.mocked(getEncounter)
      .mockResolvedValueOnce(encounter)
      .mockResolvedValueOnce({ ...encounter, diagnoses: [] })
    vi.mocked(deleteDiagnosis).mockResolvedValue(undefined)
    renderDetail()
    await waitFor(() => {
      expect(screen.getByText('Viral fever')).toBeInTheDocument()
    })
    const user = userEvent.setup()
    await user.click(
      screen.getByRole('button', { name: 'Remove diagnosis Viral fever' }),
    )
    await waitFor(() => {
      expect(vi.mocked(deleteDiagnosis)).toHaveBeenCalledWith(
        ENCOUNTER_ID,
        'dddddddd-dddd-dddd-dddd-dddddddddddd',
      )
    })
    await waitFor(() => {
      expect(screen.queryByText('Viral fever')).not.toBeInTheDocument()
    })
  })

  it('finalises a complete draft and shows finalised-by/at; the linked appointment stays Arrived (US2-1, E-15)', async () => {
    const encounter = draftEncounter()
    vi.mocked(getEncounter).mockResolvedValue(encounter)
    vi.mocked(finalizeEncounter).mockResolvedValue({
      ...encounter,
      status: 'Finalized',
      finalised_by: 'doctor1',
      finalised_at: anHourAgo(),
    })
    renderDetail()
    await waitFor(() => {
      expect(screen.getByDisplayValue('Fever for three days')).toBeInTheDocument()
    })
    const user = userEvent.setup()
    await user.click(
      screen.getByRole('button', { name: 'Finalize encounter' }),
    )
    await waitFor(() => {
      expect(screen.getByText('Encounter finalised.')).toBeInTheDocument()
    })
    expect(screen.getByText('Finalized')).toBeInTheDocument()
    expect(screen.getByText(/Finalised by doctor1/)).toBeInTheDocument()
    // The appointment is NOT completed by finalisation (E-15).
    expect(screen.getByText('Arrived')).toBeInTheDocument()
    // A finalised encounter is edited only through a correction.
    expect(
      screen.queryByRole('button', { name: 'Finalize encounter' }),
    ).not.toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: 'Record correction' }),
    ).toBeInTheDocument()
  })

  it('shows the finalise refusal inline when a diagnosis is missing (US2-2, E-04)', async () => {
    const encounter = draftEncounter({ diagnoses: [] })
    vi.mocked(getEncounter).mockResolvedValue(encounter)
    vi.mocked(finalizeEncounter).mockRejectedValue(
      new ApiError(
        400,
        'diagnoses: A finalised encounter must carry at least one diagnosis entry.',
        {
          diagnoses: [
            'A finalised encounter must carry at least one diagnosis entry.',
          ],
        },
      ),
    )
    renderDetail()
    await waitFor(() => {
      expect(screen.getByDisplayValue('Fever for three days')).toBeInTheDocument()
    })
    const user = userEvent.setup()
    await user.click(
      screen.getByRole('button', { name: 'Finalize encounter' }),
    )
    await waitFor(() => {
      expect(
        screen.getByText(
          /A finalised encounter must carry at least one diagnosis entry/,
        ),
      ).toBeInTheDocument()
    })
    expect(screen.getByText('Draft')).toBeInTheDocument()
  })

  it('records a notes correction on a finalised encounter and shows the history (US3-1, US3-2)', async () => {
    const encounter = draftEncounter({
      status: 'Finalized',
      finalised_by: 'doctor1',
      finalised_at: anHourAgo(),
    })
    vi.mocked(getEncounter)
      .mockResolvedValueOnce(encounter)
      .mockResolvedValueOnce({
        ...encounter,
        notes: 'Temperature 100F now.',
        corrections: [
          {
            id: 'ffffffff-ffff-ffff-ffff-ffffffffffff',
            field: 'notes',
            diagnosis_entry: null,
            old_value: 'Temperature 101F, throat clear.',
            new_value: 'Temperature 100F now.',
            author: 'doctor1',
            reason: 'Re-checked after an hour.',
            created_at: anHourAgo(),
          },
        ],
      })
    vi.mocked(createCorrection).mockResolvedValue({
      id: 'ffffffff-ffff-ffff-ffff-ffffffffffff',
      field: 'notes',
      diagnosis_entry: null,
      old_value: 'Temperature 101F, throat clear.',
      new_value: 'Temperature 100F now.',
      author: 'doctor1',
      reason: 'Re-checked after an hour.',
      created_at: anHourAgo(),
    })
    renderDetail()
    await waitFor(() => {
      expect(screen.getByText('Finalized')).toBeInTheDocument()
    })
    // Finalised content is read-only — no draft edit form.
    expect(
      screen.queryByRole('button', { name: 'Save changes' }),
    ).not.toBeInTheDocument()
    const user = userEvent.setup()
    await user.selectOptions(
      screen.getByLabelText('What to correct'),
      'notes',
    )
    await user.type(
      screen.getByLabelText('Corrected value'),
      'Temperature 100F now.',
    )
    await user.type(
      screen.getByLabelText('Reason for the correction'),
      'Re-checked after an hour.',
    )
    await user.click(
      screen.getByRole('button', { name: 'Record correction' }),
    )
    await waitFor(() => {
      expect(vi.mocked(createCorrection)).toHaveBeenCalledWith(ENCOUNTER_ID, {
        target: 'notes',
        new_value: 'Temperature 100F now.',
        reason: 'Re-checked after an hour.',
      })
    })
    await waitFor(() => {
      expect(screen.getByText('Correction recorded.')).toBeInTheDocument()
    })
    // The old value stays visible in the history; the new value is
    // both the current notes and the history's "Now" — scope the
    // history assertions to the history section.
    const history = within(
      screen.getByRole('region', { name: 'Correction history' }),
    )
    expect(
      history.getByText('Temperature 101F, throat clear.'),
    ).toBeInTheDocument()
    expect(history.getByText('Temperature 100F now.')).toBeInTheDocument()
    // The reason shares its line with author and timestamp, so match
    // it as a substring of that line.
    expect(
      history.getByText(/Re-checked after an hour\./),
    ).toBeInTheDocument()
  })

  it('records a diagnosis correction with the entry id (US3-1)', async () => {
    const encounter = draftEncounter({
      status: 'Finalized',
      finalised_by: 'doctor1',
      finalised_at: anHourAgo(),
    })
    vi.mocked(getEncounter).mockResolvedValue(encounter)
    vi.mocked(createCorrection).mockResolvedValue({
      id: 'ffffffff-ffff-ffff-ffff-ffffffffffff',
      field: 'diagnosis',
      diagnosis_entry: 'dddddddd-dddd-dddd-dddd-dddddddddddd',
      old_value: 'Viral fever',
      new_value: 'Bacterial fever',
      author: 'doctor1',
      reason: 'Lab result came back.',
      created_at: anHourAgo(),
    })
    renderDetail()
    await waitFor(() => {
      expect(screen.getByText('Finalized')).toBeInTheDocument()
    })
    const user = userEvent.setup()
    await user.selectOptions(
      screen.getByLabelText('What to correct'),
      'diagnosis',
    )
    await user.selectOptions(
      screen.getByLabelText('Diagnosis entry'),
      'dddddddd-dddd-dddd-dddd-dddddddddddd',
    )
    await user.type(screen.getByLabelText('Corrected value'), 'Bacterial fever')
    await user.type(
      screen.getByLabelText('Reason for the correction'),
      'Lab result came back.',
    )
    await user.click(
      screen.getByRole('button', { name: 'Record correction' }),
    )
    await waitFor(() => {
      expect(vi.mocked(createCorrection)).toHaveBeenCalledWith(ENCOUNTER_ID, {
        target: 'diagnosis',
        diagnosis_id: 'dddddddd-dddd-dddd-dddd-dddddddddddd',
        new_value: 'Bacterial fever',
        reason: 'Lab result came back.',
      })
    })
  })

  it('requires a reason for a correction (FR-012d)', async () => {
    const encounter = draftEncounter({
      status: 'Finalized',
      finalised_by: 'doctor1',
      finalised_at: anHourAgo(),
    })
    vi.mocked(getEncounter).mockResolvedValue(encounter)
    renderDetail()
    await waitFor(() => {
      expect(screen.getByText('Finalized')).toBeInTheDocument()
    })
    const user = userEvent.setup()
    await user.type(screen.getByLabelText('Corrected value'), 'New notes.')
    await user.click(
      screen.getByRole('button', { name: 'Record correction' }),
    )
    expect(
      screen.getByText('A reason is required for a correction.'),
    ).toBeInTheDocument()
    expect(vi.mocked(createCorrection)).not.toHaveBeenCalled()
  })

  it('denies another Doctor’s encounter (403) with no edit controls (US2-3, E-12)', async () => {
    vi.mocked(getEncounter).mockRejectedValue(
      new ApiError(403, 'You do not have permission to perform this action.'),
    )
    renderDetail()
    await waitFor(() => {
      expect(
        screen.getByText('You do not have permission to perform this action.'),
      ).toBeInTheDocument()
    })
    expect(
      screen.queryByRole('button', { name: 'Finalize encounter' }),
    ).not.toBeInTheDocument()
  })

  it('shows a Receptionist the schedule context only — no clinical content, no forms (permissions table)', async () => {
    currentUser = receptionistUser
    // A Receptionist sees the schedule representation: no notes,
    // diagnoses, or corrections in the payload.
    const scheduleEncounter = draftEncounter()
    delete (scheduleEncounter as Partial<Encounter>).notes
    delete (scheduleEncounter as Partial<Encounter>).diagnoses
    delete (scheduleEncounter as Partial<Encounter>).corrections
    delete (scheduleEncounter as Partial<Encounter>).reason_for_visit
    vi.mocked(getEncounter).mockResolvedValue(scheduleEncounter)
    renderDetail()
    await waitFor(() => {
      expect(screen.getByText('Ahmed Raza')).toBeInTheDocument()
    })
    expect(screen.queryByText('Fever for three days')).not.toBeInTheDocument()
    expect(
      screen.queryByText('Temperature 101F, throat clear.'),
    ).not.toBeInTheDocument()
    expect(screen.queryByText('Viral fever')).not.toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'Finalize encounter' }),
    ).not.toBeInTheDocument()
    expect(screen.getByText('Dr Sara Khan')).toBeInTheDocument()
  })

  it('shows Admin no encounter UI at all (E-12)', async () => {
    currentUser = adminUser
    renderDetail()
    await waitFor(() => {
      expect(
        screen.getByText('Your role has no encounter access in v1.'),
      ).toBeInTheDocument()
    })
    expect(vi.mocked(getEncounter)).not.toHaveBeenCalled()
  })

  // --- M5-T05 gap tests -------------------------------------------------

  it('correction form defaults to notes and hides the diagnosis picker until diagnosis is chosen (T04 judgement #2)', async () => {
    const encounter = draftEncounter({
      status: 'Finalized',
      finalised_by: 'doctor1',
      finalised_at: anHourAgo(),
    })
    vi.mocked(getEncounter).mockResolvedValue(encounter)
    renderDetail()
    await waitFor(() => {
      expect(screen.getByText('Finalized')).toBeInTheDocument()
    })
    // Notes is the default target — the most common correction.
    expect(screen.getByLabelText('What to correct')).toHaveValue('notes')
    expect(
      screen.queryByLabelText('Diagnosis entry'),
    ).not.toBeInTheDocument()
    const user = userEvent.setup()
    await user.selectOptions(
      screen.getByLabelText('What to correct'),
      'diagnosis',
    )
    expect(screen.getByLabelText('Diagnosis entry')).toBeInTheDocument()
    expect(screen.getByLabelText('Diagnosis entry')).toHaveValue(
      'dddddddd-dddd-dddd-dddd-dddddddddddd',
    )
  })

  it('records a reason-for-visit correction (US3-1, all three targets)', async () => {
    const encounter = draftEncounter({
      status: 'Finalized',
      finalised_by: 'doctor1',
      finalised_at: anHourAgo(),
    })
    vi.mocked(getEncounter).mockResolvedValue(encounter)
    vi.mocked(createCorrection).mockResolvedValue({
      id: 'ffffffff-ffff-ffff-ffff-ffffffffffff',
      field: 'reason_for_visit',
      diagnosis_entry: null,
      old_value: 'Fever for three days',
      new_value: 'Fever and sore throat',
      author: 'doctor1',
      reason: 'The throat complaint was missed at first.',
      created_at: anHourAgo(),
    })
    renderDetail()
    await waitFor(() => {
      expect(screen.getByText('Finalized')).toBeInTheDocument()
    })
    const user = userEvent.setup()
    await user.selectOptions(
      screen.getByLabelText('What to correct'),
      'reason_for_visit',
    )
    await user.type(
      screen.getByLabelText('Corrected value'),
      'Fever and sore throat',
    )
    await user.type(
      screen.getByLabelText('Reason for the correction'),
      'The throat complaint was missed at first.',
    )
    await user.click(
      screen.getByRole('button', { name: 'Record correction' }),
    )
    await waitFor(() => {
      expect(vi.mocked(createCorrection)).toHaveBeenCalledWith(ENCOUNTER_ID, {
        target: 'reason_for_visit',
        new_value: 'Fever and sore throat',
        reason: 'The throat complaint was missed at first.',
      })
    })
    // No diagnosis_id travels on a reason-for-visit correction.
    expect(
      (
        vi.mocked(createCorrection).mock.calls[0][1] as unknown as Record<
          string,
          unknown
        >
      ).diagnosis_id,
    ).toBeUndefined()
  })

  it('shows a load failure instead of the encounter', async () => {
    vi.mocked(getEncounter).mockRejectedValue(
      new ApiError(404, 'No encounter matches the given query.'),
    )
    renderDetail()
    await waitFor(() => {
      expect(
        screen.getByRole('alert'),
      ).toHaveTextContent('No encounter matches the given query.')
    })
    expect(
      screen.queryByRole('button', { name: 'Finalize encounter' }),
    ).not.toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'Save changes' }),
    ).not.toBeInTheDocument()
  })

  it('says so and calls no API when saving with nothing changed (diff pattern)', async () => {
    const encounter = draftEncounter()
    vi.mocked(getEncounter).mockResolvedValue(encounter)
    renderDetail()
    await waitFor(() => {
      expect(screen.getByDisplayValue('Fever for three days')).toBeInTheDocument()
    })
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'Save changes' }))
    await waitFor(() => {
      expect(screen.getByText('No changes to save.')).toBeInTheDocument()
    })
    expect(vi.mocked(updateEncounter)).not.toHaveBeenCalled()
  })

  it('requires a diagnosis before adding one', async () => {
    const encounter = draftEncounter()
    vi.mocked(getEncounter).mockResolvedValue(encounter)
    renderDetail()
    await waitFor(() => {
      expect(screen.getByText('Viral fever')).toBeInTheDocument()
    })
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'Add diagnosis' }))
    expect(screen.getByText('Enter a diagnosis first.')).toBeInTheDocument()
    expect(vi.mocked(updateEncounter)).not.toHaveBeenCalled()
  })

  it('requires a corrected value for a correction', async () => {
    const encounter = draftEncounter({
      status: 'Finalized',
      finalised_by: 'doctor1',
      finalised_at: anHourAgo(),
    })
    vi.mocked(getEncounter).mockResolvedValue(encounter)
    renderDetail()
    await waitFor(() => {
      expect(screen.getByText('Finalized')).toBeInTheDocument()
    })
    const user = userEvent.setup()
    await user.type(
      screen.getByLabelText('Reason for the correction'),
      'A reason but no value.',
    )
    await user.click(
      screen.getByRole('button', { name: 'Record correction' }),
    )
    expect(
      screen.getByText('Enter the corrected value.'),
    ).toBeInTheDocument()
    expect(vi.mocked(createCorrection)).not.toHaveBeenCalled()
  })

  it('keeps unsaved draft edits when the encounter reloads (M5-T05)', async () => {
    // PROBE: the form-sync effect re-ran on every encounter object
    // change, so any reload (StrictMode double-mount in dev, or the
    // refetch after removing a diagnosis) wiped typed-but-unsaved
    // edits back to the stored values. The sync must run only when a
    // different encounter loads.
    const encounter = draftEncounter()
    vi.mocked(getEncounter)
      .mockResolvedValueOnce(encounter)
      .mockResolvedValueOnce({ ...encounter, diagnoses: [] })
    vi.mocked(deleteDiagnosis).mockResolvedValue(undefined)
    renderDetail()
    await waitFor(() => {
      expect(screen.getByDisplayValue('Fever for three days')).toBeInTheDocument()
    })
    const user = userEvent.setup()
    fireEvent.change(screen.getByLabelText('Clinical notes'), {
      target: { value: 'Temperature 100F now.' },
    })
    await user.click(
      screen.getByRole('button', { name: 'Remove diagnosis Viral fever' }),
    )
    await waitFor(() => {
      expect(screen.queryByText('Viral fever')).not.toBeInTheDocument()
    })
    expect(screen.getByLabelText('Clinical notes')).toHaveValue(
      'Temperature 100F now.',
    )
  })
})

describe('EncounterDetailPage — prescription history (M7-T04, P-12, P-13)', () => {
  function historyPrescription(
    overrides: Partial<Prescription> = {},
  ): Prescription {
    return {
      id: '99999999-9999-9999-9999-999999999999',
      patient: {
        id: '11111111-1111-1111-1111-111111111111',
        mrn: 'MC-2026-000001',
        full_name: 'Ahmed Raza',
      },
      encounter: {
        id: ENCOUNTER_ID,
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
      status: 'Finalized',
      created_by: 'doctor1',
      created_at: anHourAgo(),
      updated_at: anHourAgo(),
      finalised_by: 'doctor1',
      finalised_at: anHourAgo(),
      cancelled_by: null,
      cancelled_at: null,
      cancellation_reason: null,
      ...overrides,
    }
  }

  function finalisedEncounter() {
    return draftEncounter({
      status: 'Finalized',
      finalised_by: 'doctor1',
      finalised_at: anHourAgo(),
    })
  }

  beforeEach(() => {
    vi.mocked(getEncounter).mockReset()
    vi.mocked(listPrescriptions).mockReset()
    currentUser = doctorUser
  })

  it('shows own prescriptions for a finalised encounter with detail links', async () => {
    vi.mocked(getEncounter).mockResolvedValue(finalisedEncounter())
    vi.mocked(listPrescriptions).mockResolvedValue({
      count: 2,
      next: null,
      previous: null,
      results: [
        historyPrescription(),
        historyPrescription({
          id: '88888888-8888-8888-8888-888888888888',
          medication_name: 'Ibuprofen',
          status: 'Cancelled',
          cancelled_by: 'doctor1',
          cancelled_at: anHourAgo(),
          cancellation_reason: 'Wrong medication',
        }),
      ],
    })
    renderDetail()
    await waitFor(() => {
      expect(screen.getByText('Paracetamol')).toBeInTheDocument()
    })
    expect(vi.mocked(listPrescriptions)).toHaveBeenCalledWith(
      expect.objectContaining({ encounter: ENCOUNTER_ID }),
    )
    expect(screen.getByText('Ibuprofen')).toBeInTheDocument()
    expect(
      screen.getByRole('link', { name: /Paracetamol/ }),
    ).toHaveAttribute(
      'href',
      '/prescriptions/99999999-9999-9999-9999-999999999999',
    )
    // Create entry point preselects this encounter (tasks.md M7-T04).
    expect(
      screen.getByRole('link', { name: /New prescription/ }),
    ).toHaveAttribute('href', `/prescriptions?encounter=${ENCOUNTER_ID}`)
  })

  it('shows an empty history state with the create entry point', async () => {
    vi.mocked(getEncounter).mockResolvedValue(finalisedEncounter())
    vi.mocked(listPrescriptions).mockResolvedValue({
      count: 0,
      next: null,
      previous: null,
      results: [],
    })
    renderDetail()
    await waitFor(() => {
      expect(
        screen.getByText('No prescriptions for this encounter yet.'),
      ).toBeInTheDocument()
    })
    expect(
      screen.getByRole('link', { name: /New prescription/ }),
    ).toBeInTheDocument()
  })

  it('shows no prescription section on a draft encounter and makes no call', async () => {
    vi.mocked(getEncounter).mockResolvedValue(draftEncounter())
    renderDetail()
    await waitFor(() => {
      expect(screen.getByDisplayValue('Fever for three days')).toBeInTheDocument()
    })
    expect(
      screen.queryByRole('heading', { name: 'Prescriptions' }),
    ).not.toBeInTheDocument()
    expect(vi.mocked(listPrescriptions)).not.toHaveBeenCalled()
  })

  it('shows no prescription content to a Receptionist and makes no call', async () => {
    currentUser = receptionistUser
    vi.mocked(getEncounter).mockResolvedValue(finalisedEncounter())
    renderDetail()
    await waitFor(() => {
      expect(screen.getByText(/Schedule context only/)).toBeInTheDocument()
    })
    expect(
      screen.queryByRole('heading', { name: 'Prescriptions' }),
    ).not.toBeInTheDocument()
    expect(vi.mocked(listPrescriptions)).not.toHaveBeenCalled()
  })
})
