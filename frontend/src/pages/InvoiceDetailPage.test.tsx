import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import InvoiceDetailPage from '@/pages/InvoiceDetailPage'
import { ApiError } from '@/lib/api'
import {
  createPayment,
  getInvoice,
  karachiToday,
  refundInvoice,
  voidInvoice,
  type Invoice,
} from '@/lib/billing'
import type { SessionUser } from '@/context/AuthContext'

vi.mock('@/lib/onlinePayments', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/onlinePayments')>()
  return { ...original, listOnlinePayments: vi.fn(async () => ({ count: 0, next: null, previous: null, results: [] })), initiateOnlinePayment: vi.fn(), simulateOnlinePayment: vi.fn(), refundOnlinePayment: vi.fn() }
})

vi.mock('@/lib/billing', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/billing')>()
  return {
    ...original,
    getInvoice: vi.fn(),
    createPayment: vi.fn(),
    voidInvoice: vi.fn(),
    refundInvoice: vi.fn(),
  }
})

const billingUser: SessionUser = {
  id: 7,
  username: 'billing1',
  first_name: 'Billing',
  last_name: '',
  role: 'billing',
  must_change_password: false,
}
const adminUser: SessionUser = {
  ...billingUser,
  id: 1,
  username: 'admin1',
  role: 'admin',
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

const INVOICE_ID = '99999999-9999-9999-9999-999999999999'

function daysAgo(days: number): string {
  const date = new Date(`${karachiToday()}T00:00:00Z`)
  date.setUTCDate(date.getUTCDate() - days)
  return date.toISOString().slice(0, 10)
}

function invoiceDetail(overrides: Partial<Invoice> = {}): Invoice {
  return {
    id: INVOICE_ID,
    invoice_number: 'INV-2026-000001',
    patient: {
      id: '11111111-1111-1111-1111-111111111111',
      mrn: 'MC-2026-000001',
      full_name: 'Ahmed Raza',
    },
    appointment: null,
    encounter: {
      id: 'cccccccc-cccc-cccc-cccc-cccccccccccc',
      date: karachiToday(),
      status: 'Finalized',
    },
    status: 'Partially paid',
    currency: 'PKR',
    subtotal: '1500.00',
    discount_type: null,
    discount_value: null,
    discount_total: '0.00',
    discount_reason: '',
    discount_authorised_by: null,
    tax_total: '0.00',
    total: '1500.00',
    amount_paid: '500.00',
    balance: '1000.00',
    lines: [
      {
        id: 'line-1',
        service: 3,
        service_code: 'CONS-GEN',
        description: 'General Consultation',
        quantity: 1,
        unit_price: '1500.00',
        line_total: '1500.00',
      },
    ],
    payments: [
      {
        id: 'pay-1',
        invoice: INVOICE_ID,
        invoice_number: 'INV-2026-000001',
        amount: '500.00',
        currency: 'PKR',
        method: 'Cash',
        reference: '',
        date: karachiToday(),
        backdate_reason: '',
        receipt_reference: 'RCPT-2026-000001',
        recorded_by: 'billing1',
        recorded_at: new Date(Date.now() - 3600_000).toISOString(),
      },
    ],
    refund: null,
    created_by: 'billing1',
    created_at: new Date(Date.now() - 7200_000).toISOString(),
    updated_at: new Date(Date.now() - 3600_000).toISOString(),
    voided_by: null,
    voided_at: null,
    void_reason: '',
    history: [
      {
        action: 'invoice.create',
        actor: 'billing1',
        timestamp: new Date(Date.now() - 7200_000).toISOString(),
      },
      {
        action: 'payment.create',
        actor: 'billing1',
        timestamp: new Date(Date.now() - 3600_000).toISOString(),
      },
    ],
    ...overrides,
  }
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={[`/invoices/${INVOICE_ID}`]}>
      <Routes>
        <Route path="/invoices/:id" element={<InvoiceDetailPage />} />
      </Routes>
    </MemoryRouter>,
  )
}

beforeEach(() => {
  vi.mocked(getInvoice).mockReset()
  vi.mocked(createPayment).mockReset()
  vi.mocked(voidInvoice).mockReset()
  vi.mocked(refundInvoice).mockReset()
  vi.mocked(getInvoice).mockResolvedValue(invoiceDetail())
  currentUser = billingUser
})

