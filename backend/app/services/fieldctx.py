"""What a template reads: the item, location and sample contexts (design §3.3).

The builders take plain values, so automatic names, labels and the browser's previews read the same
data in the same shape; frontend/src/lib/fields/context.js builds it the same way (shared vectors in
backend/tests/data/context_cases.json).

Item context::

    {"id", "code", "qr", "name", "quantity", "unit", "assignee", "notes", "item": {"created"},
     "type": {"_", "name"}, "category": {"_" (the path), "name", "path", "short"},
     "status": {"_", "name"}, "location": {"_", "name", "path", "code"}, "location_path",
     "location_code", "f": {key: display value}, "ident": {kind: first value},
     "ident_new": {kind: newest value}, "input": {key: value}, "date", "org"}

The "_" entries keep the flat names of earlier versions printing as before: {{type}}, {{category}}
(the full path), {{status}}, {{location}}.
"""

from __future__ import annotations

import copy
from dataclasses import dataclass, field
from datetime import date, datetime, timezone
from typing import Any

from .fields import display_value


def _attr(obj: Any, key: str) -> Any:
    if obj is None:
        return None
    if isinstance(obj, dict):
        return obj.get(key)
    return getattr(obj, key, None)


def _str(v: Any) -> str:
    return "" if v is None else str(v)


def _iso_date(v: Any) -> str:
    if v is None or v == "":
        return ""
    if isinstance(v, datetime):
        if v.tzinfo is not None:
            v = v.astimezone(timezone.utc)
        return v.date().isoformat()
    if isinstance(v, date):
        return v.isoformat()
    return str(v)[:10]


@dataclass
class ItemValues:
    id: int | None = None
    code: str = ""
    name: str = ""
    quantity: float | None = None
    unit: str | None = None  # None = the type's unit
    assignee: str | None = None
    notes: str | None = None
    created: Any = None  # datetime, date or "YYYY-MM-DD..."; None = not saved yet (today)
    type_id: int | None = None
    category_id: int | None = None  # used as given: None = no category
    status_id: int | None = None
    location: dict | None = None  # {"name", "path", "code"}
    attributes: dict = field(default_factory=dict)
    identifiers: list = field(default_factory=list)  # [{"kind", "value"}], oldest first

    @classmethod
    def from_dict(cls, d: dict) -> ItemValues:
        """From the browser's shape (typeId, categoryId, statusId; context.js itemContext values)."""
        return cls(
            id=d.get("id"), code=_str(d.get("code")), name=_str(d.get("name")), quantity=d.get("quantity"),
            unit=d.get("unit"), assignee=d.get("assignee"), notes=d.get("notes"), created=d.get("created"),
            type_id=d.get("typeId", d.get("type_id")), category_id=d.get("categoryId", d.get("category_id")),
            status_id=d.get("statusId", d.get("status_id")), location=d.get("location"),
            attributes=dict(d.get("attributes") or {}), identifiers=list(d.get("identifiers") or []),
        )


@dataclass
class LocationValues:
    id: int | None = None
    code: str = ""
    name: str = ""
    type_id: int | None = None  # the location type
    path: str = ""  # the parent path
    full_path: str = ""
    parent: str = ""  # the parent's name
    attributes: dict = field(default_factory=dict)

    @classmethod
    def from_dict(cls, d: dict) -> LocationValues:
        return cls(
            id=d.get("id"), code=_str(d.get("code")), name=_str(d.get("name")),
            type_id=d.get("typeId", d.get("type_id")), path=_str(d.get("path")),
            full_path=_str(d.get("fullPath", d.get("full_path"))), parent=_str(d.get("parent")),
            attributes=dict(d.get("attributes") or {}),
        )


