"""Reporting routes (Spec 009). Included under /api/."""

from django.urls import path

from .views import (
    DashboardView,
    FinancialView,
    ReportDetailView,
    ReportExportView,
    ReportListView,
)

urlpatterns = [
    path("reports/dashboard/", DashboardView.as_view(), name="report-dashboard"),
    path("reports/", ReportListView.as_view(), name="report-list"),
    path("reports/financial/", FinancialView.as_view(), name="report-financial"),
    path("reports/<slug:slug>/export/", ReportExportView.as_view(), name="report-export"),
    path("reports/<slug:slug>/", ReportDetailView.as_view(), name="report-detail"),
]
