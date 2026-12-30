# Tasks: Verification and Release (011) — Module M11

Spec: [spec.md](./spec.md) VR-01–VR-12 + owner override
2026-12-27 (Vercel both halves, supersedes VR-02; see plan.md).
Plan: [plan.md](./plan.md). Baselines: backend 699, frontend 510,
E2E 15 at main `cbc9c0c`. Every task: sync fork, branch current
upstream main, cross-fork PR, merge only all 4 CI green, verify
post-merge main CI exact merge commit, sync fork.

## M11-T01 — Spec (done 2026-12-27, PR #61, merge cbc9c0c)
## M11-T02 — Plan/tasks (done 2026-12-28, PR #62, merge 26e456a)

## M11-T03 — Seed + drills (VR-03, VR-10)
- [x] `seed_demo_data`: 7 role users, setup, synthetic patients,
      full journey, relative-to-today dates, env/arg passwords
      never committed, refuses non-empty DB, `--volume` flag
- [x] Seed tests: refusal/idempotent, role count, journey,
      money Billing/Admin only
- [x] Fresh-install drill clean env, docs-only (SQLite fallback
      executed 2026-12-28; Postgres variant executed 2026-12-29
      on PostgreSQL 16.2 — see docs/verification-report.md);
      undocumented step fixed in docs same PR
- [x] Backup/restore drill scratch → sign-in, key-pairing note
      recorded (SQLite executed; pg_dump variant documented,
      executed 2026-12-29 — verification report)
- [x] Evidence recorded (command, date, outcome) in verification
      report file

## M11-T04 — Security + performance + a11y (VR-05/06/07)
- [x] `check --deploy`, secrets scan, pip/npm audit, lockout
      re-verify, error-response inspection
- [x] Perf: volume dataset Postgres, dashboard/report/search/
      invoice timed vs 2s, pass/fail recorded
- [x] A11y/mobile manual walk + phone-width screenshots
      dashboard/reports/patient/invoice
- [x] Critical/High fixes only, re-checked; Medium/Low → limits

## M11-T05 — Docs + Playwright (VR-04/08/09/12)
- [x] README rewrite, per-role manual (admin folded in),
      known-limits page, report alignment checklist
      (owner inputs: report draft, §§19–23, viva date)
- [x] Playwright retries CI 2 + trace/HTML artifact on failure
      (workflow change via browser route)

## M11-T06 — Review + dual tag (VR-11) (done 2026-12-30)
- [x] Review vs Spec 011 FR-001–014 / SC-001–007 + gate §7 table
      (verification-report.md M11-T06, verdict PASS)
- [x] Record VR-02 override in spec + deployment guide
- [x] Tag `M11-v1.0.0` + `v1.0.0` same merge commit after main CI
      green + fork synced; release notes = evidence summary

## M11-T07 — Vercel deployment (owner override, after T06 tag)
- [ ] Spike: Vercel Python WSGI Django + Vite static same project,
      Neon pooled Postgres, env/secrets, static route, cold-start
      + function-limit measurements recorded
- [ ] Fallback gate: evidence to owner if fragile, decision before
      viva depends on URL; local runbook kept as backup
- [ ] Deploy: migrations + seed synthetic on Neon from operator
      machine, live URL, 7 role logins, journey walk, HTTPS,
      money scope verified live
- [ ] Deployment guide updated: exact steps, env names, rollback,
      credential rotation after viva
