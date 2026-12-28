# Implementation Plan: Verification and Release (011) — Module M11

**Branch**: `m11-t02-plan` (plan/tasks) | **Date**: 2026-12-28 |
**Spec**: [spec.md](./spec.md) (APPROVED 2026-12-27, VR-01–VR-12)

**Status**: Plan/tasks for M11-T03–T06 plus deployment (below).
Baselines at M11-T02 (main `cbc9c0c`, PR #61 merged, post-merge
main CI #127 all 4 green, fork synced): backend 699, frontend 510,
E2E 15. No task may regress these suites.

## Owner override 2026-12-27: Vercel deployment (supersedes VR-02)

After M11 completion the system is deployed on **Vercel for both
frontend and Django backend** (owner decision 2026-12-27, over the
recommended split-host route). This supersedes VR-02 local/lab-only
and FR-013, and answers OQ-011-1: a hosted URL will exist by owner
choice. Consequences locked into this plan:

- Spec 011 VR-02/FR-013 are read as superseded; T06 review records
  the override in spec + deployment guide. No silent expansion:
  deployment is its own task (T07) with a spike gate (below).
- Hosted demo exposes **synthetic seed data only**. Demo passwords
  still never enter the repo; live demo credentials are run-sheet
  material, rotated after viva. No real patient data, ever.
- Postgres is hosted (Neon free tier is the default candidate);
  Vercel has no database. CNIC keys live only in Vercel/Neon env.
- If the spike proves Vercel-Django fragile, evidence goes to the
  owner with a fallback recommendation (split host) **before** any
  viva depends on the URL. Owner decides; plan does not silently
  switch hosts.

## Summary

M11 verifies M1–M10 as one product against test-strategy §7,
packages it (seed, drills, docs, known limits), tags
`M11-v1.0.0` + `v1.0.0`, then deploys to Vercel. Only new code:
`seed_demo_data`, Playwright CI config, deployment config, and
Critical/High fixes. Everything else is evidence.

## Release gate mapping (test-strategy §7 → checks)

| Gate | Check | Task | Evidence |
|---|---|---|---|
| 1 P0 scenarios | Full backend/frontend/E2E suites on release commit in CI | T06 | CI run link + counts |
| 2 No open Critical security/privacy/integrity | VR-05 security pass; severity per §7 | T04 | Verification report |
| 3 Permission tests per feature | Backend suite permission tests green; seed role-scope walk | T03/T06 | Suite counts + drill notes |
| 4 Migrations from fresh | Fresh-install drill, empty Postgres | T03 | Drill record |
| 5 Documented setup/demo works clean | Fresh-install drill from docs only | T03 | Drill record; doc fixes |
| 6 Backup/restore demonstrated | pg_dump → scratch restore → sign-in | T03 | Drill record + key-pairing note |
| 7 Known limits documented | VR-12 page in README + alignment | T05 | Published list |

## Seed design (VR-03, T03)

- Management command `seed_demo_data` in accounts app (or core app
  if accounts imports cycle): creates exactly 7 role users,
  hospital setup (departments/doctors), synthetic patients, and one
  complete journey registration → appointment → encounter → lab →
  prescription → invoice → payment → dashboard-visible records.
- Dates relative to run day (Asia/Karachi rendering) so dashboards
  are non-empty whenever demo/viva runs.
- Idempotent/refuses non-empty DB: check sentinel (existing users
  or patients) and exit with clear message; `--volume N` flag adds
  1–2k synthetic patients/appointments for VR-06, same refusal rule.
- Passwords: read from env/argument at runtime, printed once to
  operator, never committed, never defaulted in code. Tests assert
  refusal, role count, journey completeness, money visibility
  Billing/Admin only on seeded data.

## Drills (T03)

- Fresh-install: clean checkout, empty Postgres (docker-compose),
  documented steps only; every undocumented step found is fixed in
  docs in same PR.
- Backup/restore: seed → pg_dump → restore scratch DB → migrate
  check → sign-in → seeded records visible; record national-id
  key pairing (restore without same keys = unreadable CNICs).

## Security / performance / a11y (T04)

- VR-05: `check --deploy` prod settings; secrets scan repo+history;
  pip/npm audit; login lockout re-verify (5 failures); error
  response inspection; prod hardening engagement. Critical/High
  fixed + re-checked; Medium/Low → known limits.
- VR-06: `--volume` dataset on Postgres; time dashboard, report,
  patient search, invoice list vs 2s NFR-05; record dataset,
  database, times, pass/fail plainly. No load suite.
- VR-07: manual keyboard/focus/labels/contrast walk; phone-width
  screenshots dashboard/reports/patient/invoice (shared with T05
  manual). Critical blockers fixed only.

## Docs + Playwright (T05)

- README rewrite (M1–M11 truth, setup Postgres+seed, screenshots,
  known-limits link, prototype/synthetic note), per-role manual
  (7 roles, admin folded in), VR-12 known limits, VR-09 alignment
  checklist (needs owner report draft + §§19–23 disposition; if
  unavailable, checklist vs Master Plan+specs, gap recorded).
- Playwright: `retries: process.env.CI ? 2 : 0`, trace + HTML
  report artifact on failure. Workflow-file change via browser
  route; config change in PR.

## Review + dual tag (T06)

- Review vs Spec 011 FR/SC + gate table above; converge docs;
  record VR-02 override. Tag `M11-v1.0.0` + `v1.0.0` same merge
  commit only after post-merge main CI green + fork synced.
  Release notes = verification evidence summary.

## Deployment spike + deploy (T07, after T06 tag)

Spike first, time-boxed, evidence recorded before committing:

1. **Vercel Python serverless Django**: `api/index.py` WSGI entry,
   `vercel.json` rewrites `/api/*` to function, frontend Vite build
   static. Verify Django 5.1 + DRF + psycopg binary wheels install
   in Vercel build; function size limits.
2. **Postgres**: Neon free project; pooled `DATABASE_URL`
   (serverless = many short connections; use Neon pooler endpoint,
   `CONN_MAX_AGE=0`). Migrations + `seed_demo_data` run from
   operator machine against Neon, never as web endpoint.
3. **Env/secrets**: `SECRET_KEY`, `NATIONAL_ID_*`,
   `ALLOWED_HOSTS=.vercel.app`, CSRF trusted origins, frontend API
   base URL — Vercel env only, `.env.example` names only.
4. **Static/media**: Django admin static via WhiteNoise or Vercel
   static route (spike decides, measure); no user media uploads in
   scope — confirm none required by M1–M10 flows.
5. **Cold start / function limits**: measure cold + warm latency
   dashboard/login/report; Hobby function duration/memory limits vs
   report queries on seed volume; session/CSRF cookies cross-origin
   if frontend/backend split domains (prefer same Vercel project,
   same origin).
6. **Fallback evidence gate**: if cold start >~5s regularly,
   function timeouts on reports, or connection exhaustion —
   record numbers, recommend split host (Vercel frontend + free
   backend host + Neon) to owner, wait for decision. Viva demo
   must also keep local runbook as backup regardless.

Deploy acceptance: live URL, 7 role logins on synthetic seed,
full journey walk, money Billing/Admin only, HTTPS, prod settings
engaged (`check --deploy` against live env shape), deployment
guide updated with exact steps + rollback (redeploy previous).

## Risks

- Vercel Hobby terms/limits for a college demo: acceptable,
  synthetic data, no commercial use; record in known limits.
- Neon free tier sleep/branch limits: cold DB wake adds latency;
  measure in spike, disclose.
- Demo credentials on public URL: synthetic only, rotate after
  viva, rate-limit/lockout already in Spec 002.
