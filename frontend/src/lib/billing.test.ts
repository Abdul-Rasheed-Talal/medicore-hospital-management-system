import { describe, expect, it, vi, beforeEach } from 'vitest'
import {
  INVOICE_STATUSES,
  PAYMENT_METHODS,
  canRefund,
  canViewBilling,
  createInvoice,
  createPayment,
  formatBillingDate,
  formatPKR,
  formatPaisa,
  getInvoice,
  karachiToday,
  listInvoices,
  lookupPatientByMrn,
  parseMoneyToPaisa,
  previewTotals,
  refundInvoice,
  voidInvoice,
  type Invoice,
} from '@/lib/billing'
import { ApiError } from '@/lib/api'

function jsonResponse(status: number, payload: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  } as Response
}

function anHourAgo(): string {
  return new Date(Date.now() - 3600_000).toISOString()
}

const invoice: Invoice = {
  id: '99999999-9999-9999-9999-999999999999',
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
  lines: [],
  payments: [],
  refund: null,
  created_by: 'billing1',
  created_at: anHourAgo(),
  updated_at: anHourAgo(),
  voided_by: null,
  voided_at: null,
  void_reason: '',
  history: [],
}

describe('billing role gates (Spec 008 permissions)', () => {
  it('allows Billing and Admin only', () => {
    expect(canViewBilling('billing')).toBe(true)
    expect(canViewBilling('admin')).toBe(true)
    expect(canViewBilling('Billing')).toBe(true)
    for (const role of [
      'doctor',
      'receptionist',
      'nurse',
      'lab_technician',
      'pharmacist',
      '',
      null,
      undefined,
    ]) {
      expect(canViewBilling(role)).toBe(false)
    }
  })

  it('allows refund for Admin only (B-07)', () => {
    expect(canRefund('admin')).toBe(true)
    expect(canRefund('billing')).toBe(false)
    expect(canRefund('doctor')).toBe(false)
    expect(canRefund(null)).toBe(false)
  })

  it('exposes the status and method enums', () => {
    expect(INVOICE_STATUSES).toEqual([
      'Unpaid',
      'Partially paid',
      'Paid',
      'Voided',
      'Refunded',
    ])
    expect(PAYMENT_METHODS).toEqual([
      'Cash',
      'Card',
      'Bank Transfer',
      'Easypaisa',
      'JazzCash',
    ])
  })
})

describe('billing money formatting (never floats)', () => {
  it('parses decimal strings to integer paisa', () => {
    expect(parseMoneyToPaisa('1500.00')).toBe(150000)
    expect(parseMoneyToPaisa('0.10')).toBe(10)
    expect(parseMoneyToPaisa('10.5')).toBe(1050)
    expect(parseMoneyToPaisa('7')).toBe(700)
    expect(parseMoneyToPaisa(' 2.25 ')).toBe(225)
    expect(parseMoneyToPaisa('1.234')).toBeNull()
    expect(parseMoneyToPaisa('-5.00')).toBeNull()
    expect(parseMoneyToPaisa('abc')).toBeNull()
    expect(parseMoneyToPaisa('')).toBeNull()
  })

  it('formats paisa with grouping', () => {
    expect(formatPaisa(150000)).toBe('1,500.00')
    expect(formatPaisa(123456789)).toBe('1,234,567.89')
    expect(formatPaisa(5)).toBe('0.05')
    expect(formatPaisa(0)).toBe('0.00')
  })

  it('formats PKR amounts from decimal strings', () => {
    expect(formatPKR('1500.00')).toBe('PKR 1,500.00')
    expect(formatPKR('0.10')).toBe('PKR 0.10')
  })

  it('previews totals exactly for float-exposing amounts', () => {
    // 0.10 + 0.20 must be exactly 0.30 (SC-001 client preview).
    const totals = previewTotals([
      { unitPrice: '0.10', quantity: 1 },
      { unitPrice: '0.20', quantity: 1 },
    ])
    expect(totals.subtotalPaisa).toBe(30)
    expect(totals.totalPaisa).toBe(30)
  })

  it('previews percentage discounts half-up like the backend', () => {
    const totals = previewTotals(
      [{ unitPrice: '999.99', quantity: 1 }],
      { type: 'percentage', value: '10' },
    )
    // 10% of 999.99 = 99.999 -> 100.00 half-up.
    expect(totals.discountPaisa).toBe(10000)
    expect(totals.totalPaisa).toBe(89999)
  })

  it('previews fixed discounts and quantities', () => {
    const totals = previewTotals(
      [{ unitPrice: '500.00', quantity: 3 }],
      { type: 'fixed', value: '150.00' },
    )
    expect(totals).toEqual({
      subtotalPaisa: 150000,
      discountPaisa: 15000,
      totalPaisa: 135000,
    })
  })
})

