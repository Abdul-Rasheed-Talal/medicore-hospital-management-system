/**
 * Invoice detail gap tests (Spec 008, M8-T05).
 * T04 already covers: role gate (5 denied, zero calls), detail
 * contents, receipt (B-02), record payment + prefill, backdate
 * reason prompt (B-10), backend field errors, payment form-sync
 * no-wipe, void with reason, Billing refund hidden (B-07), Admin
 * refund. This file adds: read-only Voided/Refunded/zero-total
 * Paid states, Admin refund absent on non-Paid, non-cash payment
 * reference submission + backend reference error, void/refund
 * form-sync no-wipe on Refresh, load-error state, receipt on a
 * Refunded invoice.
 */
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
const adminUser: SessionUser = { ...billingUser, id: 1, username: 'admin1', role: 'admin' }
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

const INVOICE_ID = '99999999-9999-9999-9999-999999999999'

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
    payments: [],
    refund: null,
    created_by: 'billing1',
    created_at: new Date(Date.now() - 7200_000).toISOString(),
    updated_at: new Date(Date.now() - 7200_000).toISOString(),
    voided_by: null,
    voided_at: null,
    void_reason: '',
    history: [],
    ...overrides,
  }
}

const paidPayment = {
  id: 'pay-1',
  invoice: INVOICE_ID,
  invoice_number: 'INV-2026-000001',
  amount: '1500.00',
  currency: 'PKR',
  method: 'Cash' as const,
  reference: '',
  date: karachiToday(),
  backdate_reason: '',
  receipt_reference: 'RCPT-2026-000001',
  recorded_by: 'billing1',
  recorded_at: new Date(Date.now() - 3600_000).toISOString(),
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

describe('InvoiceDetailPage gaps — read-only states', () => {
  it('Voided invoice shows reason and no action forms', async () => {
    currentUser = adminUser
    vi.mocked(getInvoice).mockResolvedValue(
      invoiceDetail({
        status: 'Voided',
        voided_by: 'billing1',
        voided_at: new Date().toISOString(),
        void_reason: 'Wrong patient',
      }),
    )
    renderPage()
    await screen.findByRole('heading', { name: 'INV-2026-000001' })
    expect(screen.getByText(/Wrong patient/)).toBeInTheDocument()
    expect(screen.queryByRole('form', { name: 'Record a payment' })).not.toBeInTheDocument()
    expect(screen.queryByRole('form', { name: 'Void invoice' })).not.toBeInTheDocument()
    expect(screen.queryByRole('form', { name: 'Refund invoice' })).not.toBeInTheDocument()
  })

  it('Refunded invoice shows refund and receipt, no action forms', async () => {
    const user = userEvent.setup()
    currentUser = adminUser
    vi.mocked(getInvoice).mockResolvedValue(
      invoiceDetail({
        status: 'Refunded',
        amount_paid: '1500.00',
        balance: '0.00',
        payments: [paidPayment],
        refund: {
          id: 'ref-1',
          amount: '1500.00',
          currency: 'PKR',
          method: 'Cash' as const,
          date: karachiToday(),
          reference: 'RF-1',
          reason: 'Service not done',
          processed_by: 'admin1',
          processed_at: new Date().toISOString(),
        },
      }),
    )
    renderPage()
    await screen.findByRole('heading', { name: 'INV-2026-000001' })
    expect(screen.getByText(/Service not done/)).toBeInTheDocument()
    expect(screen.queryByRole('form', { name: 'Record a payment' })).not.toBeInTheDocument()
    expect(screen.queryByRole('form', { name: 'Refund invoice' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'View receipt' }))
    const receipt = screen.getByRole('region', { name: 'Receipt' })
    expect(within(receipt).getByText('RCPT-2026-000001')).toBeInTheDocument()
    expect(
      within(receipt).getByText(/Outstanding balance: PKR 0\.00/),
    ).toBeInTheDocument()
  })

  it('zero-total Paid invoice offers Admin no refund form (B-11)', async () => {
    currentUser = adminUser
    vi.mocked(getInvoice).mockResolvedValue(
      invoiceDetail({
        status: 'Paid',
        subtotal: '0.00',
        total: '0.00',
        balance: '0.00',
      }),
    )
    renderPage()
    await screen.findByRole('heading', { name: 'INV-2026-000001' })
    expect(screen.queryByRole('form', { name: 'Refund invoice' })).not.toBeInTheDocument()
    expect(screen.queryByRole('form', { name: 'Record a payment' })).not.toBeInTheDocument()
    expect(screen.queryByRole('form', { name: 'Void invoice' })).not.toBeInTheDocument()
  })

  it.each(['Unpaid', 'Partially paid', 'Voided', 'Refunded'] as const)(
    'Admin sees no refund form on a %s invoice',
    async (status) => {
      currentUser = adminUser
      vi.mocked(getInvoice).mockResolvedValue(
        invoiceDetail({
          status,
          amount_paid: status === 'Unpaid' || status === 'Voided' ? '0.00' : '500.00',
          balance: status === 'Refunded' ? '0.00' : '1000.00',
          payments: status === 'Unpaid' || status === 'Voided' ? [] : [paidPayment],
        }),
      )
      renderPage()
      await screen.findByRole('heading', { name: 'INV-2026-000001' })
      expect(
        screen.queryByRole('form', { name: 'Refund invoice' }),
      ).not.toBeInTheDocument()
    },
  )

  it('shows the backend load error verbatim', async () => {
    vi.mocked(getInvoice).mockRejectedValue(
      new ApiError(404, 'No invoice found.'),
    )
    renderPage()
    expect(await screen.findByText('No invoice found.')).toBeInTheDocument()
  })
})

describe('InvoiceDetailPage gaps — payment reference (B-04)', () => {
  it('submits the transaction reference for a non-cash method', async () => {
    const user = userEvent.setup()
    vi.mocked(createPayment).mockResolvedValue({
      ...paidPayment,
      id: 'pay-2',
      amount: '1500.00',
      method: 'Easypaisa' as const,
      reference: 'EP-123',
      receipt_reference: 'RCPT-2026-000002',
    })
    renderPage()
    await screen.findByRole('heading', { name: 'INV-2026-000001' })
    await waitFor(() =>
      expect(screen.getByLabelText(/Amount \(PKR\)/)).toHaveValue('1500.00'),
    )
    await user.selectOptions(screen.getByLabelText(/Method/), 'Easypaisa')
    await user.type(screen.getByLabelText(/Transaction reference/), 'EP-123')
    await user.click(screen.getByRole('button', { name: 'Record payment' }))
    await waitFor(() =>
      expect(createPayment).toHaveBeenCalledWith(
        expect.objectContaining({ method: 'Easypaisa' as const, reference: 'EP-123' }),
      ),
    )
  })

  it('surfaces the backend reference field error verbatim', async () => {
    const user = userEvent.setup()
    vi.mocked(createPayment).mockRejectedValue(
      new ApiError(400, 'reference: required', {
        reference: ['A transaction reference is required for non-cash payments.'],
      }),
    )
    renderPage()
    await screen.findByRole('heading', { name: 'INV-2026-000001' })
    await waitFor(() =>
      expect(screen.getByLabelText(/Amount \(PKR\)/)).toHaveValue('1500.00'),
    )
    await user.selectOptions(screen.getByLabelText(/Method/), 'Card')
    await user.click(screen.getByRole('button', { name: 'Record payment' }))
    expect(
      await screen.findByText(
        'A transaction reference is required for non-cash payments.',
      ),
    ).toBeInTheDocument()
  })
})

describe('InvoiceDetailPage gaps — form-sync no-wipe', () => {
  it('typed void reason survives Refresh', async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByRole('heading', { name: 'INV-2026-000001' })
    await user.type(screen.getByLabelText(/Void reason/), 'Duplicate entry')
    await user.click(screen.getByRole('button', { name: 'Refresh' }))
    await waitFor(() => expect(getInvoice).toHaveBeenCalledTimes(2))
    expect(screen.getByLabelText(/Void reason/)).toHaveValue('Duplicate entry')
  })

  it('typed refund fields survive Refresh', async () => {
    const user = userEvent.setup()
    currentUser = adminUser
    vi.mocked(getInvoice).mockResolvedValue(
      invoiceDetail({
        status: 'Paid',
        amount_paid: '1500.00',
        balance: '0.00',
        payments: [paidPayment],
      }),
    )
    renderPage()
    await screen.findByRole('heading', { name: 'INV-2026-000001' })
    await user.type(screen.getByLabelText(/Refund reference/), 'RF-77')
    await user.type(screen.getByLabelText(/Refund reason/), 'Not provided')
    await user.click(screen.getByRole('button', { name: 'Refresh' }))
    await waitFor(() => expect(getInvoice).toHaveBeenCalledTimes(2))
    expect(screen.getByLabelText(/Refund reference/)).toHaveValue('RF-77')
    expect(screen.getByLabelText(/Refund reason/)).toHaveValue('Not provided')
  })
})
