"""Reporting API views (Spec 009, M10-T03).

Read-only: no POST/PUT/PATCH/DELETE anywhere (405). Unknown slug
404, known slug + wrong role generic 403 with no data, unauthenticated
401 (project defaults). Exports and sensitive views are audit-logged
through ``audit.services.record_event`` with filter metadata only.
"""

from django.http import HttpResponse
from django.utils import timezone
from rest_framework import status
from rest_framework.response import Response
from rest_framework.views import APIView

from audit.models import AuditEvent
from audit.services import record_event
from medicore.pagination import MediCorePagination

from . import services
from .permissions import (
    ReportingSessionAuthentication,
    can_run,
    is_aggregate_only,
    primary_role,
    visible_reports,
)
from .registry import REPORTS
from .serializers import row_for

GENERIC_403 = {"detail": "You do not have permission to perform this action."}


def _validation_response(exc):
    return Response(exc.errors, status=status.HTTP_400_BAD_REQUEST)


def _audit_metadata(period, filters, row_count=None):
    metadata = {
        "range": period.range,
        "date_from": period.date_from.isoformat(),
        "date_to": period.date_to.isoformat(),
        "status": filters.get("status"),
        "department": filters.get("department"),
        "method": filters.get("method"),
        "route": filters.get("route"),
        "format": "csv",
    }
    if row_count is not None:
        metadata["row_count"] = row_count
    return metadata


class _ReportingView(APIView):
    authentication_classes = [ReportingSessionAuthentication]


class DashboardView(_ReportingView):
    def get(self, request):
        try:
            period = services.resolve_period(request.query_params, default_range="today")
        except services.ReportValidationError as exc:
            return _validation_response(exc)
        role = primary_role(request.user)
        return Response(
            {
                "role": role.value if role else None,
                "generated_at": timezone.localtime(timezone.now()).isoformat(),
                "period": period.as_dict(),
                "sections": services.dashboard_sections(request.user, period),
            }
        )


class ReportListView(_ReportingView):
    def get(self, request):
        return Response(
            {
                "results": [
                    {
                        "slug": d.slug,
                        "title": d.title,
                        "description": d.description,
                        "filters": list(d.filters),
                        "status_options": list(d.status_enum),
                        "method_options": list(d.method_enum),
                        "route_options": list(d.route_enum),
                        "exportable": True,
                        "aggregate_only": is_aggregate_only(request.user, d),
                    }
                    for d in visible_reports(request.user)
                ]
            }
        )


class FinancialView(_ReportingView):
    def get(self, request):
        definition = REPORTS["financial"]
        if not can_run(request.user, definition):
            return Response(GENERIC_403, status=status.HTTP_403_FORBIDDEN)
        try:
            period = services.resolve_period(request.query_params, default_range="30d")
            filters = services.validate_filters(
                definition, request.user, request.query_params
            )
        except services.ReportValidationError as exc:
            return _validation_response(exc)
        summary = services.financial_summary(period)
        record_event(
            actor=request.user,
            action="report.view",
            target_type="Report",
            target_id="financial",
            metadata=_audit_metadata(period, filters),
        )
        return Response(summary)


class ReportDetailView(_ReportingView):
    def get(self, request, slug):
        definition = REPORTS.get(slug)
        if definition is None:
            return Response(
                {"detail": "Not found."}, status=status.HTTP_404_NOT_FOUND
            )
        if slug == "financial":
            # The financial block has its own endpoint/shape.
            return FinancialView.as_view()(request)
        if not can_run(request.user, definition):
            return Response(GENERIC_403, status=status.HTTP_403_FORBIDDEN)
        try:
            period = services.resolve_period(request.query_params, default_range="30d")
            filters = services.validate_filters(
                definition, request.user, request.query_params
            )
        except services.ReportValidationError as exc:
            return _validation_response(exc)

        qs = services.build_queryset(definition, request.user, period, filters)
        totals = services.totals_for(definition, request.user, qs, period)
        aggregate_only = is_aggregate_only(request.user, definition)

        if definition.sensitive:
            record_event(
                actor=request.user,
                action="report.view",
                target_type="Report",
                target_id=slug,
                metadata=_audit_metadata(period, filters),
            )

        if aggregate_only:
            return Response(
                {
                    "report": slug,
                    "period": period.as_dict(),
                    "filters_applied": filters,
                    "aggregate_only": True,
                    "totals": totals,
                    "count": totals["count"],
                    "next": None,
                    "previous": None,
                    "results": [],
                }
            )

        paginator = MediCorePagination()
        page = paginator.paginate_queryset(qs, request, view=self)
        rows = [row_for(slug, obj) for obj in page]
        paginated = paginator.get_paginated_response(rows)
        return Response(
            {
                "report": slug,
                "period": period.as_dict(),
                "filters_applied": filters,
                "aggregate_only": False,
                "totals": totals,
                "count": paginated.data["count"],
                "next": paginated.data["next"],
                "previous": paginated.data["previous"],
                "results": paginated.data["results"],
            }
        )


class ReportExportView(_ReportingView):
    def get(self, request, slug):
        definition = REPORTS.get(slug)
        if definition is None:
            return Response(
                {"detail": "Not found."}, status=status.HTTP_404_NOT_FOUND
            )
        if not can_run(request.user, definition):
            record_event(
                actor=request.user,
                action="report.export",
                target_type="Report",
                target_id=slug,
                outcome=AuditEvent.Outcome.FAILURE,
                metadata={"slug": slug},
            )
            return Response(GENERIC_403, status=status.HTTP_403_FORBIDDEN)
        try:
            period = services.resolve_period(request.query_params, default_range="30d")
            filters = services.validate_filters(
                definition, request.user, request.query_params
            )
            content, row_count = services.build_csv(
                definition, request.user, period, filters
            )
        except services.ReportValidationError as exc:
            return _validation_response(exc)
        except Exception:
            record_event(
                actor=request.user,
                action="report.export",
                target_type="Report",
                target_id=slug,
                outcome=AuditEvent.Outcome.FAILURE,
                metadata={"slug": slug},
            )
            return Response(
                {"detail": "Export failed."},
                status=status.HTTP_500_INTERNAL_SERVER_ERROR,
            )
        record_event(
            actor=request.user,
            action="report.export",
            target_type="Report",
            target_id=slug,
            metadata=_audit_metadata(period, filters, row_count=row_count),
        )
        response = HttpResponse(content, content_type="text/csv; charset=utf-8")
        filename = (
            f"medicore-{slug}-{period.date_from.isoformat()}"
            f"-to-{period.date_to.isoformat()}.csv"
        )
        response["Content-Disposition"] = f'attachment; filename="{filename}"'
        return response
