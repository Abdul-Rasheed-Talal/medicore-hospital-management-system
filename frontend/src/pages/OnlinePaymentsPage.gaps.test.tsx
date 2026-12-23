/** M9-T05 frontend gap probes: expiry past-due, long link wrapping,
 * error states, filter combinations. */
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import OnlinePaymentsPage from '@/pages/OnlinePaymentsPage'
import OnlinePaymentsSection from '@/pages/OnlinePaymentsSection'
import { expiryLabel, listOnlinePayments, type OnlinePayment } from '@/lib/onlinePayments'
import { ApiError } from '@/lib/api'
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
  id: 'op1', invoice: 'inv1', invoice_number: 'INV-2026-000001', invoice_status: 'Unpaid',
  patient: { id: 'p1', mrn: 'MC-2026-000001', full_name: 'Ahmed Raza' }, amount: '1000.00', currency: 'PKR',
  gateway: 'Easypaisa', status: 'Initiated', gateway_reference: 'EP-' + 'X'.repeat(80),
  payment_link: 'https://sandbox.example/pay/' + 'a'.repeat(200),
  expires_at: new Date(Date.now() - 3600000).toISOString(), failure_reason: '', dispute_reported_at: null,
  sandbox: true, initiated_by: 'billing1', initiated_at: new Date().toISOString(), paid_at: null,
  payment: null, history: [], created_at: new Date().toISOString(), updated_at: new Date().toISOString(), ...o,
})
const invoice = { id: 'inv1', status: 'Unpaid', balance: '1000.00' } as Invoice
const page = (results: OnlinePayment[]) => ({ count: results.length, next: null, previous: null, results })
beforeEach(() => { vi.clearAllMocks() })

describe('expiryLabel', () => {
  it('past-due and exactly-now read Expired', () => {
    const now = new Date('2026-12-23T10:00:00Z')
    expect(expiryLabel('2026-12-23T09:59:00Z', now)).toBe('Expired')
    expect(expiryLabel('2026-12-23T10:00:00Z', now)).toBe('Expired')
    expect(expiryLabel('2026-12-23T10:30:00Z', now)).toBe('Expires in 30m')
    expect(expiryLabel('2026-12-24T10:00:00Z', now)).toBe('Expires in 24h 0m')
  })
})

describe('OnlinePaymentsSection gaps', () => {
  it('long link wraps with break-all', async () => {
    vi.mocked(listOnlinePayments).mockResolvedValue(page([item()]))
    render(<OnlinePaymentsSection invoice={invoice} onChanged={vi.fn()} />)
    const link = await screen.findByText(/sandbox\.example/)
    expect(link.className).toContain('break-all')
  })
  it('load error shows alert, form still usable', async () => {
    vi.mocked(listOnlinePayments).mockRejectedValue(new ApiError(500, 'Server error'))
    render(<OnlinePaymentsSection invoice={invoice} onChanged={vi.fn()} />)
    expect(await screen.findByRole('alert')).toHaveTextContent('Server error')
    expect(screen.getByRole('button', { name: 'Create payment link' })).toBeInTheDocument()
  })
})

describe('OnlinePaymentsPage gaps', () => {
  it('filter combination passes both params', async () => {
    currentUser = user('billing')
    vi.mocked(listOnlinePayments).mockResolvedValue(page([]))
    render(<MemoryRouter><OnlinePaymentsPage /></MemoryRouter>)
    await userEvent.selectOptions(screen.getByLabelText('Status'), 'Paid')
    await userEvent.selectOptions(screen.getByLabelText('Gateway'), 'JazzCash')
    expect(listOnlinePayments).toHaveBeenLastCalledWith({ status: 'Paid', gateway: 'JazzCash' })
  })
  it('list error shows alert', async () => {
    currentUser = user('billing')
    vi.mocked(listOnlinePayments).mockRejectedValue(new ApiError(403, 'Forbidden'))
    render(<MemoryRouter><OnlinePaymentsPage /></MemoryRouter>)
    expect(await screen.findByRole('alert')).toHaveTextContent('Forbidden')
  })
})
