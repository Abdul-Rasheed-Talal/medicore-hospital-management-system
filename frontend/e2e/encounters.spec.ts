/**
 * Encounter end-to-end journeys (M5-T05, Spec 005 SC-001–SC-006): a
 * Doctor starts an encounter from an arrived appointment, records
 * notes and a diagnosis, finalises it, and corrects it traceably —
 * and the same flow from an approved walk-in. Runs in a real browser
 * against the real backend, the same setup as the organization,
 * patient and appointment journeys.
 *
 * Run it with one command from frontend/:
 *
 *   npm run test:e2e
 *
 * Records are named with a per-run suffix so the journey can run
 * twice against the same dev database without hitting duplicate-code
 * errors. The appointment is booked for the next :00/:30 slot (derived
 * from the clock at run time, never a hard-coded time), so check-in
 * is inside the ±30 minute window (D-11) and the Doctor can start
 * the encounter from it.
 *
 * The Doctor sign-in user (e2e-doctor, seeded in seed-admin.py) is
 * linked to the appointment's provider staff profile through the API
 * as the Admin: the appointment detail's "own appointment" rule only
 * lets a Doctor open appointments whose provider is their linked
 * profile, and there is no user-admin page in the UI (M1-T04 is
 * API-only). The link itself is part of the journey's setup, not of
 * the encounter flow under test.
 */

import { expect, test, type Page } from '@playwright/test'

const ADMIN_USERNAME = process.env.E2E_ADMIN_USERNAME ?? 'e2e-admin'
const ADMIN_PASSWORD = process.env.E2E_ADMIN_PASSWORD ?? 'E2EAdminPass123'
const DOCTOR_USERNAME = process.env.E2E_DOCTOR_USERNAME ?? 'e2e-doctor'
const DOCTOR_PASSWORD = process.env.E2E_DOCTOR_PASSWORD ?? 'E2EDoctorPass123'

async function signIn(page: Page, username: string, password: string) {
  await page.goto('/login')
  await page.getByLabel('Username or email').fill(username)
  await page.getByLabel('Password').fill(password)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(
    page.getByRole('heading', { name: `Welcome, ${username}` }),
  ).toBeVisible()
}

async function signOut(page: Page) {
  await page.getByRole('button', { name: 'Sign out' }).click()
  await expect(
    page.getByRole('heading', { name: 'Sign in to MediCore' }),
  ).toBeVisible()
}

/** The next :00/:30 slot after now, as a local date + time pair —
 * derived from the clock at run time (M4-T06 lesson).
 *
 * The booking form treats date+time as Asia/Karachi, but this
 * browser runs in UTC — shift the clock +05:00 first and read the
 * slot off the shifted (Karachi) clock, or a "next slot" computed
 * in UTC lands in the past in Karachi time and the booking is
 * refused ("Appointments cannot be booked in the past"). */
function nextSlot(): { date: string; time: string } {
  const karachi = new Date(Date.now() + 5 * 60 * 60 * 1000)
  karachi.setUTCSeconds(0, 0)
  if (karachi.getUTCMinutes() < 30) {
    karachi.setUTCMinutes(30)
  } else {
    karachi.setUTCMinutes(0)
    karachi.setUTCHours(karachi.getUTCHours() + 1)
  }
  const date = [
    karachi.getUTCFullYear(),
    String(karachi.getUTCMonth() + 1).padStart(2, '0'),
    String(karachi.getUTCDate()).padStart(2, '0'),
  ].join('-')
  const time = [
    String(karachi.getUTCHours()).padStart(2, '0'),
    String(karachi.getUTCMinutes()).padStart(2, '0'),
  ].join(':')
  return { date, time }
}

/** Department + Doctor staff + visit type, as the Admin in the UI.
 * Returns the staff member's name (the provider picker key). */
