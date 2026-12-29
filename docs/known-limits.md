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
- Phone numbers are not fully normalised; setup lists paginate
  page 1 in places.
- SQLite (dev/E2E/demo fallback) has concurrency limits; Postgres
  is the production database. Postgres fresh-install and
  pg_dump/restore drills are documented but were not executed on
  the verification VM (no Docker/Postgres) — see
  verification-report.md; gate before release tag.
- Invoices form overflows at phone width (Medium, T04 a11y pass);
  main navigation fixed, other screens checked clean at 390px.
- npm audit could not run in the verification VM (policy-blocked);
  pip-audit ran and Django/DRF were upgraded (T04).
- No hosted production deployment yet; Vercel deployment is M11-T07
  after the release tag, synthetic data only, with a fallback gate
  before any viva depends on the URL.
- National-ID encryption keys must be backed up with the database
  backup pairing; losing them makes stored CNICs unreadable.
