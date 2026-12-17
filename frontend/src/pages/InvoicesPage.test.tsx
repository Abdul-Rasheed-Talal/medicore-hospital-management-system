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
  const original =
    await importOriginal<typeof import('@/lib/organization')>()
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

const PATIENT_ID = '11111111-1111-1111-1111-111111111111'
const ENCOUNTER_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc'
const INVOICE_ID = '99999999-9999-9999-9999-999999999999'

function invoiceRow(overrides: Partial<Invoice> = {}): Invoice {
  return {
    id: INVOICE_ID,
    invoice_number: 'INV-2026-000001',
    patient: { id: PATIENT_ID, mrn: 'MC-2026-000001', full_name: 'Ahmed Raza' },
    appointment: null,
    encounter: { id: ENCOUNTER_ID, date: karachiToday(), status: 'Finalized' },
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

beforeEach(() => {
  vi.mocked(listInvoices).mockReset()
  vi.mocked(lookupPatientByMrn).mockReset()
  vi.mocked(createInvoice).mockReset()
  vi.mocked(listAllServices).mockReset()
  vi.mocked(listInvoices).mockResolvedValue(emptyPage)
  vi.mocked(listAllServices).mockResolvedValue([service])
  currentUser = billingUser
})

describe('InvoicesPage — role gate', () => {
  it.each(['doctor', 'receptionist', 'nurse', 'lab_technician', 'pharmacist'])(
    'shows no access and makes no billing call for %s',
    async (role) => {
      currentUser = { ...billingUser, role }
      renderPage()
      expect(
        screen.getByText('Your role has no billing access in v1.'),
      ).toBeInTheDocument()
      await waitFor(() => expect(listInvoices).not.toHaveBeenCalled())
      expect(lookupPatientByMrn).not.toHaveBeenCalled()
      expect(listAllServices).not.toHaveBeenCalled()
    },
  )
})

describe('InvoicesPage — list', () => {
  it('lists invoices with number, patient, status, total and balance', async () => {
    vi.mocked(listInvoices).mockResolvedValue({
      count: 1,
      next: null,
      previous: null,
      results: [invoiceRow()],
    })
    renderPage()
    expect(
      await screen.findByRole('link', { name: 'INV-2026-000001' }),
    ).toHaveAttribute('href', `/invoices/${INVOICE_ID}`)
    expect(screen.getByText('Ahmed Raza')).toBeInTheDocument()
    expect(screen.getAllByText('PKR 1,500.00').length).toBeGreaterThan(0)
  })

  it('filters by status', async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('No invoices yet.')
    await user.selectOptions(screen.getByLabelText('Status'), 'Paid')
    await waitFor(() =>
      expect(listInvoices).toHaveBeenLastCalledWith({
        status: 'Paid',
        page: 1,
      }),
    )
  })
})

describe('InvoicesPage — create flow (US1)', () => {
  async function lookupAndPickEncounter() {
    const user = userEvent.setup()
    vi.mocked(lookupPatientByMrn).mockResolvedValue({
      patient: {
        id: PATIENT_ID,
        mrn: 'MC-2026-000001',
        full_name: 'Ahmed Raza',
      },
      appointments: [],
      encounters: [
        { id: ENCOUNTER_ID, date: karachiToday(), status: 'Finalized' },
      ],
    })
    renderPage()
    await user.type(screen.getByLabelText(/Patient MRN/), 'MC-2026-000001')
    await user.click(screen.getByRole('button', { name: 'Look up patient' }))
    expect(await screen.findByText(/Patient:/)).toBeInTheDocument()
    await user.click(screen.getByLabelText(/Encounter —/))
    return user
  }

  it('shows the backend error for an unknown MRN', async () => {
    const user = userEvent.setup()
    vi.mocked(lookupPatientByMrn).mockRejectedValue(
      new ApiError(404, 'No patient found for that MRN.'),
    )
    renderPage()
    await user.type(screen.getByLabelText(/Patient MRN/), 'MC-2026-999999')
    await user.click(screen.getByRole('button', { name: 'Look up patient' }))
    expect(
      await screen.findByText('No patient found for that MRN.'),
    ).toBeInTheDocument()
  })

  it('creates an invoice from lookup, encounter link and catalog line', async () => {
    const user = await lookupAndPickEncounter()
    vi.mocked(createInvoice).mockResolvedValue(invoiceRow())
    await user.selectOptions(screen.getByLabelText('Service'), '3')
    await user.click(screen.getByRole('button', { name: 'Add line' }))
    // Preview total from the catalog price.
    expect(screen.getByText('Total (preview)')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Create invoice' }))
    await waitFor(() =>
      expect(createInvoice).toHaveBeenCalledWith({
        patient: PATIENT_ID,
        encounter: ENCOUNTER_ID,
        lines: [{ service: 3, quantity: 1 }],
      }),
    )
    expect(await screen.findByText('Invoice created.')).toBeInTheDocument()
    expect(
      screen.getByRole('link', { name: 'Open invoice' }),
    ).toHaveAttribute('href', `/invoices/${INVOICE_ID}`)
  })

  it('shows the B-05 10% guidance to Billing and submits the discount', async () => {
    const user = await lookupAndPickEncounter()
    vi.mocked(createInvoice).mockResolvedValue(
      invoiceRow({ discount_total: '150.00', total: '1350.00' }),
    )
    await user.selectOptions(screen.getByLabelText('Service'), '3')
    await user.click(screen.getByRole('button', { name: 'Add line' }))
    await user.click(screen.getByLabelText('Apply a discount'))
    expect(
      screen.getByText(/up to 10% of the subtotal/),
    ).toBeInTheDocument()
    await user.type(screen.getByLabelText('Discount value'), '10')
    await user.type(screen.getByLabelText('Discount reason'), 'Staff family')
    await user.click(screen.getByRole('button', { name: 'Create invoice' }))
    await waitFor(() =>
      expect(createInvoice).toHaveBeenCalledWith(
        expect.objectContaining({
          discount: {
            type: 'percentage',
            value: '10',
            reason: 'Staff family',
          },
        }),
      ),
    )
  })

  it('surfaces backend discount field errors verbatim', async () => {
    const user = await lookupAndPickEncounter()
    vi.mocked(createInvoice).mockRejectedValue(
      new ApiError(400, 'discount.value: too large', {
        'discount.value': [
          'Billing may apply a discount of up to 10% of the subtotal; a larger discount needs an Admin.',
        ],
      }),
    )
    await user.selectOptions(screen.getByLabelText('Service'), '3')
    await user.click(screen.getByRole('button', { name: 'Add line' }))
    await user.click(screen.getByLabelText('Apply a discount'))
    await user.type(screen.getByLabelText('Discount value'), '20')
    await user.type(screen.getByLabelText('Discount reason'), 'x')
    await user.click(screen.getByRole('button', { name: 'Create invoice' }))
    expect(
      await screen.findByText(
        'Billing may apply a discount of up to 10% of the subtotal; a larger discount needs an Admin.',
      ),
    ).toBeInTheDocument()
  })

  it('refuses to create without a linked appointment/encounter (B-09)', async () => {
    const user = userEvent.setup()
    vi.mocked(lookupPatientByMrn).mockResolvedValue({
      patient: {
        id: PATIENT_ID,
        mrn: 'MC-2026-000001',
        full_name: 'Ahmed Raza',
      },
      appointments: [],
      encounters: [],
    })
    renderPage()
    await user.type(screen.getByLabelText(/Patient MRN/), 'MC-2026-000001')
    await user.click(screen.getByRole('button', { name: 'Look up patient' }))
    expect(
      await screen.findByText(/no appointments or encounters/),
    ).toBeInTheDocument()
    const form = screen.getByRole('form', { name: 'Create an invoice' })
    await user.click(within(form).getByRole('button', { name: 'Create invoice' }))
    expect(
      await screen.findByText(/standalone invoices are not allowed/),
    ).toBeInTheDocument()
    expect(createInvoice).not.toHaveBeenCalled()
  })
})
