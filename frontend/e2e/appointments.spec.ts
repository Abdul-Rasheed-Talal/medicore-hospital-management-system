/**
 * Appointment end-to-end journey (M4-T05, Spec 004 SC-001): an Admin
 * sets up a department, a Doctor provider and a visit type, registers
 * a patient, books an appointment for tomorrow at a :00 slot, finds it
 * in the schedule for that day, and opens the detail page — in a real
 * browser against the real backend, the same setup as the organization
 * and patient journeys.
 *
 * Run it with one command from frontend/:
 *
 *   npm run test:e2e
 *
 * Records are named with a per-run suffix so the journey can run twice
 * against the same dev database without hitting duplicate-code errors
 * (department codes, staff names, visit-type names and patient
 * identity are all unique-checked). The appointment is booked for
 * tomorrow, so check-in is outside the ±30 minute window (D-11) and
 * the detail page must show the button disabled, with its explanation.
 */

import { expect, test } from '@playwright/test'

const ADMIN_USERNAME = process.env.E2E_ADMIN_USERNAME ?? 'e2e-admin'
const ADMIN_PASSWORD = process.env.E2E_ADMIN_PASSWORD ?? 'E2EAdminPass123'

test('admin books an appointment, finds it in the schedule, opens the detail', async ({
  page,
}) => {
  // "A " prefix: the list pages sort by name and paginate at 20,
  // and the shared dev DB already holds 30+ departments — without it
  // a fresh record can sort onto page 2 and its row is never visible.
  const suffix = Date.now().toString().slice(-6)
  const deptName = `A E2E Outpatient ${suffix}`
  const deptCode = `E2E${suffix}`
  const staffName = `A E2E Dr ${suffix}`
  const visitTypeName = `A E2E First Visit ${suffix}`
  const fullName = `E2E Patient ${suffix}`
  const phone = `+92300${suffix}`
  // 13 digits: 35202 + 7 digits + 1.
  const nationalId = `35202-1${suffix}-1`
  // Tomorrow, in local (Karachi) time — the booking form treats the
  // date as a Karachi date, and 10:00 Karachi is 05:00 UTC, so the
  // stored UTC date is the same calendar day.
  const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000)
  const tomorrowStr = [
    tomorrow.getFullYear(),
    String(tomorrow.getMonth() + 1).padStart(2, '0'),
    String(tomorrow.getDate()).padStart(2, '0'),
  ].join('-')

  // Sign in as the seeded E2E admin.
  await page.goto('/login')
  await page.getByLabel('Username or email').fill(ADMIN_USERNAME)
  await page.getByLabel('Password').fill(ADMIN_PASSWORD)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(
    page.getByRole('heading', { name: `Welcome, ${ADMIN_USERNAME}` }),
  ).toBeVisible()

  // 1. Department.
  await page.goto('/setup/departments')
  await page.getByRole('button', { name: 'New department' }).click()
  await page.getByLabel('Name').fill(deptName)
  await page.getByLabel('Code').fill(deptCode)
  await page.getByLabel('Description').fill('E2E test department')
  await page.getByRole('button', { name: 'Create department' }).click()
  await expect(page.getByRole('status')).toHaveText('Department created.')
  await expect(page.getByRole('cell', { name: deptName })).toBeVisible()

  // 2. Doctor provider in that department.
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
  await expect(page.getByRole('cell', { name: staffName })).toBeVisible()

  // 3. Visit type.
  await page.goto('/setup/services')
  await page.getByRole('button', { name: 'Visit types' }).click()
  await page.getByRole('button', { name: 'New visit type' }).click()
  await page.getByLabel('Name').fill(visitTypeName)
  await page.getByRole('button', { name: 'Create visit type' }).click()
  await expect(page.getByRole('status')).toHaveText('Visit type created.')
  await expect(page.getByRole('cell', { name: visitTypeName })).toBeVisible()

  // 4. Register the patient.
  await page.goto('/patients')
  await expect(
    page.getByRole('heading', { name: 'Patients' }),
  ).toBeVisible()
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
  const mrn = mrnMatch![0]

  // 5. Book an appointment for tomorrow at 10:00.
  await page.goto('/appointments')
  await expect(
    page.getByRole('heading', { name: 'Appointments' }),
  ).toBeVisible()
  await page.getByRole('button', { name: 'Book appointment' }).click()
  const form = page.getByRole('form', { name: 'Book an appointment' })
  await form.getByLabel('Search patient by MRN or name').fill(mrn)
  await form.getByRole('button', { name: 'Find patient' }).click()
  await form
    .getByRole('button', { name: `${fullName} (${mrn})` })
    .click()
  await expect(form.getByText(`Selected: ${fullName}`)).toBeVisible()
  // The provider option is "Name (STF-YYYY-NNNN)" with an
  // auto-generated staff id — pick it by the name part. The reference
  // lists load asynchronously (two pages of staff now), so wait for the
  // option to appear instead of reading the select immediately.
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
  await form.getByLabel('Date').fill(tomorrowStr)
  await form.getByLabel('Time').selectOption('10:00')
  await form.getByRole('button', { name: 'Book appointment' }).click()
  const booking = page.getByRole('region', { name: 'Booking result' })
  await expect(booking).toContainText('Appointment booked.')
  await expect(booking).toContainText(fullName)
  await expect(booking).toContainText(mrn)

  // 6. The schedule for tomorrow shows the appointment.
  await page.goto('/appointments')
  await expect(
    page.getByRole('heading', { name: 'Appointments' }),
  ).toBeVisible()
  await page.getByLabel('Date').fill(tomorrowStr)
  await expect(page.getByRole('cell', { name: fullName })).toBeVisible()
  await expect(page.getByRole('link', { name: mrn })).toBeVisible()
  // The shared dev database may hold other appointments at 10:00 from
  // earlier runs — check the time in this patient's own row.
  await expect(
    page.getByRole('row', { name: fullName }),
  ).toContainText('10:00')

  // 7. Open the detail page from the MRN link.
  await page.getByRole('link', { name: mrn }).click()
  await expect(
    page.getByRole('heading', { name: fullName }),
  ).toBeVisible()
  await expect(page.getByText(mrn).first()).toBeVisible()
  await expect(page.getByText('Scheduled')).toBeVisible()
  // Tomorrow's appointment is outside the ±30 minute check-in window
  // (D-11): the button is disabled, with its explanation.
  const checkIn = page.getByRole('button', { name: 'Check in' })
  await expect(checkIn).toBeDisabled()
  await expect(
    page.getByText(
      'Check-in opens 30 minutes before the appointment time.',
    ),
  ).toBeVisible()
})