async function setupDepartmentStaffVisitType(
  page: Page,
  suffix: string,
): Promise<{ staffName: string }> {
  const deptName = `A E2E Outpatient ${suffix}`
  const deptCode = `E2E${suffix}`
  const staffName = `A E2E Dr ${suffix}`
  const visitTypeName = `A E2E First Visit ${suffix}`

  await page.goto('/setup/departments')
  await page.getByRole('button', { name: 'New department' }).click()
  await page.getByLabel('Name').fill(deptName)
  await page.getByLabel('Code').fill(deptCode)
  await page.getByLabel('Description').fill('E2E test department')
  await page.getByRole('button', { name: 'Create department' }).click()
  await expect(page.getByRole('status')).toHaveText('Department created.')

  await page.goto('/setup/staff')
  await page.getByRole('button', { name: 'New staff member' }).click()
  await page.getByLabel('Full name').fill(staffName)
  await page.getByLabel('Job title').fill('Consultant Physician')
  await page
    .getByLabel('Department')
    .selectOption({ label: `${deptName} (${deptCode})` })
  await page.getByLabel('System role').selectOption('doctor')
  await page.getByRole('button', { name: 'Create staff member' }).click()
  await expect(page.getByRole('status')).toHaveText('Staff profile created.')

  await page.goto('/setup/services')
  await page.getByRole('button', { name: 'Visit types' }).click()
  await page.getByRole('button', { name: 'New visit type' }).click()
  await page.getByLabel('Name').fill(visitTypeName)
  await page.getByRole('button', { name: 'Create visit type' }).click()
  await expect(page.getByRole('status')).toHaveText('Visit type created.')

  return { staffName }
}

/** Link the seeded Doctor user to the staff profile just created, so
 * the Doctor can open the appointment as their own. Done through the
 * API (no user-admin page exists in the UI); the CSRF token comes
 * from the browser context's cookies.
 *
 * The link is a OneToOne: on a re-run against the shared dev DB the
 * Doctor is still linked to the previous run's profile, so unlink
 * that one first (PATCH user: null) before linking the new profile.
 */
async function linkDoctorToStaff(page: Page, staffName: string) {
  const cookies = await page.context().cookies()
  const csrf = cookies.find((c) => c.name === 'csrftoken')?.value
  expect(csrf).toBeTruthy()
  const headers = {
    'Content-Type': 'application/json',
    'X-CSRFToken': csrf!,
  }
  const users = await page.request.get('/api/users/?page_size=100', {
    headers,
  })
  expect(users.ok()).toBeTruthy()
  const usersJson = await users.json()
  const doctor = usersJson.results.find(
    (u: { username: string }) => u.username === DOCTOR_USERNAME,
  )
  expect(doctor).toBeTruthy()
  const staff = await page.request.get(
    `/api/staff/?search=${encodeURIComponent(staffName)}`,
    { headers },
  )
  expect(staff.ok()).toBeTruthy()
  const staffJson = await staff.json()
  expect(staffJson.results).toHaveLength(1)
  const newProfileId = staffJson.results[0].id
  const doctorDetail = await page.request.get(`/api/users/${doctor.id}/`, {
    headers,
  })
  expect(doctorDetail.ok()).toBeTruthy()
  const oldProfile = (await doctorDetail.json()).staff_profile
  if (oldProfile && oldProfile.id !== newProfileId) {
    const unlinked = await page.request.patch(
      `/api/staff/${oldProfile.id}/`,
      { headers, data: { user: null } },
    )
    expect(unlinked.ok()).toBeTruthy()
  }
  const linked = await page.request.patch(`/api/staff/${newProfileId}/`, {
    headers,
    data: { user: String(doctor.id) },
  })
  expect(linked.ok()).toBeTruthy()
}

/** Register one patient in the UI; returns the issued MRN. */
async function registerPatient(
  page: Page,
  suffix: string,
): Promise<{ fullName: string; mrn: string }> {
  const fullName = `E2E Patient ${suffix}`
  const phone = `+92300${suffix}`
  // 13 digits: 35202 + 7 digits + 1.
  const nationalId = `35202-1${suffix}-1`
  await page.goto('/patients')
  await expect(page.getByRole('heading', { name: 'Patients' })).toBeVisible()
  await page.getByRole('button', { name: 'Register new patient' }).click()
  await page.getByLabel('Full name').fill(fullName)
  await page.getByLabel('Date of birth').fill('1990-05-14')
  await page.getByLabel('Gender').selectOption('Male')
  await page.getByLabel('Phone', { exact: true }).fill(phone)
  await page.getByLabel('CNIC / B-Form number').fill(nationalId)
  await page.getByLabel('Blood group').selectOption('O+')
  await page.getByRole('button', { name: 'Register patient' }).click()
  const result = page.getByRole('region', { name: 'Registration result' })
  await expect(result).toContainText('Patient registered.')
  const resultText = (await result.textContent()) ?? ''
  const mrnMatch = resultText.match(/MC-\d{4}-\d{6}/)
  expect(mrnMatch).not.toBeNull()
  return { fullName, mrn: mrnMatch![0] }
}

