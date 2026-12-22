/**
 * Invoices list/create gap tests (Spec 008, M8-T05).
 * T04 already covers: role gate (5 denied, zero calls), list +
 * status filter, unknown-MRN error, create from encounter link,
 * B-05 guidance + discount submit, backend discount errors,
 * standalone refusal (B-09). This file adds: appointment-link
 * create, create-before-lookup and no-lines errors, quantity
 * validation, fixed-amount discount submit, Admin discount
 * guidance (no 10% cap text), list load error, empty state.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import InvoicesPage from '@/pages/InvoicesPage'
import { ApiError } from '@/lib/api'
import {
  createInvoice,
  karachiToday,
  listInvoices,
  lookupPatientByMrn,
  type Invoice,
} from '@/lib/billing'
import { listAllServices, type Service } from '@/lib/organization'
import type { SessionUser } from '@/context/AuthContext'

vi.mock('@/lib/billing', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/billing')>()
  return {
    ...original,
    listInvoices: vi.fn(),
    lookupPatientByMrn: vi.fn(),
    createInvoice: vi.fn(),
  }
})

vi.mock('@/lib/organization', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/organization')>()
  return { ...original, listAllServices: vi.fn() }
})

const billingUser: SessionUser = {
  id: 7,
  username: 'billing1',
  first_name: 'Billing',
  last_name: '',
  role: 'billing',
  must_change_password: false,
}
let currentUser: SessionUser | null = billingUser

vi.mock('@/context/AuthContext', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/context/AuthContext')>()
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

const PATIENT_ID = '11111111-1111-1111-1111-111111111111'
const APPOINTMENT_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
const ENCOUNTER_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc'
const INVOICE_ID = '99999999-9999-9999-9999-999999999999'

function invoiceRow(overrides: Partial<Invoice> = {}): Invoice {
  return {
    id: INVOICE_ID,
    invoice_number: 'INV-2026-000001',
    patient: { id: PATIENT_ID, mrn: 'MC-2026-000001', full_name: 'Ahmed Raza' },
    appointment: { id: APPOINTMENT_ID, date: karachiToday(), status: 'Arrived' },
    encounter: null,
    status: 'Unpaid',
    currency: 'PKR',
    subtotal: '1500.00',
    discount_type: null,
    discount_value: null,
    discount_total: '0.00',
    discount_reason: '',
    discount_authorised_by: null,
    tax_total: '0.00',
    total: '1500.00',
    amount_paid: '0.00',
    balance: '1500.00',
    lines: [],
    payments: [],
    refund: null,
    created_by: 'billing1',
    created_at: new Date(Date.now() - 3600_000).toISOString(),
    updated_at: new Date(Date.now() - 3600_000).toISOString(),
    voided_by: null,
    voided_at: null,
    void_reason: '',
    history: [],
    ...overrides,
  }
}

const service: Service = {
  id: 3,
  name: 'General Consultation',
  code: 'CONS-GEN',
  price: '1500.00',
  category: 1,
  department: null,
  is_active: true,
  created_by: 'admin1',
  created_at: new Date().toISOString(),
  updated_at: new Date().toISOString(),
}

const emptyPage = { count: 0, next: null, previous: null, results: [] }

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/invoices']}>
      <InvoicesPage />
    </MemoryRouter>,
  )
}

async function lookup() {
  const user = userEvent.setup()
  vi.mocked(lookupPatientByMrn).mockResolvedValue({
    patient: { id: PATIENT_ID, mrn: 'MC-2026-000001', full_name: 'Ahmed Raza' },
    appointments: [
      { id: APPOINTMENT_ID, date: karachiToday(), status: 'Arrived' },
    ],
    encounters: [
      { id: ENCOUNTER_ID, date: karachiToday(), status: 'Finalized' },
    ],
  })
  renderPage()
  await user.type(screen.getByLabelText(/Patient MRN/), 'MC-2026-000001')
  await user.click(screen.getByRole('button', { name: 'Look up patient' }))
  expect(await screen.findByText(/Patient:/)).toBeInTheDocument()
  return user
}

beforeEach(() => {
  vi.mocked(listInvoices).mockReset()
  vi.mocked(lookupPatientByMrn).mockReset()
  vi.mocked(createInvoice).mockReset()
  vi.mocked(listAllServices).mockReset()
  vi.mocked(listInvoices).mockResolvedValue(emptyPage)
  vi.mocked(listAllServices).mockResolvedValue([service])
  currentUser = billingUser
})

describe('InvoicesPage gaps — create flow', () => {
  it('creates an invoice from an appointment link', async () => {
    const user = await lookup()
    vi.mocked(createInvoice).mockResolvedValue(invoiceRow())
    await user.click(screen.getByLabelText(/Appointment —/))
    await user.selectOptions(screen.getByLabelText('Service'), '3')
    await user.click(screen.getByRole('button', { name: 'Add line' }))
    await user.click(screen.getByRole('button', { name: 'Create invoice' }))
    await waitFor(() =>
      expect(createInvoice).toHaveBeenCalledWith({
        patient: PATIENT_ID,
        appointment: APPOINTMENT_ID,
        lines: [{ service: 3, quantity: 1 }],
      }),
    )
  })

  it('refuses to create before lookup and without lines', async () => {
    const user = userEvent.setup()
    renderPage()
    const form = screen.getByRole('form', { name: 'Create an invoice' })
    await user.click(within(form).getByRole('button', { name: 'Create invoice' }))
    expect(
      await screen.findByText('Look up the patient by MRN first.'),
    ).toBeInTheDocument()
    expect(createInvoice).not.toHaveBeenCalled()
  })

  it('refuses to create with a link but no line items', async () => {
    const user = await lookup()
    await user.click(screen.getByLabelText(/Encounter —/))
    const form = screen.getByRole('form', { name: 'Create an invoice' })
    await user.click(within(form).getByRole('button', { name: 'Create invoice' }))
    expect(
      await screen.findByText('Add at least one line item.'),
    ).toBeInTheDocument()
    expect(createInvoice).not.toHaveBeenCalled()
  })

  it('validates quantity before adding a line', async () => {
    const user = await lookup()
    await user.selectOptions(screen.getByLabelText('Service'), '3')
    const quantity = screen.getByLabelText('Quantity')
    await user.clear(quantity)
    await user.type(quantity, '0')
    await user.click(screen.getByRole('button', { name: 'Add line' }))
    expect(
      await screen.findByText('Quantity must be a whole number of at least 1.'),
    ).toBeInTheDocument()
  })

  it('submits a fixed-amount discount', async () => {
    const user = await lookup()
    vi.mocked(createInvoice).mockResolvedValue(
      invoiceRow({ discount_total: '100.00', total: '1400.00' }),
    )
    await user.click(screen.getByLabelText(/Encounter —/))
    await user.selectOptions(screen.getByLabelText('Service'), '3')
    await user.click(screen.getByRole('button', { name: 'Add line' }))
    await user.click(screen.getByLabelText('Apply a discount'))
    await user.selectOptions(screen.getByLabelText('Discount type'), 'fixed')
    await user.type(screen.getByLabelText('Discount value'), '100')
    await user.type(screen.getByLabelText('Discount reason'), 'Hardship')
    await user.click(screen.getByRole('button', { name: 'Create invoice' }))
    await waitFor(() =>
      expect(createInvoice).toHaveBeenCalledWith(
        expect.objectContaining({
          discount: { type: 'fixed', value: '100', reason: 'Hardship' },
        }),
      ),
    )
  })

  it('Admin discount guidance omits the Billing 10% cap', async () => {
    currentUser = { ...billingUser, id: 1, username: 'admin1', role: 'admin' }
    const user = await lookup()
    await user.click(screen.getByLabelText('Apply a discount'))
    expect(
      screen.getByText(/discount reason is always required/i),
    ).toBeInTheDocument()
    expect(
      screen.queryByText(/up to 10% of the subtotal/),
    ).not.toBeInTheDocument()
  })
})

describe('InvoicesPage gaps — list states', () => {
  it('shows the empty state', async () => {
    renderPage()
    expect(await screen.findByText('No invoices yet.')).toBeInTheDocument()
  })

  it('shows the backend list error verbatim', async () => {
    vi.mocked(listInvoices).mockRejectedValue(
      new ApiError(500, 'Could not load invoices.'),
    )
    renderPage()
    expect(
      await screen.findByText('Could not load invoices.'),
    ).toBeInTheDocument()
  })
})
