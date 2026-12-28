# MediCore Verification Report (M11, Spec 011)

Evidence record for the release quality gate (test-strategy §7).
Each M11 task appends its checks: command, date, outcome. Failures
are recorded plainly, never edited into passes.

## M11-T03 — Seed + drills (2026-12-28)

### seed_demo_data (VR-03)

- Implemented `backend/accounts/management/commands/seed_demo_data.py`:
  exactly 7 role users (`demo_admin`, `demo_doctor`, `demo_nurse`,
  `demo_receptionist`, `demo_lab`, `demo_pharmacist`, `demo_billing`),
  2 departments, service catalog, 3 synthetic patients, one complete
  journey (appointment → encounter → lab completed with result →
  prescription → invoice Paid → cash payment) plus upcoming
  appointment, pending lab and unpaid invoice so role queues are
  non-empty. Dates relative to run day (Asia/Karachi).
- Refuses a non-empty database (any user or patient) with a clear
  message; never duplicates or overwrites. Reset = flush/drop,
  migrate, re-run.
- Password from `MEDICORE_DEMO_PASSWORD` env or `--password`,
  policy-validated, printed once to the operator, never defaulted
  in code, never committed. No password: command refuses.
- `--volume N` adds N synthetic patients + appointments (VR-06),
  same refusal rule.
- Tests `accounts/tests/test_seed_demo_data.py`: 5 passed
  (7 roles + journey, refusal, no-password refusal, money
  Billing/Admin only on seeded dashboard, volume).

### Fresh-install drill (gate 4–5)

Environment honesty: this VM has **no Docker and no PostgreSQL**
(`docker: command not found`, no `pg_dump`/`psql`). The drill ran
the documented steps against a clean SQLite database (the documented
no-Postgres fallback); the Postgres variant below is documented but
**not yet executed** — it must run on a machine with Docker/Postgres
before T06 tag, or the gate stays open with this note.

Executed 2026-12-28 (clean file `/tmp/medicore-drill/fresh.sqlite3`):

```bash
DATABASE_URL="sqlite:////tmp/medicore-drill/fresh.sqlite3" \
  python manage.py migrate --noinput        # all migrations OK
MEDICORE_DEMO_PASSWORD=... python manage.py seed_demo_data
# Seeded: 7 role users, 2 departments, 3 patients,
# journey invoice INV-2026-000001 Paid PKR 2300.00
python manage.py seed_demo_data             # second run
# CommandError: Database is not empty ... refuses to run
```

Doc fix found by the drill: deployment-guide §4 told operators to
run `createsuperuser` before `seed_demo_data`, which would make the
seed refuse (non-empty DB). §4/§6 corrected in this PR: seed first
(it creates the demo Admin), or `create_first_admin` for a non-demo
install — not both.

Postgres variant to execute where Docker exists:

```bash
docker compose up -d db
DATABASE_URL=postgres://medicore:CHANGE_ME@localhost:5432/medicore \
  python manage.py migrate
MEDICORE_DEMO_PASSWORD=... DATABASE_URL=... python manage.py seed_demo_data
```

### Backup/restore drill (VR-10, gate 6)

Executed 2026-12-28 on the drill database (SQLite file copy =
restore-to-scratch equivalent; Postgres `pg_dump`/`pg_restore`
variant documented in deployment-guide §7, not executed here for
the same no-Postgres reason):

```bash
cp fresh.sqlite3 backup.sqlite3             # scratch restore
DATABASE_URL="sqlite:////tmp/medicore-drill/backup.sqlite3" \
  python manage.py migrate --check          # OK, no pending migrations
# sign-in demo_admin/demo_billing: login True, 7 users,
# 3 patients, 2 appointments visible; billing dashboard 200
# with seeded PKR 2300 collections visible
```

Key-pairing note: the backup does **not** include `.env` secrets.
Restore requires the same `NATIONAL_ID_ENCRYPTION_KEY` and
`NATIONAL_ID_HASH_SECRET` that encrypted/hashed the stored
national IDs; without them CNIC values are unreadable and hashes
unverifiable (deployment-guide §7). Back those secrets up
separately and securely; never rotate them casually after data
exists.
