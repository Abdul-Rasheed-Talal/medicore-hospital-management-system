# MediCore Known Limits (disclosed, VR-12)

Academic prototype, synthetic data only. Not a certified clinical
system, not production hospital software, not legally compliant
medical-record service without further validation and review.

- Single hospital organisation; no multi-tenancy.
- Online payments v1 run a sandbox/fake gateway by default; no real
  money settlement. PKR only, no patient fee, dispute flag only.
- Reports export CSV only (download, audit-logged); no PDF export,
  no chart library (CSS bars by design).
- Department filter uses integer department id (no UUID).
- Some report dates use documented proxies (e.g. failed payment by
  last update); outstanding/invoice status are current snapshots
  with an as-of time, not historical reconstructions.
- Phone search/duplicate checks match Pakistani local (03xx) and
  international (+923xx) forms of the same number; other formats
  are matched as stored. Setup lists fetch every page.
- SQLite (dev/E2E/demo fallback) has concurrency limits; Postgres
  is the production database. Postgres fresh-install and
  pg_dump/restore drills were executed 2026-12-29 on real
  PostgreSQL 16.2 (embedded, synthetic data; not Docker Compose)
  — see verification-report.md.
- Invoices form/tables are responsive at phone width (fixed
  2027-01-01 close-out: wrapping rows, scrollable tables).
- npm audit could not run in the verification VM (policy-blocked);
  pip-audit ran and Django/DRF were upgraded (T04).
- Hosted demo (M11-T07): Vercel serverless + Neon code is in the
  repo (spike), synthetic data only, Hobby tier; live deployment
  still needs the owner's Neon/Vercel environment values, and the
  fallback gate applies before any viva depends on the URL. Cold
  starts are expected on serverless; local runbook stays backup.
- National-ID encryption keys must be backed up with the database
  backup pairing; losing them makes stored CNICs unreadable.