class Lookups:
    """Reference data by id: item types (name, unit), statuses (name), categories (name, parent_id,
    short_name) and location types (name), as ORM rows (Refs) or as dicts (ids as int or str keys)."""

    def __init__(self, types=None, statuses=None, categories=None, location_types=None):
        self.types = types or {}
        self.statuses = statuses or {}
        self.categories = categories or {}
        self.location_types = location_types or {}

    @classmethod
    def from_refs(cls, refs) -> Lookups:
        return cls(refs.types, refs.statuses, refs.categories, refs.location_types)

    @staticmethod
    def _get(table, key):
        if key is None:
            return None
        hit = table.get(key)
        if hit is None and not isinstance(key, str):
            hit = table.get(str(key))
        return hit

    def type(self, type_id):
        return self._get(self.types, type_id)

    def status(self, status_id):
        return self._get(self.statuses, status_id)

    def location_type(self, type_id):
        return self._get(self.location_types, type_id)

    def category_chain(self, category_id) -> list:
        """Root -> leaf (cycle-safe)."""
        out, seen = [], set()
        cur = self._get(self.categories, category_id)
        while cur is not None and str(_attr(cur, "id")) not in seen:
            seen.add(str(_attr(cur, "id")))
            out.append(cur)
            parent = _attr(cur, "parent_id")
            cur = self._get(self.categories, parent) if parent is not None else None
        return list(reversed(out))

    def category(self, category_id) -> dict:
        chain = self.category_chain(category_id)
        path = " / ".join(_str(_attr(c, "name")) for c in chain)
        short = next((str(_attr(c, "short_name")) for c in reversed(chain) if _attr(c, "short_name")), "")
        return {"_": path, "name": _str(_attr(chain[-1], "name")) if chain else "", "path": path, "short": short}


def _fields(attributes: dict | None) -> dict:
    return {k: display_value(v) for k, v in (attributes or {}).items()}


def build_item_context(values: ItemValues, look: Lookups, *, org: str, today: date | str,
                       input: dict | None = None) -> dict:
    t = look.type(values.type_id)
    status = look.status(values.status_id)
    loc = values.location if isinstance(values.location, dict) else None
    ident: dict[str, str] = {}
    ident_new: dict[str, str] = {}
    for i in values.identifiers or []:
        kind = _str(_attr(i, "kind")) or "other"
        value = _str(_attr(i, "value"))
        ident.setdefault(kind, value)
        ident_new[kind] = value
    q = values.quantity or 0
    day = _iso_date(today)
    type_name = _str(_attr(t, "name"))
    status_name = _str(_attr(status, "name"))
    return {
        "id": values.id,
        "code": _str(values.code),
        "qr": _str(values.code),
        "name": _str(values.name),
        "quantity": int(q) if float(q).is_integer() else q,
        "unit": _str(values.unit) if values.unit is not None else _str(_attr(t, "unit")),
        "assignee": _str(values.assignee),
        "notes": _str(values.notes),
        "item": {"created": _iso_date(values.created) or day},
        "type": {"_": type_name, "name": type_name},
        "category": look.category(values.category_id),
        "status": {"_": status_name, "name": status_name},
        "location": {"_": _str(_attr(loc, "name")), "name": _str(_attr(loc, "name")),
                     "path": _str(_attr(loc, "path")), "code": _str(_attr(loc, "code"))},
        "location_path": _str(_attr(loc, "path")),
        "location_code": _str(_attr(loc, "code")),
        "f": _fields(values.attributes),
        "ident": ident,
        "ident_new": ident_new,
        "input": dict(input or {}),
        "date": day,
        "org": _str(org),
    }


def build_location_context(values: LocationValues, look: Lookups, *, org: str, today: date | str) -> dict:
    lt = look.location_type(values.type_id)
    lt_name = _str(_attr(lt, "name"))
    return {
        "id": values.id,
        "code": _str(values.code),
        "qr": _str(values.code),
        "name": _str(values.name),
        "type": {"_": lt_name, "name": lt_name},
        "path": _str(values.path),
        "full_path": _str(values.full_path),
        "parent": _str(values.parent),
        "f": _fields(values.attributes),
        "date": _iso_date(today),
        "org": _str(org),
    }


