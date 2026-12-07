"""Encounters review (Spec 005, M5-T06): verify the spec against
what T03/T04/T05 built, and close the gaps the review turned up.

The T03 suite (50 tests) covers US1–US3, FR-011/FR-012/FR-020–FR-024
and SC-001–SC-006; the T05 suite (19 tests) closed the merge /
archive / permission gaps. This file probes the items the earlier
suites never asserted:

- Permissions table, Receptionist detail: the list was verified
  schedule-only, but a Receptionist GET of one encounter was never
  asserted — the schedule serializer must apply to detail too (E-12).
- Spec edge case: an appointment marked No-show after an encounter
  started leaves the encounter linked and unaffected (the Cancelled
  variant was covered in T05; No-show is the same rule, other
  terminal path).
- The 2026-12-05 post-merge red main: one-off SQLite "database is
  locked" 500 on POST /api/patients/ in the encounters E2E setup.
  The re-run went green, but the review checked the presumed cause
  and found it wrong — Playwright already runs with ``workers: 1``
  (see frontend/playwright.config.ts), so parallel workers did NOT
  cause it. What the dev/E2E SQLite database actually does is wait
  only 5s for a write lock (Python sqlite3 default; Django sets no
  OPTIONS) before raising. The durable fix is a 30s busy timeout in
  the dev settings (see medicore/settings/dev.py): a transient lock
  — the threaded dev server serving overlapping requests against
  single-writer SQLite — waits instead of 500ing. The behavioural
  test uses a temporary file database, because pytest's shared-cache
  in-memory test DB returns SQLITE_LOCKED immediately on a lock
  conflict (the busy timeout never applies there); the E2E dev
  server uses a file database, where the conflict is SQLITE_BUSY
  and the timeout applies.

Time discipline (M4-T06 lessons): no hard-coded calendar date is
ever used — encounter datetimes are now or past, derived from the
clock.

Run with: backend/.venv/bin/python -m pytest encounters/tests/test_m5_t06_review.py
"""

import sqlite3
import threading
import time

import pytest
from django.core.management import call_command
from django.db import connection
from django.utils import timezone

from encounters.tests.test_m5_t03_encounters import (
    DIAGNOSIS_TEXT,
    NOTE_TEXT,
    _arrived_appointment,
    _doctor_client,
    _finalise_ready,
    _setup,
    _start_ok,
    receptionist_client,
)


@pytest.fixture(autouse=True)
def _seed_role_groups():
    """Groups must exist before assign_role can sync membership."""
    call_command("seed_roles")


# --- Permissions table: Receptionist detail -----------------------------------


@pytest.mark.django_db
def test_receptionist_detail_sees_schedule_context_only():
    """E-12 / permissions table: a Receptionist reading ONE
    encounter gets the schedule representation — patient identity,
    appointment, clinician, date/time, status — and no clinical
    content of any kind. The list was covered in T03; detail was
    never asserted, and the serializer choice is per-action."""
    setup = _setup()
    doctor = _doctor_client(setup)
    enc = _start_ok(doctor, setup["patient"]["id"], walk_in=True)
    _finalise_ready(doctor, enc["id"])
    receptionist = receptionist_client()
    resp = receptionist.get(f"/api/encounters/{enc['id']}/")
    assert resp.status_code == 200, resp.content
    detail = resp.json()
    assert detail["status"] == "Finalized"
    assert detail["patient"]["mrn"] == setup["patient"]["mrn"]
    for forbidden in ("reason_for_visit", "notes", "diagnoses", "corrections"):
        assert forbidden not in detail, forbidden


# --- Spec edge case: appointment No-show after start ---------------------------


