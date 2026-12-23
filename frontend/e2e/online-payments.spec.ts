/** Online payments E2E (M9-T05, Spec 010): invoice -> initiate -> sandbox failure (unchanged) -> re-initiate -> sandbox success (Paid + receipt); denied role probe. Helpers mirror billing.spec.ts. */
import { expect, test, type Page } from '@playwright/test'

const ADMIN_USERNAME = process.env.E2E_ADMIN_USERNAME ?? 'e2e-admin'
const ADMIN_PASSWORD = process.env.E2E_ADMIN_PASSWORD ?? 'E2EAdminPass123'
const DOCTOR_USERNAME = process.env.E2E_DOCTOR_USERNAME ?? 'e2e-doctor'
const DOCTOR_PASSWORD = process.env.E2E_DOCTOR_PASSWORD ?? 'E2EDoctorPass123'
const BILLING_USERNAME = process.env.E2E_BILLING_USERNAME ?? 'e2e-billing'
const BILLING_PASSWORD = process.env.E2E_BILLING_PASSWORD ?? 'E2EBillingPass123'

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

/** Next :00/:30 slot on the Asia/Karachi clock (M4-T06 lesson). */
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

/** Runtime-derived date of birth, 30 years before today. */
function dateOfBirth(): string {
  const dob = new Date(Date.now() + 5 * 60 * 60 * 1000)
  dob.setUTCFullYear(dob.getUTCFullYear() - 30)
  return dob.toISOString().slice(0, 10)
}

async function setupDepartmentStaffVisitType(page: Page, suffix: string) {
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

  return { staffName, visitTypeName }
}

/** Admin sets the catalog price (B-12): category, then priced service. */
async function setupPricedService(page: Page, suffix: string) {
  const categoryName = `A E2E Billing ${suffix}`
  const serviceName = `E2E Consultation ${suffix}`
  const serviceCode = `E2EB${suffix}`

  await page.goto('/setup/services')
  await page.getByRole('button', { name: 'Categories' }).click()
  await page.getByRole('button', { name: 'New category' }).click()
  await page.getByLabel('Name').fill(categoryName)
  await page.getByRole('button', { name: 'Create category' }).click()
  await expect(page.getByRole('status')).toHaveText('Category created.')

  await page.getByRole('button', { name: 'Services' }).click()
  await page.getByRole('button', { name: 'New service' }).click()
  await page.getByLabel('Name').fill(serviceName)
  await page.getByLabel('Code').fill(serviceCode)
  await page.getByLabel('Price (PKR)').fill('1500.00')
  await page.getByLabel('Category').selectOption({ label: categoryName })
  await page.getByRole('button', { name: 'Create service' }).click()
  await expect(page.getByRole('status')).toHaveText('Service created.')
  await expect(page.getByRole('cell', { name: serviceName })).toBeVisible()
  await expect(page.getByText('PKR 1,500.00').first()).toBeVisible()

  return { serviceName, serviceCode }
}

/** Link the seeded Doctor user to the new staff profile via API. */
async function linkDoctorToStaff(page: Page, staffName: string) {
  const cookies = await page.context().cookies()
  const csrf = cookies.find((c) => c.name === 'csrftoken')?.value
  expect(csrf).toBeTruthy()
  const headers = { 'Content-Type': 'application/json', 'X-CSRFToken': csrf! }
  const users = await page.request.get('/api/users/?page_size=100', { headers })
  expect(users.ok()).toBeTruthy()
  const doctor = (await users.json()).results.find(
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
    const unlinked = await page.request.patch(`/api/staff/${oldProfile.id}/`, {
      headers,
      data: { user: null },
    })
    expect(unlinked.ok()).toBeTruthy()
  }
  const linked = await page.request.patch(`/api/staff/${newProfileId}/`, {
    headers,
    data: { user: String(doctor.id) },
  })
  expect(linked.ok()).toBeTruthy()
}

async function registerPatient(page: Page, suffix: string) {
  const fullName = `E2E Patient ${suffix}`
  await page.goto('/patients')
  await expect(page.getByRole('heading', { name: 'Patients' })).toBeVisible()
  await page.getByRole('button', { name: 'Register new patient' }).click()
  await page.getByLabel('Full name').fill(fullName)
  await page.getByLabel('Date of birth').fill(dateOfBirth())
  await page.getByLabel('Gender').selectOption('Male')
  await page.getByLabel('Phone', { exact: true }).fill(`+92300${suffix}`)
  await page.getByLabel('CNIC / B-Form number').fill(`35202-1${suffix}-1`)
  await page.getByLabel('Blood group').selectOption('O+')
  await page.getByRole('button', { name: 'Register patient' }).click()
  const result = page.getByRole('region', { name: 'Registration result' })
  await expect(result).toContainText('Patient registered.')
  const mrnMatch = ((await result.textContent()) ?? '').match(/MC-\d{4}-\d{6}/)
  expect(mrnMatch).not.toBeNull()
  return { fullName, mrn: mrnMatch![0] }
}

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
  await expect(
    page.getByRole('region', { name: 'Booking result' }),
  ).toContainText('Appointment booked.')

  await page.goto('/appointments')
  await page.getByLabel('Date').fill(slot.date)
  await page.getByRole('link', { name: patient.mrn }).click()
  await expect(
    page.getByRole('heading', { name: patient.fullName }),
  ).toBeVisible()
  await page.getByRole('button', { name: 'Check in' }).click()
  await expect(page.getByText('Arrived').first()).toBeVisible()
}

