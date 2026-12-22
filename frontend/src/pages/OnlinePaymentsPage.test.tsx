import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import OnlinePaymentsPage from '@/pages/OnlinePaymentsPage'
import OnlinePaymentsSection from '@/pages/OnlinePaymentsSection'
import { listOnlinePayments, initiateOnlinePayment, refundOnlinePayment, type OnlinePayment } from '@/lib/onlinePayments'
import type { Invoice } from '@/lib/billing'
import type { SessionUser } from '@/context/AuthContext'

vi.mock('@/lib/onlinePayments', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/onlinePayments')>()
  return { ...original, listOnlinePayments: vi.fn(), initiateOnlinePayment: vi.fn(), simulateOnlinePayment: vi.fn(), refundOnlinePayment: vi.fn() }
})
let currentUser: SessionUser | null = null
vi.mock('@/context/AuthContext', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/context/AuthContext')>()
  return { ...original, useAuth: () => ({ user: currentUser, loading: false, login: vi.fn(), logout: vi.fn(), changePassword: vi.fn() }) }
})
const user = (role: string): SessionUser => ({ id: 1, username: 'u', first_name: '', last_name: '', role, must_change_password: false } as SessionUser)
const item = (o: Partial<OnlinePayment> = {}): OnlinePayment => ({
  id: 'op1', invoice: 'inv1', invoice_number: 'INV-2026-000001', invoice_status: 'Paid',
  patient: { id: 'p1', mrn: 'MC-2026-000001', full_name: 'Ahmed Raza' }, amount: '1000.00', currency: 'PKR',
  gateway: 'Easypaisa', status: 'Paid', gateway_reference: 'EP-123', payment_link: 'https://sandbox.example/pay/EP-123',
  expires_at: new Date(Date.now() + 3600000).toISOString(), failure_reason: '', dispute_reported_at: new Date().toISOString(),
  sandbox: true, initiated_by: 'billing1', initiated_at: new Date().toISOString(), paid_at: new Date().toISOString(),
  payment: { id: 'pay1', amount: '1000.00', method: 'Easypaisa', reference: 'EP-123', date: '2026-12-22', receipt_reference: 'RCPT-2026-000002', recorded_by: null },
  history: [], created_at: new Date().toISOString(), updated_at: new Date().toISOString(), ...o,
})
const invoice = { id: 'inv1', status: 'Partially paid', balance: '1000.00' } as Invoice
const page = (results: OnlinePayment[]) => ({ count: results.length, next: null, previous: null, results })

beforeEach(() => { vi.clearAllMocks() })

describe('OnlinePaymentsPage', () => {
  it('denied role makes zero API calls', async () => {
    currentUser = user('doctor')
    render(<MemoryRouter><OnlinePaymentsPage /></MemoryRouter>)
    expect(screen.getByText(/no billing access/)).toBeInTheDocument()
    expect(listOnlinePayments).not.toHaveBeenCalled()
  })
  it('Billing sees list, no refund, no dispute badge, no fee text', async () => {
    currentUser = user('billing')
    vi.mocked(listOnlinePayments).mockResolvedValue(page([item()]))
    render(<MemoryRouter><OnlinePaymentsPage /></MemoryRouter>)
    expect(await screen.findByText('INV-2026-000001')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Refund' })).not.toBeInTheDocument()
    expect(screen.queryByText(/Dispute reported/)).not.toBeInTheDocument()
    expect(document.body.textContent).not.toMatch(/fee|settlement/i)
  })
  it('Admin sees dispute and refund requires reason', async () => {
    currentUser = user('admin')
    vi.mocked(listOnlinePayments).mockResolvedValue(page([item()]))
    vi.mocked(refundOnlinePayment).mockResolvedValue(item({ status: 'Refunded' }))
    render(<MemoryRouter><OnlinePaymentsPage /></MemoryRouter>)
    expect(await screen.findByText(/Dispute reported/)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Refund' }))
    await userEvent.click(screen.getByRole('button', { name: 'Refund in full' }))
    expect(screen.getByText(/reason is required/)).toBeInTheDocument()
    await userEvent.type(screen.getByLabelText(/Refund reason/), 'Patient request')
    await userEvent.click(screen.getByRole('button', { name: 'Refund in full' }))
    expect(refundOnlinePayment).toHaveBeenCalledWith('op1', { reason: 'Patient request' })
  })
})

describe('OnlinePaymentsSection', () => {
  it('validates over-balance and gateway required', async () => {
    vi.mocked(listOnlinePayments).mockResolvedValue(page([]))
    render(<OnlinePaymentsSection invoice={invoice} onChanged={vi.fn()} />)
    const amount = await screen.findByLabelText(/Online amount/)
    await userEvent.clear(amount); await userEvent.type(amount, '2000')
    await userEvent.click(screen.getByRole('button', { name: 'Create payment link' }))
    expect(screen.getByText(/cannot exceed/)).toBeInTheDocument()
    expect(screen.getByText(/Choose a gateway/)).toBeInTheDocument()
    expect(initiateOnlinePayment).not.toHaveBeenCalled()
  })
  it('shows active link, expiry, sandbox controls and receipt gateway info', async () => {
    vi.mocked(listOnlinePayments).mockResolvedValue(page([
      item({ id: 'a', status: 'Initiated', payment: null, dispute_reported_at: null }),
      item({ id: 'b', status: 'Paid' }),
    ]))
    render(<OnlinePaymentsSection invoice={invoice} onChanged={vi.fn()} />)
    expect(await screen.findByText(/Active payment link/)).toBeInTheDocument()
    expect(screen.getByText(/Expires in/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Sandbox: simulate success/ })).toBeInTheDocument()
    expect(screen.getByText(/RCPT-2026-000002/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Re-issue link' })).toBeInTheDocument()
  })
  it('hides simulate when not sandbox', async () => {
    vi.mocked(listOnlinePayments).mockResolvedValue(page([item({ status: 'Initiated', sandbox: false, payment: null })]))
    render(<OnlinePaymentsSection invoice={invoice} onChanged={vi.fn()} />)
    expect(await screen.findByText(/Active payment link/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Sandbox/ })).not.toBeInTheDocument()
  })
})