describe('InvoiceDetailPage — role gate', () => {
  it.each(['doctor', 'receptionist', 'nurse', 'lab_technician', 'pharmacist'])(
    'shows no access and makes no billing call for %s',
    async (role) => {
      currentUser = { ...billingUser, role }
      renderPage()
      expect(
        screen.getByText('Your role has no billing access in v1.'),
      ).toBeInTheDocument()
      await waitFor(() => expect(getInvoice).not.toHaveBeenCalled())
    },
  )
})

describe('InvoiceDetailPage — detail', () => {
  it('shows lines, totals, balance, payments and history', async () => {
    renderPage()
    expect(
      await screen.findByRole('heading', { name: 'INV-2026-000001' }),
    ).toBeInTheDocument()
    expect(screen.getByText(/CONS-GEN — General Consultation/)).toBeInTheDocument()
    expect(screen.getByText('RCPT-2026-000001')).toBeInTheDocument()
    expect(screen.getByText(/Invoice created/)).toBeInTheDocument()
    expect(screen.getByText(/Payment recorded/)).toBeInTheDocument()
    expect(screen.getAllByText('PKR 1,000.00').length).toBeGreaterThan(0)
  })

  it('receipt view shows invoice, lines, payments and balance (B-02)', async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByRole('heading', { name: 'INV-2026-000001' })
    await user.click(screen.getByRole('button', { name: 'View receipt' }))
    const receipt = screen.getByRole('region', { name: 'Receipt' })
    expect(within(receipt).getByText(/MediCore receipt/)).toBeInTheDocument()
    expect(
      within(receipt).getByText(/Invoice INV-2026-000001/),
    ).toBeInTheDocument()
    expect(
      within(receipt).getByText('RCPT-2026-000001'),
    ).toBeInTheDocument()
    expect(
      within(receipt).getByText(/Outstanding balance: PKR 1,000\.00/),
    ).toBeInTheDocument()
    expect(
      within(receipt).getByRole('button', { name: 'Print receipt' }),
    ).toBeInTheDocument()
  })
})

describe('InvoiceDetailPage — record payment (US2)', () => {
  it('records the remaining balance and shows the receipt reference', async () => {
    const user = userEvent.setup()
    vi.mocked(createPayment).mockResolvedValue({
      id: 'pay-2',
      invoice: INVOICE_ID,
      invoice_number: 'INV-2026-000001',
      amount: '1000.00',
      currency: 'PKR',
      method: 'Cash',
      reference: '',
      date: karachiToday(),
      backdate_reason: '',
      receipt_reference: 'RCPT-2026-000002',
      recorded_by: 'billing1',
      recorded_at: new Date().toISOString(),
    })
    vi.mocked(getInvoice)
      .mockResolvedValueOnce(invoiceDetail())
      .mockResolvedValue(
        invoiceDetail({
          status: 'Paid',
          amount_paid: '1500.00',
          balance: '0.00',
        }),
      )
    renderPage()
    await screen.findByRole('heading', { name: 'INV-2026-000001' })
    // Amount prefills with the outstanding balance.
    await waitFor(() =>
      expect(screen.getByLabelText(/Amount \(PKR\)/)).toHaveValue('1000.00'),
    )
    await user.click(screen.getByRole('button', { name: 'Record payment' }))
    await waitFor(() =>
      expect(createPayment).toHaveBeenCalledWith(
        expect.objectContaining({
          invoice: INVOICE_ID,
          amount: '1000.00',
          method: 'Cash',
          date: karachiToday(),
        }),
      ),
    )
    expect(
      await screen.findByText(/receipt RCPT-2026-000002/),
    ).toBeInTheDocument()
  })

  it('asks for a backdate reason when the date is before today (B-10)', async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByRole('heading', { name: 'INV-2026-000001' })
    expect(screen.queryByLabelText(/Backdate reason/)).not.toBeInTheDocument()
    await user.clear(screen.getByLabelText(/Payment date/))
    await user.type(screen.getByLabelText(/Payment date/), daysAgo(2))
    expect(await screen.findByLabelText(/Backdate reason/)).toBeInTheDocument()
  })

  it('surfaces backend payment field errors verbatim', async () => {
    const user = userEvent.setup()
    vi.mocked(createPayment).mockRejectedValue(
      new ApiError(400, 'amount: too much', {
        amount: ['Payment exceeds the outstanding balance of 1000.00.'],
      }),
    )
    renderPage()
    await screen.findByRole('heading', { name: 'INV-2026-000001' })
    await waitFor(() =>
      expect(screen.getByLabelText(/Amount \(PKR\)/)).toHaveValue('1000.00'),
    )
    await user.clear(screen.getByLabelText(/Amount \(PKR\)/))
    await user.type(screen.getByLabelText(/Amount \(PKR\)/), '2000.00')
    await user.click(screen.getByRole('button', { name: 'Record payment' }))
    expect(
      await screen.findByText(
        'Payment exceeds the outstanding balance of 1000.00.',
      ),
    ).toBeInTheDocument()
  })

  it('typed edits survive a same-record refetch (form-sync)', async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByRole('heading', { name: 'INV-2026-000001' })
    await waitFor(() =>
      expect(screen.getByLabelText(/Amount \(PKR\)/)).toHaveValue('1000.00'),
    )
    await user.clear(screen.getByLabelText(/Amount \(PKR\)/))
    await user.type(screen.getByLabelText(/Amount \(PKR\)/), '250.00')
    // Refetch returns the same invoice with a changed balance; the
    // typed amount must not be wiped.
    vi.mocked(getInvoice).mockResolvedValue(
      invoiceDetail({ balance: '750.00', amount_paid: '750.00' }),
    )
    await user.click(screen.getByRole('button', { name: 'Refresh' }))
    await waitFor(() => expect(getInvoice).toHaveBeenCalledTimes(2))
    expect(screen.getByLabelText(/Amount \(PKR\)/)).toHaveValue('250.00')
  })
})

