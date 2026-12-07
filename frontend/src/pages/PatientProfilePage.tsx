import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { Link, useParams } from 'react-router-dom'
import { ApiError } from '@/lib/api'
import { useAuth } from '@/context/AuthContext'
import { Button } from '@/components/ui/button'
import { BLOOD_GROUPS } from '@/lib/organization'
import {
  canSearchPatients,
  canWritePatients,
  changePatientStatus,
  correctPatient,
  getPatient,
  listCorrections,
  listDuplicates,
  listPatients,
  matchedOnLabel,
  mergePatients,
  type DuplicateCandidateRecord,
  type PatientCorrection,
  type PatientDetail,
  type PatientInput,
} from '@/lib/patients'
import {
  FieldError,
  firstError,
  inputClassName,
  isAdmin,
} from '@/pages/setup/common'
import {
  canViewEncounters,
  formatEncounterDateTime,
  listEncounters,
  type EncounterListItem,
} from '@/lib/encounters'

/** Patient profile (Spec 001, M3): summary, correction and duplicate
 * history, and — for Receptionist/Admin — the edit, status and (Admin
 * only) merge actions. Doctor is read-only; Nurse / Lab / Pharmacist /
 * Billing have no patient access in v1. The backend enforces all of
 * it; the frontend only hides controls. */

const FIELD_LABELS: Record<string, string> = {
  full_name: 'Full name',
  date_of_birth: 'Date of birth',
  sex: 'Gender',
  phone: 'Phone',
  blood_group: 'Blood group',
  address: 'Address',
  emergency_contact_name: 'Emergency contact name',
  emergency_contact_phone: 'Emergency contact phone',
  national_id: 'CNIC / B-Form number',
}

const DECISION_LABELS: Record<string, string> = {
  pending: 'Pending',
  different_person: 'Different person',
  same_person: 'Same person',
}

const PHONE_RE = /^\+?[0-9]{9,15}$/

function stripDigits(value: string): string {
  return value.replace(/\D/g, '')
}

