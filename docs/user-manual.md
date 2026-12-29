# MediCore User Manual (per role)

Seven roles exactly: Admin, Doctor, Nurse, Receptionist, Lab
Technician, Pharmacist, Billing. Money figures are visible to
Billing and Admin only. Demo logins come from `seed_demo_data`
(`demo_admin`, `demo_doctor`, `demo_nurse`, `demo_receptionist`,
`demo_lab`, `demo_pharmacist`, `demo_billing`); the password is set
by the operator at seed time and is never printed in this manual.
Synthetic data only — never enter real patient records in a demo.

## Everyone
Sign in with username or email. If asked to change password at
first sign-in, do so before anything else; other screens stay
locked until then. Use search by patient name or MRN. Sign out on
shared machines. Five failed sign-ins lock the account 15 minutes.

## Admin (includes system administration)
Hospital setup: departments, staff accounts and roles, service
catalog. Sees all modules, dashboard and all nine reports
including money. Creates/resets staff accounts (forced password
change), approves online-payment refunds, reviews audit activity.
Admin is a staff role, not a back door: actions are audit-logged.

## Doctor
Today's appointments and encounters; open encounter, record notes
and diagnosis, order lab tests, issue prescriptions, review lab
results, complete encounter. Cannot see billing money totals.

## Nurse
Appointment queue support, patient lookup, encounter assistance,
vitals/notes where the encounter allows, lab order status. No
money figures, no staff administration.

## Receptionist
Register patients (unique MRN issued), search patients, book /
reschedule / cancel appointments, check patients in. Cannot view
clinical notes beyond queue needs or any money totals.

## Lab Technician
Lab queue: accept orders, enter results, complete tests. Results
become visible to the ordering doctor. Corrections follow the
audited correction flow, never silent overwrite. No money figures.

## Pharmacist
Prescription queue: review issued prescriptions, dispense against
them, flag unclear items back to the doctor. No money figures.

## Billing
Invoices from encounters/services, record counter payments
(cash/card/Easypaisa/JazzCash/bank transfer), online payment
status, receipts (RCPT series), refunds are Admin-approved.
Dashboard money cards and financial reports live here (and Admin).
CSV report downloads are audit-logged and contain name + MRN only,
never CNIC, phone or date of birth.

## Reports (all roles, scoped)
Appointments, registrations, encounters, lab, prescriptions
reports per role scope; invoices, payments, refunds and financial
reports Billing/Admin only. Ranges: Today / 7 days / 30 days /
custom (Asia/Karachi). Figures refresh on load or manual refresh.
