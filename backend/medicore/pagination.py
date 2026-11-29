"""Project-wide pagination (api-contract §1.3).

List endpoints are paginated: page size defaults to 20, the client may
ask for a different size with ``?page_size=``, capped at 100. No
unbounded lists are ever returned.
"""

from rest_framework.pagination import PageNumberPagination


class MediCorePagination(PageNumberPagination):
    page_size = 20
    page_size_query_param = "page_size"
    max_page_size = 100
