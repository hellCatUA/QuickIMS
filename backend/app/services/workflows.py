"""Workflow definitions. The web app runs the steps; every action it takes is an operation
(see services/ops.py), so workflows also work from the offline queue.

Kinds and their options (missing keys get defaults from ``DEFAULTS``):

- receive:    create new items (or add quantity to existing stock)
- transition: change status and/or location, hand over / take back, ask extra questions
              (e.g. Install, RMA, Ship, Check out, Check in)
- move:       scan a destination, then scan items or boxes to move there
- audit:      scan everything at a location; see found / missing / unexpected
- adjust:     add or remove quantity of quantity-tracked items (consumables)

Prompts ask the user for extra data. ``target`` says where the answer goes:
``attribute`` (stored on the item as a field), ``identifier`` (stored as a searchable code,
e.g. a tracking number) or ``note`` (stored only in the history entry).
"""

from __future__ import annotations

import copy
import re
from typing import Any

KINDS = ("receive", "transition", "move", "audit", "adjust")
PROMPT_TYPES = ("text", "textarea", "number", "date", "select", "code")
PROMPT_TARGETS = ("attribute", "identifier", "note")

_LOCATION = {"mode": "ask", "location_id": None, "sticky": True}
_PRINT = {"mode": "none", "template_id": None, "copies": 1}

DEFAULTS: dict[str, dict[str, Any]] = {
    "receive": {
        "item_type_ids": [],
        "status_id": None,
        "location": dict(_LOCATION),
        "code": "ask",  # auto | scan (pre-printed label required) | ask (scan or auto)
        "type_fields": "all",  # all | required | none
        "prompts": [],
        "print": {**_PRINT, "mode": "auto"},
        "repeat": True,
        "merge_stock": True,
        # Quick scan (v2): offered or not, the mode a device starts in, and where a scan that no scan
        # rule recognizes is saved ("" = the type's first lookup code field, else ident.serial)
        "quick": {"enabled": True, "default": "one", "key_ref": ""},
    },
    "transition": {
        "item_type_ids": [],
        "from_status_ids": [],
        "status_id": None,
        "location": {**_LOCATION, "mode": "keep"},
        "assignee": "keep",  # keep | set | clear
        "due_days": None,
        "prompts": [],
        "note": "optional",  # none | optional | required
        "print": dict(_PRINT),
        "confirm_each": False,
    },
    "move": {
        "item_type_ids": [],
        "from_status_ids": [],
        "location": {**_LOCATION, "mode": "ask"},
        "status_id": None,
        "allow_locations": True,
        "ask_quantity": True,
    },
    "audit": {
        "recursive": True,
        "missing_status_id": None,
        "move_unexpected": "ask",  # ask | always | never
        "count_quantities": True,
    },
    "adjust": {
        "item_type_ids": [],
        "mode": "remove",  # remove | add | set
        "location": {**_LOCATION, "mode": "ask"},
        "note": "optional",
    },
}


class WorkflowError(ValueError):
    pass


# A field reference a scan can be saved into (design 3.1), without "ignore".
KEY_REF_RE = re.compile(r"^(f\.[a-z][a-z0-9_]{0,63}|ident\.[a-z][a-z0-9_]{0,31})$")
_TRUE = ("1", "true", "yes", "on")
_FALSE = ("0", "false", "no", "off", "")


def _flag(value: Any, default: bool) -> bool:
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)) and value in (0, 1):
        return bool(value)
    if isinstance(value, str):
        v = value.strip().lower()
        if v in _TRUE:
            return True
        if v in _FALSE:
            return False
    return default


def quick_options(value: Any) -> dict:
    """The receive option "quick", coerced and never raising: a bad stored value must not break
    /api/bootstrap. enabled: bool; default: one | quick; key_ref: a writable reference or ""."""
    base = DEFAULTS["receive"]["quick"]
    value = value if isinstance(value, dict) else {}
    default = value.get("default")
    key_ref = value.get("key_ref")
    return {
        "enabled": _flag(value.get("enabled", base["enabled"]), base["enabled"]),
        "default": default if default in ("one", "quick") else "one",
        "key_ref": key_ref if isinstance(key_ref, str) and KEY_REF_RE.match(key_ref) else "",
    }