describe('billing dates', () => {
  it('formats a calendar date without timezone shifting', () => {
    expect(formatBillingDate(karachiToday())).toMatch(/\d{2} \w{3} \d{4}/)
    expect(formatBillingDate('not-a-date')).toBe('not-a-date')
  })

  it('derives Karachi today as YYYY-MM-DD', () => {
    expect(karachiToday()).toMatch(/^\d{4}-\d{2}-\d{2}$/)
  })
})

describe('billing API client', () => {
  const fetchMock = vi.fn()

  beforeEach(() => {
    fetchMock.mockReset()
    vi.stubGlobal('fetch', fetchMock)
  })

  it('looks up a patient by exact MRN', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(200, {
        patient: invoice.patient,
        appointments: [],
        encounters: [invoice.encounter],
      }),
    )
    const data = await lookupPatientByMrn('MC-2026-000001')
    expect(data.patient.full_name).toBe('Ahmed Raza')
    expect(fetchMock.mock.calls[0][0]).toBe(
      '/api/invoices/lookup/?mrn=MC-2026-000001',
    )
  })

  it('lists invoices with status and page filters', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(200, {
        count: 1,
        next: null,
        previous: null,
        results: [invoice],
      }),
    )
    await listInvoices({ status: 'Partially paid', page: 2 })
    const url = fetchMock.mock.calls[0][0] as string
    expect(url).toContain('/api/invoices/?')
    expect(url).toContain('status=Partially+paid')
    expect(url).toContain('page=2')
  })

  it('gets one invoice by id', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, invoice))
    const data = await getInvoice(invoice.id)
    expect(data.invoice_number).toBe('INV-2026-000001')
    expect(fetchMock.mock.calls[0][0]).toBe(`/api/invoices/${invoice.id}/`)
  })

  it('creates an invoice with link, lines and discount', async () => {
    fetchMock.mockResolvedValue(jsonResponse(201, invoice))
    await createInvoice({
      patient: invoice.patient.id,
      encounter: invoice.encounter!.id,
      lines: [{ service: 3, quantity: 2 }],
      discount: { type: 'percentage', value: '10', reason: 'Staff' },
    })
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('/api/invoices/')
    expect(init.method).toBe('POST')
    expect(JSON.parse(init.body)).toEqual({
      patient: invoice.patient.id,
      encounter: invoice.encounter!.id,
      lines: [{ service: 3, quantity: 2 }],
      discount: { type: 'percentage', value: '10', reason: 'Staff' },
    })
  })

  it('records a payment with method, reference and date', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(201, { id: 'p1', receipt_reference: 'RCPT-2026-000001' }),
    )
    await createPayment({
      invoice: invoice.id,
      amount: '500.00',
      method: 'Easypaisa',
      reference: 'EP-123',
      date: karachiToday(),
    })
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('/api/payments/')
    expect(JSON.parse(init.body).method).toBe('Easypaisa')
  })

  it('voids and refunds through the action endpoints', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, invoice))
    await voidInvoice(invoice.id, 'Created in error')
    expect(fetchMock.mock.calls[0][0]).toBe(
      `/api/invoices/${invoice.id}/void/`,
    )
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      reason: 'Created in error',
    })

    await refundInvoice(invoice.id, {
      method: 'Cash',
      reference: 'RF-1',
      reason: 'Service not provided',
    })
    expect(fetchMock.mock.calls[1][0]).toBe(
      `/api/invoices/${invoice.id}/refund/`,
    )
  })

  it('propagates backend field errors verbatim, nested flattened', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(400, {
        discount: {
          value:
            'Billing may apply a discount of up to 10% of the subtotal; a larger discount needs an Admin.',
        },
      }),
    )
    await expect(
      createInvoice({
        patient: invoice.patient.id,
        encounter: invoice.encounter!.id,
        lines: [{ service: 3, quantity: 1 }],
        discount: { type: 'percentage', value: '20', reason: 'x' },
      }),
    ).rejects.toMatchObject({
      status: 400,
      fieldErrors: {
        'discount.value': [
          'Billing may apply a discount of up to 10% of the subtotal; a larger discount needs an Admin.',
        ],
      },
    })
  })

  it('propagates the generic lookup 404', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(404, { detail: 'No patient found for that MRN.' }),
    )
    const error = await lookupPatientByMrn('MC-2026-999999').catch(
      (err: unknown) => err,
    )
    expect(error).toBeInstanceOf(ApiError)
    expect((error as ApiError).detail).toBe('No patient found for that MRN.')
  })
})
