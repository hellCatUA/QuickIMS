"""Automatic names (design F1): the type's rule, its asked values and the server-side render.

An item type's rule is its ``name_template`` (template syntax, rendered in name mode: runs of
whitespace become one space). The values asked when scanning are declared by the template's
``{{input.<key>}}`` tokens; ``item_types.naming`` only holds their questions::

    {"inputs": [{"key": "prefix", "label": "Name prefix"}]}

The values a person gave (``name_input``) are recorded in the item's ``created`` event (and in the
``updated`` event of an Auto-name that was given new values), never stored as a field.
"""

from __future__ import annotations

from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from ..models import Event, Item, ItemType
from .templating import ASKED_KEY, MAX_ASKED, asked_keys, render

MAX_NAME = 255
MAX_INPUT_KEYS = 10
MAX_INPUT_VALUE = 100
MAX_LABEL = 60


def read_naming(raw: Any) -> dict:
    """The stored naming settings as the API returns them: always {"inputs": [{key, label}]}."""
    inputs = []
    seen: set[str] = set()
    items = raw.get("inputs") if isinstance(raw, dict) else None
    for entry in items if isinstance(items, list) else []:
        if not isinstance(entry, dict):
            continue
        key = str(entry.get("key") or "").strip()
        if not ASKED_KEY.match(key) or key in seen:
            continue
        seen.add(key)
        inputs.append({"key": key, "label": str(entry.get("label") or "").strip()[:MAX_LABEL]})
    return {"inputs": inputs[:MAX_ASKED]}


def normalize_naming(raw: Any, template: str) -> dict | None:
    """Naming settings to store: valid unique keys (at most 3), labels cut to 60 characters, and only
    the inputs whose key the template asks for. None when nothing is left."""
    used = set(asked_keys(template or ""))
    inputs = [i for i in read_naming(raw)["inputs"] if i["key"] in used]
    return {"inputs": inputs} if inputs else None


def clean_name_input(raw: Any) -> dict[str, str]:
    """Asked values as sent: keys a-z/0-9/_ (others are ignored), values trimmed and cut to 100
    characters, at most 10 keys. A missing key renders empty."""
    out: dict[str, str] = {}
    if not isinstance(raw, dict):
        return out
    for key, value in raw.items():
        key = str(key)
        if not ASKED_KEY.match(key) or key in out:
            continue
        if value is None:
            value = ""
        elif isinstance(value, bool):
            value = "Yes" if value else "No"
        elif not isinstance(value, (str, int, float)):
            continue
        out[key] = str(value).strip()[:MAX_INPUT_VALUE]
        if len(out) >= MAX_INPUT_KEYS:
            break
    return out


def has_rule(t: ItemType | None) -> bool:
    return bool(t is not None and (t.name_template or "").strip())


def render_name(template: str, ctx: dict, type_name: str) -> str:
    """The name a rule gives: name mode, cut to 255 characters, the type name when it renders empty."""
    name = render(template or "", ctx, mode="name")[:MAX_NAME].strip()
    return name or (type_name or "")[:MAX_NAME]


def latest_name_input(db: Session, item_id: int) -> dict[str, str]:
    """The ``name_input`` of the item's newest ``created`` or ``updated`` event that has one ({} if none)."""
    rows = db.scalars(
        select(Event)
        .where(Event.entity_type == "item", Event.entity_id == item_id, Event.action.in_(("created", "updated")))
        .order_by(Event.id.desc())
    )
    for ev in rows:
        value = (ev.data or {}).get("name_input")
        if isinstance(value, dict):
            return clean_name_input(value)
    return {}


def item_name(db: Session, refs, item: Item, input: dict[str, str], *, today=None) -> tuple[str, bool]:
    """(name, has_rule) for an item from its type's rule, read like a label reads the item (stored
    code, identifiers by id, lookup mirrors). Without a rule: (the current name, False)."""
    from .fieldctx import item_context

    t = refs.types.get(item.item_type_id)
    if not has_rule(t):
        return item.name, False
    ctx = item_context(db, refs, item, "", input=input, today=today)
    return render_name(t.name_template, ctx, t.name), True
