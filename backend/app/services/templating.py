"""Minimal, safe ``{{ placeholder }}`` rendering (no code execution)."""

from __future__ import annotations

import re
from typing import Any

from .fields import display_value

_PLACEHOLDER = re.compile(r"\{\{\s*([A-Za-z0-9_.\-]+)\s*\}\}")


def lookup_path(ctx: dict[str, Any], path: str) -> Any:
    cur: Any = ctx
    for part in path.split("."):
        if isinstance(cur, dict) and part in cur:
            cur = cur[part]
        else:
            return ""
    return cur


def render(template: str, ctx: dict[str, Any]) -> str:
    if not template:
        return ""
    return _PLACEHOLDER.sub(lambda m: display_value(lookup_path(ctx, m.group(1))), template).strip()
