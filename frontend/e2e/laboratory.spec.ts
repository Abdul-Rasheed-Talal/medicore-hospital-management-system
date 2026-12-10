/**
 * Laboratory end-to-end journey (M6-T05, Spec 007 SC-001–SC-007): a
 * Doctor creates a test request from a finalised encounter, Lab staff
 * work it Requested → Collected → Received → In-progress, enter a
 * result (which completes the request), add a second panel result on
 * the Completed request (US2-4 vs L-01 probe — the request stays
 * Completed), and correct a result traceably — and the requesting
 * Doctor reviews the results read-only while other roles see no lab
 * access at all. Runs in a real browser against the real backend,
 * the same setup as the encounters journey.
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
 * as the Admin, exactly as in the encounters journey. The Lab
 * Technician (e2e-lab, seeded in seed-admin.py) needs no staff
 * profile — the lab queue is global to Lab staff.
 */

import { expect, test, type Page } from '@playwright/test'

const ADMIN_USERNAME = process.env.E2E_ADMIN_USERNAME ?? 'e2e-admin'
const ADMIN_PASSWORD = process.env.E2E_ADMIN_PASSWORD ?? 'E2EAdminPass123'
const DOCTOR_USERNAME = process.env.E2E_DOCTOR_USERNAME ?? 'e2e-doctor'
const DOCTOR_PASSWORD = process.env.E2E_DOCTOR_PASSWORD ?? 'E2EDoctorPass123'
const LAB_USERNAME = process.env.E2E_LAB_USERNAME ?? 'e2e-lab'
const LAB_PASSWORD = process.env.E2E_LAB_PASSWORD ?? 'E2ELabPass123'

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

/** On the encounter detail: add notes + one diagnosis and finalise.
 * Finalising does NOT change the linked appointment's status (E-15).
 */
async function completeAndFinaliseEncounter(page: Page) {
  await page
    .getByLabel('Clinical notes')
    .fill('Patient reports fever for three days, no cough.')
  await page.getByRole('button', { name: 'Save changes' }).click()
  await expect(page.getByText('Changes saved.')).toBeVisible()
  await page.getByLabel('Add a diagnosis').fill('Viral fever')
  await page.getByRole('button', { name: 'Add diagnosis' }).click()
  await expect(
    page.getByRole('button', { name: 'Remove diagnosis Viral fever' }),
  ).toBeVisible()
  await page.getByRole('button', { name: 'Finalize encounter' }).click()
  await expect(page.getByText('Encounter finalised.')).toBeVisible()
  await expect(page.getByText('Finalized').first()).toBeVisible()
}

