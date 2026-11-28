"""Placeholder values available in label templates.

Items:     {{code}} {{name}} {{qr}} {{type}} {{category}} {{status}} {{location}}
           {{location_path}} {{location_code}} {{quantity}} {{unit}} {{assignee}} {{notes}}
           {{f.<field_key>}} {{ident.<kind>}} (e.g. {{ident.serial}}) {{date}} {{org}}
Locations: {{code}} {{name}} {{qr}} {{type}} {{path}} {{full_path}} {{parent}} {{f.<key>}} {{date}} {{org}}
Blank:     {{code}} {{qr}} {{date}} {{org}}
``qr`` is the value encoded in our QR codes: the internal code itself.
"""

from __future__ import annotations

from datetime import date

from sqlalchemy.orm import Session

from ..models import Item, LabelTemplate, Location
from ..services.fields import display_value
from ..services.identifiers import list_identifiers
from ..services.refs import Refs

PLACEHOLDERS = {
    "item": ["code", "name", "qr", "type", "category", "status", "location", "location_path", "location_code",
             "quantity", "unit", "assignee", "notes", "f.<field>", "ident.<kind>", "date", "org"],
    "location": ["code", "name", "qr", "type", "path", "full_path", "parent", "f.<field>", "date", "org"],
    "blank": ["code", "qr", "date", "org"],
}


def _common(org: str) -> dict:
    return {"date": date.today().isoformat(), "org": org}


def item_context(db: Session, refs: Refs, item: Item, org: str) -> dict:
    t = refs.types.get(item.item_type_id)
    status = refs.statuses.get(item.status_id) if item.status_id else None
    loc = refs.locations.get(item.location_id)
    ident: dict[str, str] = {}
    for i in list_identifiers(db, "item", item.id):
        ident.setdefault(i.kind, i.value)
    q = item.quantity or 0
    return {
        **_common(org),
        "id": item.id,
        "code": item.code,
        "qr": item.code,
        "name": item.name,
        "type": t.name if t else "",
        "category": refs.category_path(item.category_id),
        "status": status.name if status else "",
        "location": loc.name if loc else "",
        "location_path": refs.locations.path_str(item.location_id),
        "location_code": loc.code if loc else "",
        "quantity": int(q) if float(q).is_integer() else q,
        "unit": t.unit if t else "",
        "assignee": item.assignee_name or "",
        "notes": item.notes or "",
        "f": {k: display_value(v) for k, v in (item.attributes or {}).items()},
        "ident": ident,
    }


def location_context(refs: Refs, loc: Location, org: str) -> dict:
    lt = refs.location_types.get(loc.location_type_id) if loc.location_type_id else None
    parent = refs.locations.get(loc.parent_id)
    return {
        **_common(org),
        "id": loc.id,
        "code": loc.code,
        "qr": loc.code,
        "name": loc.name,
        "type": lt.name if lt else "",
        "path": refs.locations.path_str(loc.parent_id),
        "full_path": refs.locations.path_str(loc.id),
        "parent": parent.name if parent else "",
        "f": {k: display_value(v) for k, v in (loc.attributes or {}).items()},
    }


def blank_context(code: str, org: str) -> dict:
    return {**_common(org), "code": code, "qr": code, "name": "", "f": {}, "ident": {}}


def sample_context(target: str, org: str) -> dict:
    if target == "location":
        return {**_common(org), "code": "L-4KD2QH", "qr": "L-4KD2QH", "name": "Shelf A-3", "type": "Shelf",
                "path": "Main warehouse / Rack A", "full_path": "Main warehouse / Rack A / Shelf A-3",
                "parent": "Rack A", "f": {}}
    if target == "blank":
        return blank_context("7K3M9QX", org)
    return {**_common(org), "code": "7K3M9QX", "qr": "7K3M9QX", "name": "Ubiquiti U6-Lite access point",
            "type": "Access point", "category": "Network / Wi-Fi", "status": "Received", "location": "Shelf A-3",
            "location_path": "Main warehouse / Rack A / Shelf A-3", "location_code": "L-4KD2QH", "quantity": 1,
            "unit": "pcs", "assignee": "", "notes": "", "f": {"serial": "SN123456789", "model": "U6-Lite"},
            "ident": {"serial": "SN123456789"}}


def pick_template(db: Session, refs: Refs, target: str, entity, template_id: int | None) -> LabelTemplate | None:
    if template_id:
        tpl = db.get(LabelTemplate, template_id)
        if tpl is not None:
            return tpl
    if target == "item" and entity is not None:
        t = refs.types.get(entity.item_type_id)
        if t and t.label_template_id:
            tpl = db.get(LabelTemplate, t.label_template_id)
            if tpl:
                return tpl
    if target == "location" and entity is not None:
        lt = refs.location_types.get(entity.location_type_id) if entity.location_type_id else None
        if lt and lt.label_template_id:
            tpl = db.get(LabelTemplate, lt.label_template_id)
            if tpl:
                return tpl
    from sqlalchemy import select

    candidates = list(db.scalars(select(LabelTemplate).order_by(LabelTemplate.id)))
    for want_default in (True, False):
        for tpl in candidates:
            if tpl.target in (target, "any") and (tpl.is_default or not want_default):
                return tpl
    return None
