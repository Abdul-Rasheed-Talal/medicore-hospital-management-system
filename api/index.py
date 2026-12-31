"""Vercel Python serverless entry point for MediCore (M11-T07).

Vercel rewrites /api/*, /admin/* and /static/* to this function
(see vercel.json); everything else is the Vite static build.
Environment variables (names only) are listed in
docs/deployment-guide.md section 8. No secrets live in this file.
"""

import os
import sys
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parent.parent / "backend"
sys.path.insert(0, str(BACKEND_DIR))

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "medicore.settings.prod")

from django.core.wsgi import get_wsgi_application  # noqa: E402

app = get_wsgi_application()