test('doctor orders a test, lab works it to Completed, adds a panel result, and corrects it', async ({
  page,
}) => {
  test.setTimeout(180 * 1000)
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

  await completeAndFinaliseEncounter(page)

  // The Doctor orders the test from the finalised encounter (US1-1).
  await page.goto('/lab')
  await expect(
    page.getByRole('heading', { name: 'Laboratory' }),
  ).toBeVisible()
  await page
    .getByRole('button', { name: 'Choose a finalised encounter' })
    .click()
  await page
    .getByRole('button', { name: `${patient.fullName} (${patient.mrn})` })
    .click()
  await expect(
    page.getByText(`Selected: ${patient.fullName}`),
  ).toBeVisible()
  const createForm = page.getByRole('form', { name: 'Request a test' })
  await createForm.getByLabel('Test name').fill('Complete blood count')
  await createForm.getByRole('button', { name: 'Create lab request' }).click()
  const created = page.getByRole('region', { name: 'Lab request created' })
  await expect(created).toContainText('Lab request created.')
  await expect(created).toContainText('Complete blood count')
  await expect(created).toContainText(patient.mrn)
  await created.getByRole('link', { name: 'Open request' }).click()
  await expect(
    page.getByRole('heading', { name: 'Complete blood count' }),
  ).toBeVisible()
  // Keep the request URL: the queue can hold same-named requests from
  // earlier runs against the shared dev DB, so the Lab opens this
  // request by URL instead of by the (non-unique) test-name link.
  const requestUrl = page.url()

  // The request is the Lab's work now: switch accounts.
  await signOut(page)
  await signIn(page, LAB_USERNAME, LAB_PASSWORD)

  // The queue shows the request with MRN + name only (US1-6, L-06).
  await page.goto('/lab')
  await expect(
    page.getByRole('heading', { name: 'Laboratory' }),
  ).toBeVisible()
  await expect(page.getByText(patient.fullName)).toBeVisible()
  await expect(page.getByText(patient.mrn)).toBeVisible()
  await page.goto(requestUrl)
  await expect(
    page.getByRole('heading', { name: 'Complete blood count' }),
  ).toBeVisible()

  // Work the state machine (US2-1/US2-2): Collected with specimen
  // details, then Received, then In-progress.
  await page.getByLabel('Specimen type').fill('Venous blood')
  await page.getByRole('button', { name: 'Mark collected' }).click()
  await expect(page.getByText('Request marked Collected.')).toBeVisible()
  await expect(page.getByText('Collected').first()).toBeVisible()
  await page.getByRole('button', { name: 'Mark received' }).click()
  await expect(page.getByText('Request marked Received.')).toBeVisible()
  await page.getByRole('button', { name: 'Mark in-progress' }).click()
  await expect(page.getByText('Request marked In-progress.')).toBeVisible()

  // Enter the result (US2-3): the request becomes Completed, with no
  // separate approval step (L-10).
  const resultForm = page.getByRole('form', { name: 'Enter a result' })
  await resultForm.getByLabel('Result value').fill('5.2')
  await resultForm.getByLabel('Unit').fill('10^9/L')
  await resultForm.getByLabel('Reference range').fill('4.0–11.0')
  await resultForm.getByRole('button', { name: 'Enter result' }).click()
  await expect(page.getByText('Result entered.')).toBeVisible()
  await expect(page.getByText('Completed').first()).toBeVisible()
  await expect(page.getByText('5.2')).toBeVisible()
  await expect(page.getByText('Not required')).toBeVisible()

  // US2-4 vs L-01 probe: a second (panel) result on the Completed
  // request — the form is still offered, and the request stays
  // Completed with two results.
  const panelForm = page.getByRole('form', { name: 'Enter a result' })
  await panelForm.getByLabel('Result value').fill('11.5')
  await panelForm.getByLabel('Unit').fill('g/dL')
  await panelForm.getByLabel('Reference range').fill('12.0–15.5')
  await panelForm.getByRole('button', { name: 'Enter result' }).click()
  await expect(page.getByText('Result entered.')).toBeVisible()
  await expect(page.getByText('Completed').first()).toBeVisible()
  await expect(page.getByText('5.2')).toBeVisible()
  await expect(page.getByText('11.5')).toBeVisible()

  // A traceable correction (US3-1): fix the first result's value,
  // with a reason. The original stays visible in the history.
  const correctionForm = page.getByRole('form', {
    name: 'Record a correction for result 5.2 10^9/L',
  })
  await correctionForm.getByLabel('Corrected value').fill('5.4')
  await correctionForm
    .getByLabel('Reason for the correction')
    .fill('Transcription error.')
  await correctionForm
    .getByRole('button', { name: 'Record correction' })
    .click()
  await expect(page.getByText('Correction recorded.')).toBeVisible()
  // The current value is updated (exact match: the history row reads
  // "Now: 5.4", which is a different element).
  await expect(page.getByText('5.4', { exact: true })).toBeVisible()
  await expect(page.getByText('Now: 5.4')).toBeVisible()
  await expect(page.getByText('Transcription error.')).toBeVisible()

  // The requesting Doctor reviews the results read-only (US3-2):
  // no advance, result-entry, or correction actions, and no cancel
  // on the Completed request.
  await signOut(page)
  await signIn(page, DOCTOR_USERNAME, DOCTOR_PASSWORD)
  await page.goto(requestUrl)
  await expect(
    page.getByRole('heading', { name: 'Complete blood count' }),
  ).toBeVisible()
  await expect(page.getByText('5.4', { exact: true })).toBeVisible()
  await expect(page.getByText('11.5')).toBeVisible()
  expect(
    page.getByRole('button', { name: /Mark (collected|received|in-progress)/ }),
  ).toHaveCount(0)
  expect(
    page.getByRole('form', { name: 'Enter a result' }),
  ).toHaveCount(0)
  expect(
    page.getByRole('form', { name: /Record a correction/ }),
  ).toHaveCount(0)
  expect(
    page.getByRole('form', { name: 'Cancel request' }),
  ).toHaveCount(0)

  // Admin has no lab access at all (permissions table).
  await signOut(page)
  await signIn(page, ADMIN_USERNAME, ADMIN_PASSWORD)
  await page.goto('/lab')
  await expect(
    page.getByText('Your role has no lab access in v1.'),
  ).toBeVisible()
})

test('receptionist, nurse, pharmacist, and billing see no lab access', async ({
  page,
}) => {
  test.setTimeout(120 * 1000)
  const users: Array<{ username: string; password: string }> = [
    {
      username: process.env.E2E_RECEPTIONIST_USERNAME ?? 'e2e-receptionist',
      password:
        process.env.E2E_RECEPTIONIST_PASSWORD ?? 'E2EReceptionistPass123',
    },
    {
      username: process.env.E2E_NURSE_USERNAME ?? 'e2e-nurse',
      password: process.env.E2E_NURSE_PASSWORD ?? 'E2ENursePass123',
    },
    {
      username: process.env.E2E_PHARMACIST_USERNAME ?? 'e2e-pharmacist',
      password:
        process.env.E2E_PHARMACIST_PASSWORD ?? 'E2EPharmacistPass123',
    },
    {
      username: process.env.E2E_BILLING_USERNAME ?? 'e2e-billing',
      password: process.env.E2E_BILLING_PASSWORD ?? 'E2EBillingPass123',
    },
  ]
  for (const user of users) {
    await signIn(page, user.username, user.password)
    await page.goto('/lab')
    await expect(
      page.getByText('Your role has no lab access in v1.'),
    ).toBeVisible()
    await signOut(page)
  }
})
