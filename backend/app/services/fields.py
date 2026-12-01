"""Custom field definitions and value validation.

A definition looks like::

    {"key": "serial", "label": "Serial number", "type": "code", "required": true,
     "lookup": true, "list": true, "help": "", "unit": "", "options": [], "default": null}

plus ``"unique": true`` on fields whose values identify one item (duplicate checks in Receive).

Effective fields of an item = fields of its category chain (root -> leaf) + item type fields
(same key: the more specific definition wins). Values not covered by any definition are kept
as ad-hoc per-item fields.
"""

from __future__ import annotations

import re
from datetime import date
from typing import Any

FIELD_TYPES = ("text", "textarea", "number", "integer", "boolean", "date", "select", "multiselect", "url", "email", "code")
KEY_RE = re.compile(r"^[a-z][a-z0-9_]{0,63}$")
_ADHOC_KEY_RE = re.compile(r"^[A-Za-z0-9_][A-Za-z0-9_ .\-]{0,63}$")
MAX_VALUE_LEN = 5000


class FieldError(ValueError):
    def __init__(self, errors: dict[str, str]):
        super().__init__("; ".join(f"{k}: {v}" for k, v in errors.items()))
        self.errors = errors


def slugify(label: str) -> str:
    s = re.sub(r"[^a-z0-9]+", "_", label.strip().lower()).strip("_")
    if not s or not s[0].isalpha():
        s = f"f_{s}" if s else "field"
    return s[:64]


def validate_definitions(defs: Any) -> list[dict]:
    if defs is None:
        return []
    if not isinstance(defs, list):
        raise FieldError({"fields": "must be a list"})
    clean: list[dict] = []
    seen: set[str] = set()
    errors: dict[str, str] = {}
    for idx, raw in enumerate(defs):
        if not isinstance(raw, dict):
            errors[f"#{idx + 1}"] = "invalid definition"
            continue
        label = str(raw.get("label") or "").strip()
        key = str(raw.get("key") or "").strip().lower() or slugify(label)
        ftype = str(raw.get("type") or "text")
        where = label or key or f"#{idx + 1}"
        if not label:
            errors[where] = "label is required"
        if not KEY_RE.match(key):
            errors[where] = "key must start with a letter and use a-z, 0-9, _"
        elif key in seen:
            errors[where] = f"duplicate key '{key}'"
        if ftype not in FIELD_TYPES:
            errors[where] = f"unknown type '{ftype}'"
        options = [str(o).strip() for o in (raw.get("options") or []) if str(o).strip()]
        if ftype in ("select", "multiselect") and not options:
            errors[where] = "choose at least one option"
        seen.add(key)
        clean.append(
            {
                "key": key,
                "label": label,
                "type": ftype,
                "required": bool(raw.get("required")),
                "lookup": bool(raw.get("lookup", ftype == "code")),
                "list": bool(raw.get("list")),
                "help": str(raw.get("help") or ""),
                "unit": str(raw.get("unit") or ""),
                "options": options,
                "default": raw.get("default"),
            }
        )
        # v2: "Unique - warn when another item has the same value". Stored only when on, so the
        # definitions of earlier versions stay as they are; absent = off.
        if raw.get("unique") in (True, "true", "1", "yes", "on"):
            clean[-1]["unique"] = True
    if errors:
        raise FieldError(errors)
    return clean


def merge_fields(*groups: list[dict]) -> list[dict]:
    order: list[str] = []
    by_key: dict[str, dict] = {}
    for group in groups:
        for f in group or []:
            if f["key"] not in by_key:
                order.append(f["key"])
            by_key[f["key"]] = f
    return [by_key[k] for k in order]


def _empty(v: Any) -> bool:
    return v is None or (isinstance(v, str) and v.strip() == "") or (isinstance(v, (list, tuple)) and not v)


def coerce_value(f: dict, v: Any) -> Any:
    t = f["type"]
    if t in ("text", "textarea", "code", "url", "email"):
        s = str(v).strip()
        if len(s) > MAX_VALUE_LEN:
            raise ValueError("too long")
        if t == "url" and not re.match(r"^https?://", s, re.I):
            raise ValueError("must start with http:// or https://")
        if t == "email" and "@" not in s:
            raise ValueError("not an e-mail address")
        if t == "code":
            s = re.sub(r"\s+", "", s) if "\n" in s else s
        return s
    if t == "number":
        try:
            n = float(str(v).replace(",", ".")) if not isinstance(v, (int, float)) else float(v)
        except ValueError:
            raise ValueError("must be a number")
        return int(n) if n.is_integer() else n
    if t == "integer":
        try:
            n = float(str(v).replace(",", ".")) if not isinstance(v, (int, float)) else float(v)
        except ValueError:
            raise ValueError("must be a whole number")
        if not n.is_integer():
            raise ValueError("must be a whole number")
        return int(n)
    if t == "boolean":
        if isinstance(v, bool):
            return v
        s = str(v).strip().lower()
        if s in ("1", "true", "yes", "y", "on", "x"):
            return True
        if s in ("0", "false", "no", "n", "off"):
            return False
        raise ValueError("must be yes or no")
    if t == "date":
        s = str(v).strip()[:10]
        try:
            return date.fromisoformat(s).isoformat()
        except ValueError:
            raise ValueError("must be a date (YYYY-MM-DD)")
    if t == "select":
        s = str(v).strip()
        match = next((o for o in f["options"] if o.lower() == s.lower()), None)
        if match is None:
            raise ValueError(f"must be one of: {', '.join(f['options'])}")
        return match
    if t == "multiselect":
        items = v if isinstance(v, list) else [p for p in str(v).split(",")]
        out = []
        for p in items:
            p = str(p).strip()
            if not p:
                continue
            match = next((o for o in f["options"] if o.lower() == p.lower()), None)
            if match is None:
                raise ValueError(f"'{p}' is not an option")
            if match not in out:
                out.append(match)
        return out
    return v


def validate_values(fields: list[dict], values: dict | None, *, check_required: bool = True) -> dict:
    """Return cleaned attributes or raise FieldError."""
    values = dict(values or {})
    clean: dict[str, Any] = {}
    errors: dict[str, str] = {}
    known = {f["key"] for f in fields}
    for f in fields:
        v = values.get(f["key"])
        if _empty(v):
            if check_required and f.get("required"):
                errors[f["key"]] = f"{f['label']} is required"
            continue
        try:
            clean[f["key"]] = coerce_value(f, v)
        except ValueError as exc:
            errors[f["key"]] = f"{f['label']}: {exc}"
    for k, v in values.items():
        if k in known or _empty(v):
            continue
        if not _ADHOC_KEY_RE.match(str(k)):
            errors[str(k)] = "invalid custom field name"
            continue
        if isinstance(v, (dict,)):
            errors[str(k)] = "nested values are not supported"
            continue
        if isinstance(v, str) and len(v) > MAX_VALUE_LEN:
            errors[str(k)] = "too long"
            continue
        clean[str(k)] = v.strip() if isinstance(v, str) else v
    if errors:
        raise FieldError(errors)
    return clean


def display_value(v: Any) -> str:
    if isinstance(v, bool):
        return "Yes" if v else "No"
    if isinstance(v, list):
        return ", ".join(str(x) for x in v)
    return "" if v is None else str(v)