def _ids(value: Any) -> list[int]:
    if not value:
        return []
    out = []
    for v in value if isinstance(value, list) else [value]:
        try:
            out.append(int(v))
        except (TypeError, ValueError):
            raise WorkflowError(f"Invalid id: {v!r}")
    return out


def _prompts(raw: Any) -> list[dict]:
    if not raw:
        return []
    if not isinstance(raw, list):
        raise WorkflowError("Prompts must be a list")
    out: list[dict] = []
    keys: set[str] = set()
    for p in raw:
        if not isinstance(p, dict):
            raise WorkflowError("Invalid prompt")
        label = str(p.get("label") or "").strip()
        key = str(p.get("key") or "").strip().lower() or re.sub(r"[^a-z0-9]+", "_", label.lower()).strip("_")
        if not label or not re.match(r"^[a-z][a-z0-9_]{0,63}$", key or ""):
            raise WorkflowError(f"Prompt '{label or key}': needs a label and a key (a-z, 0-9, _)")
        if key in keys:
            raise WorkflowError(f"Duplicate prompt key '{key}'")
        keys.add(key)
        ptype = p.get("type") or "text"
        target = p.get("target") or "attribute"
        if ptype not in PROMPT_TYPES:
            raise WorkflowError(f"Prompt '{label}': unknown type {ptype}")
        if target not in PROMPT_TARGETS:
            raise WorkflowError(f"Prompt '{label}': unknown target {target}")
        options = [str(o).strip() for o in (p.get("options") or []) if str(o).strip()]
        if ptype == "select" and not options:
            raise WorkflowError(f"Prompt '{label}': add options")
        out.append(
            {
                "key": key,
                "label": label,
                "type": ptype,
                "required": bool(p.get("required")),
                "options": options,
                "scope": "item" if p.get("scope") == "item" else "batch",
                "target": target,
                "identifier_kind": str(p.get("identifier_kind") or ("tracking" if target == "identifier" else "")),
                "help": str(p.get("help") or ""),
                "default": p.get("default"),
            }
        )
    return out


def normalize_options(kind: str, options: dict | None) -> dict:
    if kind not in KINDS:
        raise WorkflowError(f"Unknown workflow kind '{kind}'")
    opts = copy.deepcopy(DEFAULTS[kind])
    for key, value in (options or {}).items():
        if key not in opts:
            continue
        if isinstance(opts[key], dict) and isinstance(value, dict):
            opts[key].update({k: v for k, v in value.items() if k in opts[key]})
        else:
            opts[key] = value
    if kind == "receive":
        opts["quick"] = quick_options(opts.get("quick"))
    for key in ("item_type_ids", "from_status_ids"):
        if key in opts:
            opts[key] = _ids(opts[key])
    if "prompts" in opts:
        opts["prompts"] = _prompts(opts["prompts"])
    loc = opts.get("location")
    if isinstance(loc, dict):
        allowed = {"receive": ("ask", "fixed", "none"), "transition": ("keep", "ask", "fixed", "clear"),
                   "move": ("ask", "fixed"), "adjust": ("ask", "fixed", "none")}.get(kind, ())
        if loc.get("mode") not in allowed:
            raise WorkflowError(f"Location mode must be one of: {', '.join(allowed)}")
        if loc["mode"] == "fixed" and not loc.get("location_id"):
            raise WorkflowError("Choose the fixed location")
    if kind == "receive" and opts["code"] not in ("auto", "scan", "ask"):
        raise WorkflowError("Code mode must be auto, scan or ask")
    if kind == "transition" and opts["assignee"] not in ("keep", "set", "clear"):
        raise WorkflowError("Assignee mode must be keep, set or clear")
    if kind == "adjust" and opts["mode"] not in ("remove", "add", "set"):
        raise WorkflowError("Adjust mode must be remove, add or set")
    if kind == "audit" and opts["move_unexpected"] not in ("ask", "always", "never"):
        raise WorkflowError("Unexpected items: ask, always or never")
    p = opts.get("print")
    if isinstance(p, dict) and p.get("mode") not in ("none", "auto", "ask"):
        raise WorkflowError("Print mode must be none, auto or ask")
    return opts