/** Billing creates an invoice from the encounter; returns its number. */
async function createInvoiceFromEncounter(
  page: Page,
  mrn: string,
  serviceCode: string,
  serviceName: string,
): Promise<string> {
  await page.goto('/invoices')
  await expect(page.getByRole('heading', { name: 'Invoices' })).toBeVisible()
  await page.getByLabel(/Patient MRN/).fill(mrn)
  await page.getByRole('button', { name: 'Look up patient' }).click()
  await expect(page.getByText(/Patient:/)).toBeVisible()
  await page.getByLabel(/Encounter —/).first().check()
  await page
    .getByLabel('Service')
    .selectOption({ label: `${serviceCode} — ${serviceName} — PKR 1,500.00` })
  await page.getByRole('button', { name: 'Add line' }).click()
  await page.getByRole('button', { name: 'Create invoice' }).click()
  const created = page.getByRole('region', { name: 'Invoice created' })
  await expect(created).toContainText('Invoice created.')
  const numberMatch = ((await created.textContent()) ?? '').match(
    /INV-\d{4}-\d{6}/,
  )
  expect(numberMatch).not.toBeNull()
  await created.getByRole('link', { name: 'Open invoice' }).click()
  await expect(
    page.getByRole('heading', { name: numberMatch![0] }),
  ).toBeVisible()
  return numberMatch![0]
}


test('online payment failure leaves invoice unchanged, re-initiation succeeds to Paid with receipt', async ({ page }) => {
  test.setTimeout(240 * 1000)
  const suffix = Date.now().toString().slice(-6)
  await signIn(page, ADMIN_USERNAME, ADMIN_PASSWORD)
  const { staffName, visitTypeName } = await setupDepartmentStaffVisitType(page, suffix)
  const { serviceName, serviceCode } = await setupPricedService(page, suffix)
  await linkDoctorToStaff(page, staffName)
  const patient = await registerPatient(page, suffix)
  await bookAndCheckIn(page, patient, staffName, visitTypeName)
  await signOut(page)
  await signIn(page, DOCTOR_USERNAME, DOCTOR_PASSWORD)
  await page.goto('/appointments')
  await page.getByRole('link', { name: patient.mrn }).click()
  const startForm = page.getByRole('form', { name: 'Start encounter' })
  await startForm.getByLabel('Reason for visit').fill('Fever')
  await startForm.getByRole('button', { name: 'Start encounter' }).click()
  const started = page.getByRole('region', { name: 'Encounter started' })
  await started.getByRole('link', { name: 'Open encounter' }).click()
  await page.getByLabel('Clinical notes').fill('Notes.')
  await page.getByRole('button', { name: 'Save changes' }).click()
  await expect(page.getByText('Changes saved.')).toBeVisible()
  await page.getByLabel('Add a diagnosis').fill('Viral fever')
  await page.getByRole('button', { name: 'Add diagnosis' }).click()
  await page.getByRole('button', { name: 'Finalize encounter' }).click()
  await expect(page.getByText('Encounter finalised.')).toBeVisible()
  await signOut(page)
  await signIn(page, BILLING_USERNAME, BILLING_PASSWORD)
  await createInvoiceFromEncounter(page, patient.mrn, serviceCode, serviceName)
  // Initiate + sandbox failure: invoice unchanged.
  const form = page.getByRole('form', { name: 'Initiate online payment' })
  await form.getByLabel('Gateway').selectOption('Easypaisa')
  await form.getByRole('button', { name: 'Create payment link' }).click()
  await expect(page.getByText(/Active payment link/)).toBeVisible()
  await page.getByRole('button', { name: 'Sandbox: simulate failure' }).click()
  await expect(page.getByText(/Failed/).first()).toBeVisible()
  await expect(page.getByText('Unpaid').first()).toBeVisible()
  // Re-initiate + sandbox success: Paid + receipt.
  const form2 = page.getByRole('form', { name: 'Initiate online payment' })
  await form2.getByLabel('Gateway').selectOption('JazzCash')
  await form2.getByRole('button', { name: 'Create payment link' }).click()
  await expect(page.getByText(/Active payment link/)).toBeVisible()
  await page.getByRole('button', { name: 'Sandbox: simulate success' }).click()
  await expect(page.getByText(/Receipt RCPT-\d{4}-\d{6}/)).toBeVisible()
  await expect(page.getByText('Paid').first()).toBeVisible()
  await page.goto('/online-payments')
  await expect(page.getByRole('heading', { name: 'Online payments' })).toBeVisible()
})

test('doctor sees no online payments access', async ({ page }) => {
  await signIn(page, DOCTOR_USERNAME, DOCTOR_PASSWORD)
  await page.goto('/online-payments')
  await expect(page.getByText('Your role has no billing access in v1.')).toBeVisible()
})