export default function PatientProfilePage() {
  const { id } = useParams()
  const { user } = useAuth()
  const admin = isAdmin(user)
  const canSearch = canSearchPatients(user?.role)
  const canWrite = canWritePatients(user?.role)
  const canViewEncounters_ = canViewEncounters(user?.role)
  const isReceptionist = user?.role?.toLowerCase() === 'receptionist'

  const [patient, setPatient] = useState<PatientDetail | null>(null)
  const [corrections, setCorrections] = useState<PatientCorrection[]>([])
  const [duplicates, setDuplicates] = useState<DuplicateCandidateRecord[]>([])
  const [encounters, setEncounters] = useState<EncounterListItem[]>([])
  const [encountersError, setEncountersError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const [fullName, setFullName] = useState('')
  const [dateOfBirth, setDateOfBirth] = useState('')
  const [sex, setSex] = useState('Male')
  const [phone, setPhone] = useState('')
  const [nationalId, setNationalId] = useState('')
  const [bloodGroup, setBloodGroup] = useState('')
  const [address, setAddress] = useState('')
  const [emergencyContactName, setEmergencyContactName] = useState('')
  const [emergencyContactPhone, setEmergencyContactPhone] = useState('')
  const [fieldErrors, setFieldErrors] = useState<
    Record<string, string[]> | undefined
  >()
  const [saving, setSaving] = useState(false)

  const [newStatus, setNewStatus] = useState<'Inactive' | 'Archived'>(
    'Inactive',
  )
  const [statusReason, setStatusReason] = useState('')
  const [statusError, setStatusError] = useState<string | null>(null)
  const [changingStatus, setChangingStatus] = useState(false)

  const [losingMrn, setLosingMrn] = useState('')
  const [mergeReason, setMergeReason] = useState('')
  const [mergeError, setMergeError] = useState<string | null>(null)
  const [mergeNotice, setMergeNotice] = useState<string | null>(null)
  const [merging, setMerging] = useState(false)

  const loadCorrections = useCallback(async () => {
    if (!id) return
    const page = await listCorrections(id)
    setCorrections(page.results)
  }, [id])

  const loadEncounters = useCallback(async () => {
    if (!id || !canViewEncounters_) return
    try {
      const page = await listEncounters({ patient: id })
      setEncounters(page.results)
    } catch (err) {
      setEncountersError(
        err instanceof ApiError
          ? err.detail
          : 'Could not load encounter history.',
      )
    }
  }, [id, canViewEncounters_])

  const load = useCallback(async () => {
    if (!id || !canSearch) return
    setLoading(true)
    setError(null)
    try {
      const [detail, correctionsPage, duplicatesPage] = await Promise.all([
        getPatient(id),
        listCorrections(id),
        listDuplicates(id),
      ])
      setPatient(detail)
      setCorrections(correctionsPage.results)
      setDuplicates(duplicatesPage.results)
    } catch (err) {
      setError(
        err instanceof ApiError ? err.detail : 'Could not load the patient.',
      )
    } finally {
      setLoading(false)
    }
  }, [id, canSearch])

  useEffect(() => {
    void load()
    void loadEncounters()
  }, [load, loadEncounters])

  // Sync the correction form from the loaded patient — but only
  // when a DIFFERENT patient loads (M5-T06). The patient object
  // changes identity on every reload (e.g. after a status change),
  // and re-syncing then would silently wipe typed-but-unsaved
  // corrections back to the stored values — the same bug fixed on
  // EncounterDetailPage in M5-T05. After a save the response already
  // carries the saved values, so skipping the re-sync loses nothing.
  const syncedPatientId = useRef<string | null>(null)
  useEffect(() => {
    if (!patient) return
    if (syncedPatientId.current === patient.id) return
    syncedPatientId.current = patient.id
    setFullName(patient.full_name)
    setDateOfBirth(patient.date_of_birth)
    setSex(patient.sex)
    setPhone(patient.phone)
    setNationalId(patient.national_id ?? '')
    setBloodGroup(patient.blood_group ?? '')
    setAddress(patient.address)
    setEmergencyContactName(patient.emergency_contact_name)
    setEmergencyContactPhone(patient.emergency_contact_phone)
  }, [patient])

  function buildDiff(): Partial<PatientInput> {
    if (!patient) return {}
    const diff: Partial<PatientInput> = {}
    if (fullName.trim() !== patient.full_name) diff.full_name = fullName.trim()
    if (dateOfBirth !== patient.date_of_birth) {
      diff.date_of_birth = dateOfBirth
    }
    if (sex !== patient.sex) diff.sex = sex as PatientInput['sex']
    if (phone.trim() !== patient.phone) diff.phone = phone.trim()
    if (stripDigits(nationalId) !== stripDigits(patient.national_id ?? '')) {
      diff.national_id = nationalId
    }
    const nextBloodGroup = bloodGroup === '' ? null : bloodGroup
    if (nextBloodGroup !== patient.blood_group) {
      diff.blood_group = nextBloodGroup
    }
    if (address !== patient.address) diff.address = address
    if (emergencyContactName !== patient.emergency_contact_name) {
      diff.emergency_contact_name = emergencyContactName
    }
    if (emergencyContactPhone.trim() !== patient.emergency_contact_phone) {
      diff.emergency_contact_phone = emergencyContactPhone.trim()
    }
    return diff
  }

  async function handleCorrect(event: FormEvent) {
    event.preventDefault()
    if (!id || !patient) return
    setFieldErrors(undefined)
    setError(null)
    const diff = buildDiff()
    if (Object.keys(diff).length === 0) {
      setNotice('No changes to save.')
      return
    }
    if (diff.phone !== undefined && !PHONE_RE.test(diff.phone)) {
      setFieldErrors({
        phone: ['Phone must be 9-15 digits, optional leading +.'],
      })
      return
    }
    if (
      diff.national_id !== undefined &&
      stripDigits(diff.national_id).length !== 13
    ) {
      setFieldErrors({
        national_id: ['CNIC / B-Form number must be exactly 13 digits.'],
      })
      return
    }
    setSaving(true)
    try {
      const updated = await correctPatient(id, diff)
      setPatient(updated)
      await loadCorrections()
      setNotice('Corrections saved.')
    } catch (err) {
      if (err instanceof ApiError && err.fieldErrors) {
        setFieldErrors(err.fieldErrors)
      } else {
        setError(
          err instanceof ApiError
            ? err.detail
            : 'Could not save the corrections.',
        )
      }
    } finally {
      setSaving(false)
    }
  }

  async function handleStatusChange(event: FormEvent) {
    event.preventDefault()
    if (!id) return
    setStatusError(null)
    setError(null)
    if (statusReason.trim() === '') {
      setStatusError('A reason is required to change status.')
      return
    }
    setChangingStatus(true)
    try {
      const updated = await changePatientStatus(id, {
        status: newStatus,
        reason: statusReason.trim(),
      })
      setPatient(updated)
      setStatusReason('')
      setNotice(`Status changed to ${newStatus}.`)
    } catch (err) {
      if (err instanceof ApiError && err.fieldErrors?.reason) {
        setStatusError(err.fieldErrors.reason[0])
      } else {
        setError(
          err instanceof ApiError
            ? err.detail
            : 'Could not change the status.',
        )
      }
    } finally {
      setChangingStatus(false)
    }
  }

  async function handleMerge(event: FormEvent) {
    event.preventDefault()
    if (!id) return
    setMergeError(null)
    setMergeNotice(null)
    if (losingMrn.trim() === '') {
      setMergeError('Enter the MRN of the record to merge into this one.')
      return
    }
    if (mergeReason.trim() === '') {
      setMergeError('A reason is required to merge patient records.')
      return
    }
    setMerging(true)
    try {
      // The merge endpoint takes the losing record's id, not its MRN,
      // so look the record up first (MRN search is exact).
      const found = await listPatients({ search: losingMrn.trim() })
      const losing = found.results.find((p) => p.mrn === losingMrn.trim())
      if (!losing) {
        setMergeError('No patient found with that MRN.')
        return
      }
      const result = await mergePatients(id, {
        losing_patient_id: losing.id,
        reason: mergeReason.trim(),
      })
      setMergeNotice(
        `Merged ${result.archived_mrn} into ${result.kept_mrn}.`,
      )
      setLosingMrn('')
      setMergeReason('')
    } catch (err) {
      if (err instanceof ApiError && err.fieldErrors?.losing_patient_id) {
        setMergeError(err.fieldErrors.losing_patient_id[0])
      } else {
        setMergeError(
          err instanceof ApiError ? err.detail : 'Could not merge the records.',
        )
      }
    } finally {
      setMerging(false)
    }
  }

  if (!canSearch) {
    return (
      <div>
        <h1 className="text-2xl font-semibold">Patient profile</h1>
        <p className="mt-4 text-sm text-muted-foreground">
          Your role has no patient-search access in v1.
        </p>
      </div>
    )
  }

  if (loading) {
    return <p className="text-sm text-muted-foreground">Loading…</p>
  }

  if (error && !patient) {
    return (
      <div>
        <h1 className="text-2xl font-semibold">Patient profile</h1>
        <p role="alert" className="mt-4 text-sm text-destructive">
          {error}
        </p>
      </div>
    )
  }

  if (!patient) return null

  return (
    <div>
      <p className="text-sm text-muted-foreground">
        <Link to="/patients" className="text-primary underline underline-offset-4">
          ← Patients
        </Link>
      </p>
      <h1 className="mt-2 text-2xl font-semibold">{patient.full_name}</h1>
      <p className="mt-1 text-sm text-muted-foreground">
        MRN <span className="font-medium">{patient.mrn}</span> · Status{' '}
        <span>{patient.status}</span>
      </p>

      {notice && (
        <p role="status" className="mt-4 text-sm text-muted-foreground">
          {notice}
        </p>
      )}
      {error && (
        <p role="alert" className="mt-4 text-sm text-destructive">
          {error}
        </p>
      )}

      <section aria-label="Patient details" className="mt-4">
        <dl className="grid max-w-2xl grid-cols-1 gap-x-8 gap-y-2 text-sm sm:grid-cols-2">
          <div>
            <dt className="font-medium">Date of birth</dt>
            <dd>{patient.date_of_birth}</dd>
          </div>
          <div>
            <dt className="font-medium">Gender</dt>
            <dd>{patient.sex}</dd>
          </div>
          <div>
            <dt className="font-medium">Phone</dt>
            <dd>{patient.phone}</dd>
          </div>
          <div>
            <dt className="font-medium">Blood group</dt>
            <dd>{patient.blood_group ?? '—'}</dd>
          </div>
          <div>
            <dt className="font-medium">CNIC / B-Form number</dt>
            <dd>
              {patient.national_id ?? patient.national_id_masked}
              {!patient.national_id && (
                <span className="text-muted-foreground">
                  {' '}
                  (masked — the full number is visible to Receptionist and
                  Admin)
                </span>
              )}
            </dd>
          </div>
          <div>
            <dt className="font-medium">Address</dt>
            <dd>{patient.address || '—'}</dd>
          </div>
          <div>
            <dt className="font-medium">Emergency contact</dt>
            <dd>
              {patient.emergency_contact_name || '—'}
              {patient.emergency_contact_phone
                ? ` (${patient.emergency_contact_phone})`
                : ''}
            </dd>
          </div>
          <div>
            <dt className="font-medium">Registered by</dt>
            <dd>
              {patient.created_by ?? '—'} ·{' '}
              {new Date(patient.created_at).toLocaleString()}
            </dd>
          </div>
        </dl>
      </section>

      <section aria-label="Visit history" className="mt-6">
        <h2 className="text-lg font-semibold">Visit history</h2>
        {patient.visit_history.length === 0 ? (
          <p className="mt-2 text-sm text-muted-foreground">
            No visits recorded yet.
          </p>
        ) : (
          <p className="mt-2 text-sm text-muted-foreground">
            {patient.visit_history.length} visit(s) recorded.
          </p>
        )}
      </section>

      {canViewEncounters_ && (
        <section aria-label="Encounter history" className="mt-6">
          <h2 className="text-lg font-semibold">Encounter history</h2>
          {encountersError ? (
            <p role="alert" className="mt-2 text-sm text-destructive">
              {encountersError}
            </p>
          ) : encounters.length === 0 ? (
            <p className="mt-2 text-sm text-muted-foreground">
              No encounters recorded yet.
            </p>
          ) : (
            <ul className="mt-2 flex flex-col gap-2">
              {encounters.map((encounter) => (
                <li
                  key={encounter.id}
                  className="rounded-md border p-3 text-sm"
                >
                  <Link
                    to={`/encounters/${encounter.id}`}
                    className="font-medium text-primary underline underline-offset-4"
                  >
                    {formatEncounterDateTime(encounter.encounter_datetime)}
                  </Link>
                  {!isReceptionist && encounter.reason_for_visit && (
                    <p className="mt-1">{encounter.reason_for_visit}</p>
                  )}
                  <p className="text-xs text-muted-foreground">
                    {encounter.clinician.full_name} · {encounter.status}
                    {encounter.appointment
                      ? ` · appointment ${encounter.appointment.status}`
                      : ' · walk-in'}
                  </p>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {canWrite && (
        <form
          onSubmit={handleCorrect}
          className="mt-6 flex max-w-md flex-col gap-4 rounded-md border p-4"
        >
          <h2 className="text-lg font-semibold">Correct details</h2>
          <p className="-mt-2 text-sm text-muted-foreground">
            Only changed fields are saved, and each one is recorded in the
            correction history.
          </p>
          <label className="flex flex-col gap-1 text-sm font-medium">
            Full name
            <input
              type="text"
              value={fullName}
              onChange={(event) => setFullName(event.target.value)}
              className={inputClassName}
            />
            <FieldError message={firstError(fieldErrors, 'full_name')} />
          </label>
          <label className="flex flex-col gap-1 text-sm font-medium">
            Date of birth
            <input
              type="date"
              value={dateOfBirth}
              onChange={(event) => setDateOfBirth(event.target.value)}
              className={inputClassName}
            />
            <FieldError message={firstError(fieldErrors, 'date_of_birth')} />
          </label>
          <label className="flex flex-col gap-1 text-sm font-medium">
            Gender
            <select
              value={sex}
              onChange={(event) => setSex(event.target.value)}
              className={inputClassName}
            >
              <option value="Male">Male</option>
              <option value="Female">Female</option>
              <option value="Other">Other</option>
            </select>
            <FieldError message={firstError(fieldErrors, 'sex')} />
          </label>
          <label className="flex flex-col gap-1 text-sm font-medium">
            Phone
            <input
              type="tel"
              value={phone}
              onChange={(event) => setPhone(event.target.value)}
              className={inputClassName}
            />
            <FieldError message={firstError(fieldErrors, 'phone')} />
          </label>
          <label className="flex flex-col gap-1 text-sm font-medium">
            CNIC / B-Form number
            <input
              type="text"
              value={nationalId}
              onChange={(event) => setNationalId(event.target.value)}
              className={inputClassName}
            />
            <FieldError message={firstError(fieldErrors, 'national_id')} />
          </label>
          <label className="flex flex-col gap-1 text-sm font-medium">
            Blood group
            <select
              value={bloodGroup}
              onChange={(event) => setBloodGroup(event.target.value)}
              className={inputClassName}
            >
              <option value="">Not recorded</option>
              {BLOOD_GROUPS.map((g) => (
                <option key={g} value={g}>
                  {g}
                </option>
              ))}
            </select>
            <FieldError message={firstError(fieldErrors, 'blood_group')} />
          </label>
          <label className="flex flex-col gap-1 text-sm font-medium">
            Address
            <input
              type="text"
              value={address}
              onChange={(event) => setAddress(event.target.value)}
              className={inputClassName}
            />
            <FieldError message={firstError(fieldErrors, 'address')} />
          </label>
          <label className="flex flex-col gap-1 text-sm font-medium">
            Emergency contact name
            <input
              type="text"
              value={emergencyContactName}
              onChange={(event) => setEmergencyContactName(event.target.value)}
              className={inputClassName}
            />
            <FieldError
              message={firstError(fieldErrors, 'emergency_contact_name')}
            />
          </label>
          <label className="flex flex-col gap-1 text-sm font-medium">
            Emergency contact phone
            <input
              type="tel"
              value={emergencyContactPhone}
              onChange={(event) =>
                setEmergencyContactPhone(event.target.value)
              }
              className={inputClassName}
            />
            <FieldError
              message={firstError(fieldErrors, 'emergency_contact_phone')}
            />
          </label>
          <div className="flex gap-2">
            <Button type="submit" disabled={saving}>
              Save corrections
            </Button>
          </div>
        </form>
      )}

      {canWrite && (
        <form
          onSubmit={handleStatusChange}
          className="mt-6 flex max-w-md flex-col gap-4 rounded-md border p-4"
        >
          <h2 className="text-lg font-semibold">Change status</h2>
          <p className="-mt-2 text-sm text-muted-foreground">
            Patients are never deleted — use a status change with a reason
            instead.
          </p>
          <label className="flex flex-col gap-1 text-sm font-medium">
            New status
            <select
              value={newStatus}
              onChange={(event) =>
                setNewStatus(event.target.value as 'Inactive' | 'Archived')
              }
              className={inputClassName}
            >
              <option value="Inactive">Inactive</option>
              <option value="Archived">Archived</option>
            </select>
          </label>
          <label className="flex flex-col gap-1 text-sm font-medium">
            Reason for status change
            <textarea
              value={statusReason}
              onChange={(event) => setStatusReason(event.target.value)}
              className="min-h-16 rounded-md border border-input bg-background px-3 py-2 text-sm outline-none focus-visible:ring-1 focus-visible:ring-ring"
            />
          </label>
          <FieldError message={statusError ?? undefined} />
          <div className="flex gap-2">
            <Button type="submit" disabled={changingStatus}>
              Change status
            </Button>
          </div>
        </form>
      )}

      {admin && (
        <form
          onSubmit={handleMerge}
          className="mt-6 flex max-w-md flex-col gap-4 rounded-md border p-4"
        >
          <h2 className="text-lg font-semibold">Merge another record into this one</h2>
          <p className="-mt-2 text-sm text-muted-foreground">
            Admin only. The other record becomes Merged and points at this
            one; it is never deleted.
          </p>
          <label className="flex flex-col gap-1 text-sm font-medium">
            Losing patient MRN
            <input
              type="text"
              value={losingMrn}
              onChange={(event) => setLosingMrn(event.target.value)}
              className={inputClassName}
              placeholder="MC-2026-000002"
            />
          </label>
          <label className="flex flex-col gap-1 text-sm font-medium">
            Reason for merge
            <textarea
              value={mergeReason}
              onChange={(event) => setMergeReason(event.target.value)}
              className="min-h-16 rounded-md border border-input bg-background px-3 py-2 text-sm outline-none focus-visible:ring-1 focus-visible:ring-ring"
            />
          </label>
          {mergeError && (
            <p role="alert" className="text-sm text-destructive">
              {mergeError}
            </p>
          )}
          {mergeNotice && (
            <p role="status" className="text-sm text-muted-foreground">
              {mergeNotice}
            </p>
          )}
          <div className="flex gap-2">
            <Button type="submit" disabled={merging}>
              Merge records
            </Button>
          </div>
        </form>
      )}

      <section aria-label="Correction history" className="mt-6">
        <h2 className="text-lg font-semibold">Correction history</h2>
        {corrections.length === 0 ? (
          <p className="mt-2 text-sm text-muted-foreground">
            No corrections recorded.
          </p>
        ) : (
          <ul className="mt-2 flex flex-col gap-2 text-sm">
            {corrections.map((correction) => (
              <li
                key={correction.id}
                className="border-b pb-2 last:border-0"
              >
                <span className="font-medium">
                  {FIELD_LABELS[correction.field] ?? correction.field}
                </span>
                {': '}
                <span>{correction.old_value ?? '—'}</span>
                {' → '}
                <span>{correction.new_value ?? '—'}</span>
                <span className="text-muted-foreground">
                  {' '}
                  (<span>{correction.author ?? '—'}</span>,{' '}
                  {new Date(correction.created_at).toLocaleString()})
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-label="Duplicate history" className="mt-6">
        <h2 className="text-lg font-semibold">Duplicate history</h2>
        {duplicates.length === 0 ? (
          <p className="mt-2 text-sm text-muted-foreground">
            No duplicate reviews recorded.
          </p>
        ) : (
          <ul className="mt-2 flex flex-col gap-2 text-sm">
            {duplicates.map((row) => (
              <li key={row.id} className="border-b pb-2 last:border-0">
                <span className="font-medium">
                  {row.full_name} ({row.mrn})
                </span>
                {' — '}
                matched on <span>{matchedOnLabel(row.matched_on)}</span>;
                decision <span>{DECISION_LABELS[row.decision] ?? row.decision}</span>
                {row.reason ? (
                  <>
                    {' — '}
                    <span>{row.reason}</span>
                  </>
                ) : (
                  ''
                )}
                <span className="text-muted-foreground">
                  {' '}
                  ({row.decided_by ?? '—'},{' '}
                  {row.decided_at
                    ? new Date(row.decided_at).toLocaleString()
                    : 'undecided'}
                  )
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  )
}
