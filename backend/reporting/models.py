"""Reporting stores nothing (Spec 009, M10-T03).

Dashboards, reports and CSV exports are computed at request time
from source records (FR-004); there is no reporting model and no
migration. The export audit trace reuses ``audit.AuditEvent``
(DR-05) — the audit record is the only trace of an export.
"""