@pytest.mark.django_db
def test_arrived_appointment_cannot_be_marked_no_show():
    """Spec 005 edge case, No-show half: an appointment marked
    No-show after an encounter started. PROBE VERDICT — this is
    unreachable by design: the Spec 004 transition table allows
    No-show only from Scheduled, and an encounter starts only from
    an Arrived appointment. An Arrived appointment can move only to
    Completed or Cancelled (the Cancelled variant was covered in
    T05), so no encounter can ever be orphaned by a No-show. This
    test locks in that refusal instead of the unreachable scenario.
    """
    setup = _setup()
    appt = _arrived_appointment(setup)
    doctor = _doctor_client(setup)
    enc = _start_ok(doctor, setup["patient"]["id"], appointment_id=appt["id"])
    receptionist = receptionist_client()
    resp = receptionist.post(
        f"/api/appointments/{appt['id']}/no-show/",
        {"reason": "Patient never arrived for the visit."},
        content_type="application/json",
    )
    assert resp.status_code == 400, resp.content
    assert "Cannot move an appointment from Arrived to No-show" in resp.content.decode()
    detail = doctor.get(f"/api/encounters/{enc['id']}/").json()
    assert detail["status"] == "Draft"
    assert detail["appointment"]["id"] == appt["id"]
    assert detail["appointment"]["status"] == "Arrived"


# --- SQLite busy timeout (2026-12-05 red main) ---------------------------------


@pytest.mark.django_db
def test_dev_sqlite_busy_timeout_is_30_seconds():
    """M5-T06: the dev/E2E SQLite connection waits 30s for a write
    lock (medicore/settings/dev.py), not the 5s Python default.
    Direct check of the effective setting on Django's connection."""
    with connection.cursor() as cursor:
        cursor.execute("PRAGMA busy_timeout")
        assert cursor.fetchone()[0] == 30000


@pytest.mark.django_db  # only so the module's autouse seed fixture can run; the test itself uses raw sqlite3 on a temp file
def test_write_waits_out_a_transient_lock(tmp_path):
    """M5-T06: a write blocked by a held SQLite write lock for 6s
    succeeds — it waits out the lock instead of raising "database
    is locked" at 5s, which is what the 2026-12-05 main CI run hit.

    PROBE: without the dev-settings timeout this fails — the writer
    uses the 5s default and raises OperationalError. With timeout
    30 it blocks ~6s and then succeeds.

    The test runs against a temporary FILE database, not Django's
    test connection: pytest uses a shared-cache in-memory test DB,
    and in shared-cache mode a lock conflict returns SQLITE_LOCKED
    ("database table is locked") immediately — the busy timeout
    never applies there. The E2E dev server uses a file database
    (db.sqlite3), where the same conflict is SQLITE_BUSY and the
    timeout does apply, so the file database is the faithful
    reproduction of the CI failure. The timeout value itself is read
    from the dev settings under test, so the test fails if the
    setting is ever removed.
    """
    import os

    from django.conf import settings as django_settings

    timeout = django_settings.DATABASES["default"].get("OPTIONS", {}).get(
        "timeout", 5.0
    )
    db_file = os.fspath(tmp_path / "lock_probe.sqlite3")
    setup = sqlite3.connect(db_file)
    setup.execute("CREATE TABLE probe (id INTEGER PRIMARY KEY, name TEXT)")
    setup.commit()
    setup.close()

    lock_held = threading.Event()
    done = threading.Event()

    def hold_write_lock():
        raw = sqlite3.connect(db_file)
        try:
            raw.execute("BEGIN IMMEDIATE")
            lock_held.set()
            done.wait(timeout=15)
            raw.execute("COMMIT")
        finally:
            raw.close()

    holder = threading.Thread(target=hold_write_lock, daemon=True)
    holder.start()
    assert lock_held.wait(timeout=10), "the lock holder never took the lock"
    writer = sqlite3.connect(db_file, timeout=timeout)
    try:
        started = time.monotonic()
        writer.execute("INSERT INTO probe (name) VALUES ('waited')")
        writer.commit()
        elapsed = time.monotonic() - started
    finally:
        done.set()
        holder.join(timeout=10)
        writer.close()
    # The write really did wait for the lock (not a lucky gap), and
    # it succeeded instead of failing on "database is locked".
    assert elapsed >= 5.0, f"write did not block on the lock: {elapsed:.2f}s"
    check = sqlite3.connect(db_file)
    try:
        assert check.execute("SELECT COUNT(*) FROM probe").fetchone()[0] == 1
    finally:
        check.close()