describe('InvoiceDetailPage — void and refund (US4)', () => {
  it('voids an Unpaid invoice only with a reason', async () => {
    const user = userEvent.setup()
    vi.mocked(getInvoice).mockResolvedValue(
      invoiceDetail({
        status: 'Unpaid',
        amount_paid: '0.00',
        balance: '1500.00',
        payments: [],
      }),
    )
    vi.mocked(voidInvoice).mockResolvedValue(
      invoiceDetail({ status: 'Voided', payments: [] }),
    )
    renderPage()
    await screen.findByRole('heading', { name: 'INV-2026-000001' })
    const form = screen.getByRole('form', { name: 'Void invoice' })
    await user.click(within(form).getByRole('button', { name: 'Void invoice' }))
    expect(
      await screen.findByText('A reason is required to void an invoice.'),
    ).toBeInTheDocument()
    expect(voidInvoice).not.toHaveBeenCalled()
    await user.type(screen.getByLabelText(/Void reason/), 'Wrong patient')
    await user.click(within(form).getByRole('button', { name: 'Void invoice' }))
    await waitFor(() =>
      expect(voidInvoice).toHaveBeenCalledWith(INVOICE_ID, 'Wrong patient'),
    )
    expect(await screen.findByText(/Invoice voided/)).toBeInTheDocument()
  })

  it('hides refund controls from Billing on a Paid invoice (B-07)', async () => {
    vi.mocked(getInvoice).mockResolvedValue(
      invoiceDetail({ status: 'Paid', amount_paid: '1500.00', balance: '0.00' }),
    )
    renderPage()
    await screen.findByRole('heading', { name: 'INV-2026-000001' })
    expect(
      screen.queryByRole('form', { name: 'Refund invoice' }),
    ).not.toBeInTheDocument()
    expect(
      screen.queryByRole('form', { name: 'Record a payment' }),
    ).not.toBeInTheDocument()
  })

  it('Admin refunds a Paid invoice in full with reference and reason', async () => {
    const user = userEvent.setup()
    currentUser = adminUser
    vi.mocked(getInvoice).mockResolvedValue(
      invoiceDetail({ status: 'Paid', amount_paid: '1500.00', balance: '0.00' }),
    )
    vi.mocked(refundInvoice).mockResolvedValue(
      invoiceDetail({ status: 'Refunded', balance: '0.00' }),
    )
    renderPage()
    await screen.findByRole('heading', { name: 'INV-2026-000001' })
    await user.type(screen.getByLabelText(/Refund reference/), 'RF-1')
    await user.type(
      screen.getByLabelText(/Refund reason/),
      'Service not provided',
    )
    await user.click(screen.getByRole('button', { name: 'Refund in full' }))
    await waitFor(() =>
      expect(refundInvoice).toHaveBeenCalledWith(INVOICE_ID, {
        method: 'Cash',
        date: karachiToday(),
        reference: 'RF-1',
        reason: 'Service not provided',
      }),
    )
    expect(
      await screen.findByText(/Invoice refunded in full/),
    ).toBeInTheDocument()
  })
})