# The sample data of previews without a target: the values of the samples of earlier versions,
# in the v2 shape (catalog.js SAMPLES holds the same).
SAMPLE_ITEM = {
    "code": "7K3M9QX", "qr": "7K3M9QX", "name": "Ubiquiti U6-Lite access point", "quantity": 1, "unit": "pcs",
    "assignee": "", "notes": "", "item": {"created": ""},
    "type": {"_": "Access point", "name": "Access point"},
    "category": {"_": "Network / Wi-Fi", "name": "Wi-Fi", "path": "Network / Wi-Fi", "short": "AP"},
    "status": {"_": "Received", "name": "Received"},
    "location": {"_": "Shelf A-3", "name": "Shelf A-3", "path": "Main warehouse / Rack A / Shelf A-3", "code": "L-4KD2QH"},
    "location_path": "Main warehouse / Rack A / Shelf A-3", "location_code": "L-4KD2QH",
    "f": {"serial": "SN123456789", "model": "U6-Lite"},
    "ident": {"serial": "SN123456789"},
    "ident_new": {"serial": "SN123456789"},
    "input": {},
}
SAMPLE_LOCATION = {
    "code": "L-4KD2QH", "qr": "L-4KD2QH", "name": "Shelf A-3", "type": {"_": "Shelf", "name": "Shelf"},
    "path": "Main warehouse / Rack A", "full_path": "Main warehouse / Rack A / Shelf A-3", "parent": "Rack A", "f": {},
}
SAMPLE_BLANK = {"code": "7K3M9QX", "qr": "7K3M9QX", "name": "", "f": {}, "ident": {}, "ident_new": {}}


def sample_context(target: str, *, org: str, today: date | str) -> dict:
    """The sample context of a target (item, location, blank; anything else previews as an item)."""
    day = _iso_date(today)
    if target == "location":
        ctx = copy.deepcopy(SAMPLE_LOCATION)
    elif target == "blank":
        ctx = copy.deepcopy(SAMPLE_BLANK)
    else:
        ctx = copy.deepcopy(SAMPLE_ITEM)
        ctx["item"] = {"created": day}
    ctx["date"] = day
    ctx["org"] = _str(org)
    return ctx


# ---- from stored rows ----------------------------------------------------------------------------------

def item_values(db, refs, item) -> ItemValues:
    """The plain values of a stored item: its row, its location and its identifiers by id (the lookup
    mirrors of its fields included), as labels and automatic names read them."""
    from .identifiers import list_identifiers

    loc = refs.locations.get(item.location_id)
    location = ({"name": loc.name, "path": refs.locations.path_str(item.location_id), "code": loc.code}
                if loc is not None else None)
    return ItemValues(
        id=item.id, code=item.code or "", name=item.name or "", quantity=item.quantity, unit=None,
        assignee=item.assignee_name, notes=item.notes, created=item.created_at, type_id=item.item_type_id,
        category_id=item.category_id, status_id=item.status_id, location=location,
        attributes=dict(item.attributes or {}),
        identifiers=[{"kind": i.kind, "value": i.value} for i in list_identifiers(db, "item", item.id)],
    )


def item_context(db, refs, item, org: str, *, input: dict | None = None, today: date | str | None = None) -> dict:
    """The context of a stored item (labels: today = the print date; names: the op's date)."""
    return build_item_context(item_values(db, refs, item), Lookups.from_refs(refs), org=org,
                              today=today if today is not None else date.today(), input=input)


def location_values(refs, loc) -> LocationValues:
    parent = refs.locations.get(loc.parent_id)
    return LocationValues(
        id=loc.id, code=loc.code or "", name=loc.name or "", type_id=loc.location_type_id,
        path=refs.locations.path_str(loc.parent_id), full_path=refs.locations.path_str(loc.id),
        parent=parent.name if parent is not None else "", attributes=dict(loc.attributes or {}),
    )


def location_context(refs, loc, org: str, *, today: date | str | None = None) -> dict:
    return build_location_context(location_values(refs, loc), Lookups.from_refs(refs), org=org,
                                  today=today if today is not None else date.today())


def blank_context(code: str, org: str, *, today: date | str | None = None) -> dict:
    return {"code": code, "qr": code, "name": "", "f": {}, "ident": {}, "ident_new": {},
            "date": _iso_date(today if today is not None else date.today()), "org": _str(org)}
