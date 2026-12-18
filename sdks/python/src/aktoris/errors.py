from __future__ import annotations

from typing import Any


class AktorisError(Exception):
    """Raised for HTTP errors, connection failures, malformed responses and wait timeouts."""

    def __init__(self, message: str, status: int | None = None, body: Any = None) -> None:
        super().__init__(message)
        self.status = status
        self.body = body
