# Final-Report Alignment Checklist (VR-09)

Use against the college report draft. Owner inputs still needed:
report draft location, Master Plan sections 19–23, viva date.

- [ ] Title, student, roll number, institution, session correct
- [ ] Abstract matches shipped scope M1–M10 + M11 verification
- [ ] Modules listed: Auth/RBAC, Hospital Setup, Patient
      Registration, Appointments, Encounters, Laboratory,
      Prescription, Billing, Online Payments, Dashboard/Reports
- [ ] Seven roles named exactly; no Department Manager/Auditor
- [ ] Money visibility Billing/Admin only stated
- [ ] Online payments described as sandbox/fake gateway v1, PKR,
      no real settlement claimed
- [ ] Stack: React/TypeScript/Vite, Django/DRF, PostgreSQL,
      SQLite dev/E2E, Playwright
- [ ] Test counts current (backend 704, frontend 510, E2E 15 at
      M11 release, rechecked T06) and CI described honestly
- [ ] Screenshots from seeded synthetic data only, no real patients
- [ ] Known limits chapter mirrors docs/known-limits.md
- [ ] Deployment chapter: local runbook now; Vercel only after
      T07 evidence, never claim live URL before it verifies
- [ ] Diagrams match architecture.md / data-model.md
- [ ] References cited; no copied text
- [ ] Viva demo script: seed, 7 role logins, full journey,
      report + CSV, refund approval, lockout