/** Book an appointment for the next slot and check it in (as the
 * Admin / Receptionist role the test is signed in as). */
async function bookAndCheckIn(
  page: Page,
  patient: { fullName: string; mrn: string },
  staffName: string,
  visitTypeName: string,
) {
  const slot = nextSlot()
  await page.goto('/appointments')
  await expect(
    page.getByRole('heading', { name: 'Appointments' }),
  ).toBeVisible()
  await page.getByRole('button', { name: 'Book appointment' }).click()
  const form = page.getByRole('form', { name: 'Book an appointment' })
  await form.getByLabel('Search patient by MRN or name').fill(patient.mrn)
  await form.getByRole('button', { name: 'Find patient' }).click()
  await form
    .getByRole('button', { name: `${patient.fullName} (${patient.mrn})` })
    .click()
  await expect(form.getByText(`Selected: ${patient.fullName}`)).toBeVisible()
  const providerSelect = form.getByLabel('Provider')
  let providerValue: string | null = null
  await expect
    .poll(async () => {
      providerValue = await providerSelect.evaluate((sel, name) => {
        const options = Array.from((sel as HTMLSelectElement).options)
        const match = options.find((o) => o.textContent?.includes(name))
        return match ? match.value : null
      }, staffName)
      return providerValue
    })
    .not.toBeNull()
  await providerSelect.selectOption(providerValue!)
  await form.getByLabel('Visit type').selectOption({ label: visitTypeName })
  await form.getByLabel('Date').fill(slot.date)
  await form.getByLabel('Time').selectOption(slot.time)
  await form.getByRole('button', { name: 'Book appointment' }).click()
  const booking = page.getByRole('region', { name: 'Booking result' })
  await expect(booking).toContainText('Appointment booked.')

  // Open the detail from the day's schedule and check in — the next
  // slot is inside the ±30 minute window (D-11).
  await page.goto('/appointments')
  await page.getByLabel('Date').fill(slot.date)
  await page.getByRole('link', { name: patient.mrn }).click()
  await expect(
    page.getByRole('heading', { name: patient.fullName }),
  ).toBeVisible()
  await page.getByRole('button', { name: 'Check in' }).click()
  await expect(page.getByText('Arrived').first()).toBeVisible()
}

/** On the encounter detail: add notes + one diagnosis, finalise, and
 * verify the linked appointment status did NOT change (E-15) — for
 * an appointment-linked encounter. A walk-in has no appointment, so
 * there is no status to check. */
async function completeAndFinaliseEncounter(
  page: Page,
  fromAppointment: boolean,
) {
  await page
    .getByLabel('Clinical notes')
    .fill('Patient reports fever for three days, no cough.')
  await page.getByRole('button', { name: 'Save changes' }).click()
  await expect(page.getByText('Changes saved.')).toBeVisible()
  await page.getByLabel('Add a diagnosis').fill('Viral fever')
  await page.getByRole('button', { name: 'Add diagnosis' }).click()
  // The diagnosis text also appears inside its own "Remove diagnosis
  // …" button, so assert on the button — getByText would match two
  // elements (strict-mode violation).
  await expect(
    page.getByRole('button', { name: 'Remove diagnosis Viral fever' }),
  ).toBeVisible()
  await page.getByRole('button', { name: 'Finalize encounter' }).click()
  await expect(page.getByText('Encounter finalised.')).toBeVisible()
  await expect(page.getByText('Finalized').first()).toBeVisible()
  if (fromAppointment) {
    // Finalising does NOT complete the appointment (E-15).
    await expect(
      page
        .getByRole('region', { name: 'Encounter details' })
        .getByText('Arrived'),
    ).toBeVisible()
  }
}

