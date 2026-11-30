/**
 * Patient end-to-end journey (M3-T05, Spec 001 SC-001/SC-006): a
 * Receptionist-or-Admin registers a patient, searches for them by the
 * issued MRN, and opens their profile — in a real browser against the
 * real backend, the same setup as organization.spec.ts.
 *
 * Run it with one command from frontend/:
 *
 *   npm run test:e2e
 *
 * Records are named with a per-run suffix so the journey can run twice
 * against the same dev database without hitting duplicate errors
 * (exact name + date of birth, or the same CNIC / B-Form number,
 * would block with a 409).
 */

import { expect, test } from '@playwright/test'

const ADMIN_USERNAME = process.env.E2E_ADMIN_USERNAME ?? 'e2e-admin'
const ADMIN_PASSWORD = process.env.E2E_ADMIN_PASSWORD ?? 'E2EAdminPass123'

test('receptionist registers a patient, finds them by MRN, opens the profile', async ({
  page,
}) => {
  const suffix = Date.now().toString().slice(-6)
  const fullName = `E2E Patient ${suffix}`
  const phone = `+92300${suffix}`
  // 13 digits: 35202 + 7 digits + 1.
  const nationalId = `35202-1${suffix}-1`

  // Sign in as the seeded E2E admin.
  await page.goto('/login')
  await page.getByLabel('Username or email').fill(ADMIN_USERNAME)
  await page.getByLabel('Password').fill(ADMIN_PASSWORD)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(
    page.getByRole('heading', { name: `Welcome, ${ADMIN_USERNAME}` }),
  ).toBeVisible()

  // 1. Register the patient from the Patients page.
  await page.goto('/patients')
  await expect(
    page.getByRole('heading', { name: 'Patients' }),
  ).toBeVisible()
  await page.getByRole('button', { name: 'Register new patient' }).click()
  await page.getByLabel('Full name').fill(fullName)
  await page.getByLabel('Date of birth').fill('1990-05-14')
  await page.getByLabel('Gender').selectOption('Male')
  // 'Phone' must match exactly — 'Emergency contact phone' also
  // contains it, and Playwright would match both.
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

  // 2. Search by the issued MRN and find exactly that patient.
  await page.getByLabel('Search by MRN, name or phone').fill(mrn)
  await page.getByRole('button', { name: 'Search' }).click()
  await expect(page.getByText('1 patient found.')).toBeVisible()
  await expect(page.getByRole('link', { name: mrn })).toBeVisible()
  await expect(page.getByRole('cell', { name: fullName })).toBeVisible()

  // 3. Open the profile from the MRN link.
  await page.getByRole('link', { name: mrn }).click()
  await expect(
    page.getByRole('heading', { name: fullName }),
  ).toBeVisible()
  await expect(page.getByText(mrn).first()).toBeVisible()
  await expect(page.getByText('No visits recorded yet.')).toBeVisible()
})
