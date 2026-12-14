/**
 * Prescriptions end-to-end journey (M7-T05, Spec 006 SC-001-SC-007):
 * a Doctor finalises an encounter, creates a prescription draft from
 * it, edits the draft, finalises it, sees it in the encounter
 * prescription history, creates a second prescription through the
 * history entry point (?encounter= preselection), cancels it with a
 * reason, and sees the Cancelled record retained — while Admin and
 * the other five non-Doctor roles see no prescription access at all
 * (P-09/P-12). Runs in a real browser against the real backend, the
 * same setup as the laboratory journey.
 *
 * Run it with one command from frontend/:
 *
 *   npm run test:e2e
 *
 * Records are named with a per-run suffix so the journey can run
 * twice against the same dev database. The appointment is booked
 * for the next :00/:30 slot derived from the clock at run time
 * (Asia/Karachi shifted), never a hard-coded time.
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


/** Fill the create form's structured fields (P-01: all six required,
 * instructions optional) and submit. */
async function createPrescription(
  page: Page,
  medicationName: string,
  duration: string,
) {
  const form = page.getByRole('form', { name: 'Create a prescription' })
  await form.getByLabel('Medication name').fill(medicationName)
  await form.getByLabel('Strength').fill('500 mg')
  await form.getByLabel('Dosage').fill('1 tablet')
  await form.getByLabel('Route').fill('Oral')
  await form.getByLabel('Frequency').fill('twice daily')
  await form.getByLabel('Duration').fill(duration)
  await form.getByLabel('Instructions (optional)').fill('Take after food.')
  await form.getByRole('button', { name: 'Create prescription' }).click()
  const created = page.getByRole('region', { name: 'Prescription created' })
  await expect(created).toContainText('Prescription created.')
  await expect(created).toContainText(medicationName)
  await expect(created).toContainText('Draft')
  return created
}