test('doctor starts an encounter from an arrived appointment, finalises it, and corrects it', async ({
  page,
}) => {
  test.setTimeout(120 * 1000)
  const suffix = Date.now().toString().slice(-6)
  const visitTypeName = `A E2E First Visit ${suffix}`

  await signIn(page, ADMIN_USERNAME, ADMIN_PASSWORD)
  const { staffName } = await setupDepartmentStaffVisitType(page, suffix)
  await linkDoctorToStaff(page, staffName)
  const patient = await registerPatient(page, suffix)
  await bookAndCheckIn(page, patient, staffName, visitTypeName)

  // The encounter is the Doctor's work: switch accounts.
  await signOut(page)
  await signIn(page, DOCTOR_USERNAME, DOCTOR_PASSWORD)

  // Open the appointment (the Doctor's own, via the linked profile)
  // and start the encounter from it.
  await page.goto('/appointments')
  await expect(
    page.getByRole('heading', { name: 'Appointments' }),
  ).toBeVisible()
  await page.getByRole('link', { name: patient.mrn }).click()
  await expect(
    page.getByRole('heading', { name: patient.fullName }),
  ).toBeVisible()
  const startForm = page.getByRole('form', { name: 'Start encounter' })
  await startForm
    .getByLabel('Reason for visit')
    .fill('Fever and body aches')
  await startForm.getByRole('button', { name: 'Start encounter' }).click()
  const started = page.getByRole('region', { name: 'Encounter started' })
  await expect(started).toContainText('Encounter started.')
  await started.getByRole('link', { name: 'Open encounter' }).click()
  await expect(
    page.getByRole('heading', { name: patient.fullName }),
  ).toBeVisible()

  await completeAndFinaliseEncounter(page, true)

  // A traceable correction: fix the notes, with a reason. The
  // original stays visible in the history (US3-1/US3-2).
  await page
    .getByLabel('What to correct')
    .selectOption('notes')
  await page
    .getByLabel('Corrected value')
    .fill('Patient reports fever for four days, with a sore throat.')
  await page
    .getByLabel('Reason for the correction')
    .fill('Duration was three days at first telling.')
  await page.getByRole('button', { name: 'Record correction' }).click()
  await expect(page.getByText('Correction recorded.')).toBeVisible()
  const history = page.getByRole('region', { name: 'Correction history' })
  await expect(history).toContainText(
    'Patient reports fever for three days, no cough.',
  )
  await expect(history).toContainText(
    'Patient reports fever for four days, with a sore throat.',
  )
  await expect(history).toContainText(
    'Duration was three days at first telling.',
  )
})

test('doctor starts a walk-in encounter from the work queue and finalises it', async ({
  page,
}) => {
  test.setTimeout(120 * 1000)
  const suffix = Date.now().toString().slice(-6)

  // The walk-in needs a registered patient; the Doctor cannot
  // register one, so the Admin does it first.
  await signIn(page, ADMIN_USERNAME, ADMIN_PASSWORD)
  const patient = await registerPatient(page, suffix)
  await signOut(page)

  await signIn(page, DOCTOR_USERNAME, DOCTOR_PASSWORD)
  await page.goto('/encounters')
  await expect(
    page.getByRole('heading', { name: 'Encounters' }),
  ).toBeVisible()
  const walkIn = page.getByRole('form', { name: 'Start a walk-in encounter' })
  await walkIn.getByLabel('Search patient by MRN or name').fill(patient.mrn)
  await walkIn.getByRole('button', { name: 'Find patient' }).click()
  await walkIn
    .getByRole('button', { name: `${patient.fullName} (${patient.mrn})` })
    .click()
  await expect(
    walkIn.getByText(`Selected: ${patient.fullName}`),
  ).toBeVisible()
  await walkIn.getByLabel('Reason for visit').fill('Fever and body aches')
  await walkIn
    .getByRole('button', { name: 'Start walk-in encounter' })
    .click()
  const started = page.getByRole('region', { name: 'Encounter started' })
  await expect(started).toContainText('Encounter started.')
  await started.getByRole('link', { name: 'Open encounter' }).click()
  await expect(
    page.getByRole('heading', { name: patient.fullName }),
  ).toBeVisible()

  await completeAndFinaliseEncounter(page, false)
  // A walk-in has no appointment: the detail says so.
  await expect(
    page
      .getByRole('region', { name: 'Encounter details' })
      .getByText('Walk-in (no appointment)'),
  ).toBeVisible()
})
