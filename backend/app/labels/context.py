"""What label templates read, and which template a label gets.

The contexts come from services/fieldctx.py (one shape for labels, automatic names and the browser's
previews). The flat names of earlier versions keep printing as before through the "_" entries:

Items:     {{code}} {{name}} {{qr}} {{type}} {{category}} (the path) {{status}} {{location}}
           {{location_path}} {{location_code}} {{quantity}} {{unit}} {{assignee}} {{notes}}
           {{f.<field_key>}} {{ident.<kind>}} (the first of a kind) {{ident_new.<kind>}} (the newest)
           {{type.name}} {{category.name}} {{category.path}} {{category.short}} {{status.name}}
           {{location.name}} {{location.path}} {{location.code}} {{item.created}} {{date}} {{org}}
Locations: {{code}} {{name}} {{qr}} {{type}} {{type.name}} {{path}} {{full_path}} {{parent}} {{f.<key>}}
           {{date}} {{org}}
Blank:     {{code}} {{qr}} {{date}} {{org}}
``qr`` is the value encoded in our QR codes: the internal code itself.
"""

from __future__ import annotations

from datetime import date
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from ..models import Item, LabelTemplate, Location
from ..services import fieldctx
from ..services.refs import Refs

PLACEHOLDERS = {
    "item": ["code", "name", "qr", "type", "category", "status", "location", "location_path", "location_code",
             "quantity", "unit", "assignee", "notes", "f.<field>", "ident.<kind>", "ident_new.<kind>",
             "type.name", "category.name", "category.path", "category.short", "status.name", "location.name",
             "location.path", "location.code", "item.created", "date", "org"],
    "location": ["code", "name", "qr", "type", "type.name", "path", "full_path", "parent", "f.<field>", "date", "org"],
    "blank": ["code", "qr", "date", "org"],
}

# Why a template was chosen (POST /api/labels/render answers it as X-Template-Reason).
REASONS = ("chosen", "status", "category", "device", "printer", "type", "default", "first")
ITEM_TARGETS = ("item", "any")


def item_context(db: Session, refs: Refs, item: Item, org: str) -> dict:
    return fieldctx.item_context(db, refs, item, org, today=date.today())


def location_context(refs: Refs, loc: Location, org: str) -> dict:
    return fieldctx.location_context(refs, loc, org, today=date.today())


def blank_context(code: str, org: str) -> dict:
    return fieldctx.blank_context(code, org, today=date.today())


def sample_context(target: str, org: str) -> dict:
    return fieldctx.sample_context(target, org=org, today=date.today())


# ---- preview sample values ------------------------------------------------------------------------------

SAMPLE_MERGE = ("f", "ident", "ident_new", "category", "type", "status", "location", "item")
MAX_SAMPLE_KEYS = 100
MAX_SAMPLE_VALUE = 200


def _sample_value(v: Any) -> Any:
    if isinstance(v, str):
        return v[:MAX_SAMPLE_VALUE]
    if isinstance(v, bool) or v is None or isinstance(v, (int, float)):
        return v
    if isinstance(v, list):
        return [_sample_value(x) for x in v[:MAX_SAMPLE_KEYS] if not isinstance(x, (dict, list))]
    return str(v)[:MAX_SAMPLE_VALUE]


def merge_sample(ctx: dict, sample: dict | None) -> dict:
    """The preview's ``sample`` values over a context: top-level keys replace; f, ident, ident_new,
    category, type, status, location and item merge one level. At most 100 keys in all, values cut to
    200 characters."""
    if not isinstance(sample, dict) or not sample:
        return ctx
    out = dict(ctx)
    budget = MAX_SAMPLE_KEYS
    for key, value in sample.items():
        if budget <= 0:
            break
        key = str(key)
        if key in SAMPLE_MERGE and isinstance(value, dict):
            base = out.get(key)
            merged = dict(base) if isinstance(base, dict) else ({"_": base} if isinstance(base, str) and base else {})
            for sub, sub_value in value.items():
                if budget <= 0:
                    break
                if isinstance(sub_value, dict):
                    continue
                merged[str(sub)] = _sample_value(sub_value)
                budget -= 1
            out[key] = merged
        elif isinstance(value, dict):
            continue  # nested values only for the sources above
        else:
            out[key] = _sample_value(value)
            budget -= 1
    return out


# ---- which template prints ------------------------------------------------------------------------------

def _get(db: Session, template_id: int | None) -> LabelTemplate | None:
    return db.get(LabelTemplate, template_id) if template_id else None


def _for_items(tpl: LabelTemplate | None) -> LabelTemplate | None:
    return tpl if tpl is not None and tpl.target in ITEM_TARGETS else None


def choose_template(db: Session, refs: Refs, target: str, entity, template_id: int | None, *,
                    fallback_id: int | None = None,
                    printer_default_id: int | None = None) -> tuple[LabelTemplate | None, str | None]:
    """(template, reason) for a label.

    Items: the explicit template ("chosen": the print dialog's or the workflow's choice) > the item's
    status template ("status") > the nearest category template, the item's category then its parents
    ("category") > ``fallback_id``, this device's default ("device") > ``printer_default_id``, the
    printer's default on direct prints ("printer") > the item type's ("type") > the default template
    for items or any ("default") > the first that matches ("first").
    Locations: chosen > device > printer > the location type's > default > first. Blank labels: chosen >
    device > printer > default > first. Status and category templates count only with target item or any.
    """
    tpl = _get(db, template_id)
    if tpl is not None:
        return tpl, "chosen"
    if target == "item" and entity is not None:
        status = refs.statuses.get(entity.status_id) if entity.status_id else None
        if status is not None:
            tpl = _for_items(_get(db, status.label_template_id))
            if tpl is not None:
                return tpl, "status"
        for cat in reversed(refs.category_chain(entity.category_id)):
            tpl = _for_items(_get(db, cat.label_template_id))
            if tpl is not None:
                return tpl, "category"
    tpl = _get(db, fallback_id)
    if tpl is not None:
        return tpl, "device"
    tpl = _get(db, printer_default_id)
    if tpl is not None:
        return tpl, "printer"
    if target == "item" and entity is not None:
        t = refs.types.get(entity.item_type_id)
        tpl = _get(db, t.label_template_id) if t else None
        if tpl is not None:
            return tpl, "type"
    if target == "location" and entity is not None:
        lt = refs.location_types.get(entity.location_type_id) if entity.location_type_id else None
        tpl = _get(db, lt.label_template_id) if lt else None
        if tpl is not None:
            return tpl, "type"
    candidates = list(db.scalars(select(LabelTemplate).order_by(LabelTemplate.id)))
    for want_default, reason in ((True, "default"), (False, "first")):
        for tpl in candidates:
            if tpl.target in (target, "any") and (tpl.is_default or not want_default):
                return tpl, reason
    return None, None


def pick_template(db: Session, refs: Refs, target: str, entity, template_id: int | None) -> LabelTemplate | None:
    """The template only (callers of earlier versions); see choose_template()."""
    return choose_template(db, refs, target, entity, template_id)[0]