test('doctor drafts, edits, finalises, and cancels prescriptions from a finalised encounter', async ({
  page,
}) => {
  test.setTimeout(180 * 1000)
  const suffix = Date.now().toString().slice(-6)
  const visitTypeName = `A E2E First Visit ${suffix}`
  const firstMed = `Paracetamol ${suffix}`
  const secondMed = `Ibuprofen ${suffix}`

  await signIn(page, ADMIN_USERNAME, ADMIN_PASSWORD)
  const { staffName } = await setupDepartmentStaffVisitType(page, suffix)
  await linkDoctorToStaff(page, staffName)
  const patient = await registerPatient(page, suffix)
  await bookAndCheckIn(page, patient, staffName, visitTypeName)

  // The encounter is the Doctor's work: switch accounts.
  await signOut(page)
  await signIn(page, DOCTOR_USERNAME, DOCTOR_PASSWORD)

  await page.goto('/appointments')
  await expect(
    page.getByRole('heading', { name: 'Appointments' }),
  ).toBeVisible()
  await page.getByRole('link', { name: patient.mrn }).click()
  await expect(
    page.getByRole('heading', { name: patient.fullName }),
  ).toBeVisible()
  const startForm = page.getByRole('form', { name: 'Start encounter' })
  await startForm.getByLabel('Reason for visit').fill('Fever and body aches')
  await startForm.getByRole('button', { name: 'Start encounter' }).click()
  const started = page.getByRole('region', { name: 'Encounter started' })
  await expect(started).toContainText('Encounter started.')
  await started.getByRole('link', { name: 'Open encounter' }).click()
  await expect(
    page.getByRole('heading', { name: patient.fullName }),
  ).toBeVisible()

  await completeAndFinaliseEncounter(page)
  const encounterUrl = page.url()

  // Create a draft from the finalised encounter (US1-1, P-13 picker
  // offers only the Doctor's own finalised encounters).
  await page.goto('/prescriptions')
  await expect(
    page.getByRole('heading', { name: 'Prescriptions' }),
  ).toBeVisible()
  await page
    .getByRole('button', { name: 'Choose a finalised encounter' })
    .click()
  await page
    .getByRole('button', { name: new RegExp(patient.mrn) })
    .first()
    .click()
  await expect(page.getByText(`Selected: ${patient.fullName}`)).toBeVisible()
  const created = await createPrescription(page, firstMed, '7 days')
  await expect(created).toContainText(patient.mrn)
  await created.getByRole('link', { name: 'Open prescription' }).click()
  await expect(page.getByRole('heading', { name: firstMed })).toBeVisible()
  await expect(page.getByText('Draft').first()).toBeVisible()

  // Edit the draft (US2-2), then finalise it (US2-1): Finalized is
  // read-only except cancel (P-03).
  const editForm = page.getByRole('form', { name: 'Edit prescription' })
  await editForm.getByLabel('Dosage').fill('2 tablets')
  await editForm.getByRole('button', { name: 'Save changes' }).click()
  await expect(page.getByText('Changes saved.')).toBeVisible()
  await page
    .getByRole('button', { name: 'Finalize prescription' })
    .click()
  await expect(page.getByText('Prescription finalised.')).toBeVisible()
  await expect(page.getByText('Finalized').first()).toBeVisible()
  await expect(page.getByText('2 tablets')).toBeVisible()
  expect(page.getByRole('form', { name: 'Edit prescription' })).toHaveCount(0)

  // Encounter history shows the finalised prescription (US3-1), and
  // its New prescription entry point preselects this encounter.
  await page.goto(encounterUrl)
  const history = page.getByRole('region', { name: 'Prescriptions' })
  await expect(history.getByRole('link', { name: firstMed })).toBeVisible()
  await expect(history.getByText(/Finalized/)).toBeVisible()
  await history.getByRole('link', { name: 'New prescription' }).click()
  await expect(
    page.getByRole('heading', { name: 'Prescriptions' }),
  ).toBeVisible()
  await expect(page.getByText(`Selected: ${patient.fullName}`)).toBeVisible()

  // Second medication = second record (P-11); cancel it with a
  // reason (US2-4) and see it retained as Cancelled (FR-022).
  const createdSecond = await createPrescription(page, secondMed, '3 days')
  await createdSecond
    .getByRole('link', { name: 'Open prescription' })
    .click()
  await expect(page.getByRole('heading', { name: secondMed })).toBeVisible()
  const cancelForm = page.getByRole('form', { name: 'Cancel prescription' })
  await cancelForm
    .getByLabel('Cancellation reason')
    .fill('Changed treatment plan.')
  await cancelForm
    .getByRole('button', { name: 'Cancel prescription' })
    .click()
  await expect(page.getByText('Prescription cancelled.')).toBeVisible()
  await expect(page.getByText('Cancelled').first()).toBeVisible()
  await expect(page.getByText(/Changed treatment plan\./)).toBeVisible()
  expect(
    page.getByRole('form', { name: 'Cancel prescription' }),
  ).toHaveCount(0)

  // Both records remain in the encounter history, in their states.
  await page.goto(encounterUrl)
  const historyAfter = page.getByRole('region', { name: 'Prescriptions' })
  await expect(historyAfter.getByRole('link', { name: firstMed })).toBeVisible()
  await expect(
    historyAfter.getByRole('link', { name: secondMed }),
  ).toBeVisible()
  await expect(historyAfter.getByText(/Finalized/)).toBeVisible()
  await expect(historyAfter.getByText(/Cancelled/)).toBeVisible()

  // Admin has no prescription access at all (permissions table).
  await signOut(page)
  await signIn(page, ADMIN_USERNAME, ADMIN_PASSWORD)
  await page.goto('/prescriptions')
  await expect(
    page.getByText('Your role has no prescription access in v1.'),
  ).toBeVisible()
})

test('receptionist, nurse, lab, pharmacist, and billing see no prescription access', async ({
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
    { username: LAB_USERNAME, password: LAB_PASSWORD },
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
    await page.goto('/prescriptions')
    await expect(
      page.getByText('Your role has no prescription access in v1.'),
    ).toBeVisible()
    await signOut(page)
  }
})
