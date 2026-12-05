"""Reference data: statuses, categories, item types, location types (admin-editable)."""

from __future__ import annotations

import re
from typing import Any

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import func, select, update
from sqlalchemy.orm import Session

from ..db import get_db
from ..deps import require_admin, require_viewer
from ..models import Category, Item, ItemType, LabelTemplate, Location, LocationType, Status, User
from ..services.codes import valid_prefix
from ..services.fields import FieldError, validate_definitions
from ..services.identifiers import add_identifier, delete_entity_identifiers, identifier_dict, list_identifiers
from ..services.naming import normalize_naming, read_naming
from ..services.templating import check as check_template

router = APIRouter(prefix="/api")

HEX = r"^(#[0-9a-fA-F]{3,8})?$"


def _field_error(exc: FieldError):
    return HTTPException(422, {"message": "Invalid field definitions", "errors": exc.errors})


def _body_data(body: BaseModel, new_keys: tuple[str, ...], *, create: bool) -> dict:
    """The values to store. Keys added in v2 that a PUT leaves out keep their stored value ("absent =
    unchanged": a tab or a cached app from before v2 sends none of them); a POST applies the defaults.
    Keys that existed before keep their full-replace behavior."""
    data = body.model_dump()
    if not create:
        for key in new_keys:
            if key not in body.model_fields_set:
                data.pop(key, None)
    return data


def _check_item_template(db: Session, template_id: int | None, stored: int | None) -> None:
    """A status or category template must exist and print items (target item or any). An unchanged
    link is not checked again, so an unrelated edit never fails on it."""
    if template_id is None or template_id == stored:
        return
    tpl = db.get(LabelTemplate, template_id)
    if tpl is None:
        raise HTTPException(400, "Label template not found")
    if tpl.target not in ("item", "any"):
        raise HTTPException(400, "Choose a template for items")


# ---- statuses --------------------------------------------------------------------------

class StatusIn(BaseModel):
    name: str = Field(min_length=1, max_length=100)
    color: str = Field(default="#64748b", pattern=HEX)
    icon: str = ""
    description: str = ""
    sort_order: int = 0
    is_default: bool = False
    is_closed: bool = False
    # v2 (absent on a PUT = unchanged): items with this status print this template
    label_template_id: int | None = None


STATUS_V2_KEYS = ("label_template_id",)


def status_dict(s: Status) -> dict:
    return {
        "id": s.id, "name": s.name, "color": s.color, "icon": s.icon, "description": s.description,
        "sort_order": s.sort_order, "is_default": s.is_default, "is_closed": s.is_closed,
        "label_template_id": s.label_template_id,
    }


@router.get("/statuses")
def list_statuses(db: Session = Depends(get_db), _u: User = Depends(require_viewer)):
    return [status_dict(s) for s in db.scalars(select(Status).order_by(Status.sort_order, Status.id))]


def _save_status(db: Session, s: Status, body: StatusIn, *, create: bool = False) -> Status:
    data = _body_data(body, STATUS_V2_KEYS, create=create)
    if "label_template_id" in data:
        _check_item_template(db, data["label_template_id"], s.label_template_id)
    for k, v in data.items():
        setattr(s, k, v)
    if body.is_default:
        db.flush()
        db.execute(update(Status).where(Status.id != s.id).values(is_default=False))
    return s


@router.post("/statuses")
def create_status(body: StatusIn, db: Session = Depends(get_db), _u: User = Depends(require_admin)):
    s = Status()
    db.add(s)
    _save_status(db, s, body, create=True)
    db.commit()
    return status_dict(s)


@router.put("/statuses/{status_id}")
def update_status(status_id: int, body: StatusIn, db: Session = Depends(get_db), _u: User = Depends(require_admin)):
    s = db.get(Status, status_id) or _404("Status")
    _save_status(db, s, body)
    db.commit()
    return status_dict(s)


@router.delete("/statuses/{status_id}")
def delete_status(status_id: int, replace_with: int | None = None, db: Session = Depends(get_db), _u: User = Depends(require_admin)):
    s = db.get(Status, status_id) or _404("Status")
    used = db.scalar(select(func.count()).select_from(Item).where(Item.status_id == s.id)) or 0
    if used and not replace_with:
        raise HTTPException(409, f"{used} items have this status. Choose a status to move them to.")
    if used:
        if not db.get(Status, replace_with) or replace_with == s.id:
            raise HTTPException(400, "Replacement status not found")
        db.execute(update(Item).where(Item.status_id == s.id).values(status_id=replace_with))
    db.execute(update(ItemType).where(ItemType.default_status_id == s.id).values(default_status_id=None))
    db.delete(s)
    db.commit()
    return {"ok": True}


# ---- categories ------------------------------------------------------------------------

class CategoryIn(BaseModel):
    name: str = Field(min_length=1, max_length=150)
    parent_id: int | None = None
    description: str = ""
    color: str = Field(default="", pattern=HEX)
    icon: str = ""
    fields: list[dict[str, Any]] = []
    sort_order: int = 0
    # v2 (absent on a PUT = unchanged): {{category.short}} in names and labels, and the template that
    # items in this category and its sub-categories print
    short_name: str | None = ""
    label_template_id: int | None = None


CATEGORY_V2_KEYS = ("short_name", "label_template_id")
SHORT_NAME_MAX = 16
_SHORT_NAME_BAD = re.compile(r"[{}|\r\n\x0b\x0c\x1c-\x1e\x85\u2028\u2029]")


def clean_short_name(value: str | None) -> str:
    v = (value or "").strip()
    if _SHORT_NAME_BAD.search(v):
        raise HTTPException(400, "Short name: braces, | and line breaks are not allowed")
    if len(v) > SHORT_NAME_MAX:
        raise HTTPException(400, f"Short name: at most {SHORT_NAME_MAX} characters")
    return v


def category_dict(c: Category) -> dict:
    return {
        "id": c.id, "name": c.name, "parent_id": c.parent_id, "description": c.description, "color": c.color,
        "icon": c.icon, "fields": c.fields or [], "sort_order": c.sort_order,
        "short_name": c.short_name or "", "label_template_id": c.label_template_id,
    }


@router.get("/categories")
def list_categories(db: Session = Depends(get_db), _u: User = Depends(require_viewer)):
    return [category_dict(c) for c in db.scalars(select(Category).order_by(Category.sort_order, Category.name))]


def _save_category(db: Session, c: Category, body: CategoryIn, *, create: bool = False) -> None:
    try:
        fields = validate_definitions(body.fields)
    except FieldError as exc:
        raise _field_error(exc)
    if body.parent_id is not None:
        parent = db.get(Category, body.parent_id)
        if parent is None:
            raise HTTPException(400, "Parent category not found")
        cur, seen = parent, set()
        while cur is not None and cur.id not in seen:
            if c.id is not None and cur.id == c.id:
                raise HTTPException(400, "A category cannot be inside itself")
            seen.add(cur.id)
            cur = db.get(Category, cur.parent_id) if cur.parent_id else None
    data = _body_data(body, CATEGORY_V2_KEYS, create=create)
    data["fields"] = fields
    if "short_name" in data:
        data["short_name"] = clean_short_name(data["short_name"])
    if "label_template_id" in data:
        _check_item_template(db, data["label_template_id"], c.label_template_id)
    for k, v in data.items():
        setattr(c, k, v)


@router.post("/categories")
def create_category(body: CategoryIn, db: Session = Depends(get_db), _u: User = Depends(require_admin)):
    c = Category()
    _save_category(db, c, body, create=True)
    db.add(c)
    db.commit()
    return category_dict(c)


@router.put("/categories/{category_id}")
def update_category(category_id: int, body: CategoryIn, db: Session = Depends(get_db), _u: User = Depends(require_admin)):
    c = db.get(Category, category_id) or _404("Category")
    _save_category(db, c, body)
    db.commit()
    return category_dict(c)


@router.delete("/categories/{category_id}")
def delete_category(category_id: int, db: Session = Depends(get_db), _u: User = Depends(require_admin)):
    c = db.get(Category, category_id) or _404("Category")
    used = db.scalar(select(func.count()).select_from(Item).where(Item.category_id == c.id)) or 0
    if used:
        raise HTTPException(409, f"{used} items are in this category. Move them first.")
    db.execute(update(Category).where(Category.parent_id == c.id).values(parent_id=c.parent_id))
    db.execute(update(ItemType).where(ItemType.category_id == c.id).values(category_id=None))
    db.delete(c)
    db.commit()
    return {"ok": True}


# ---- item types ------------------------------------------------------------------------

class ItemTypeIn(BaseModel):
    name: str = Field(min_length=1, max_length=150)
    description: str = ""
    icon: str = ""
    color: str = Field(default="", pattern=HEX)
    category_id: int | None = None
    tracking: str = Field(default="unit", pattern="^(unit|bulk)$")
    unit: str = Field(default="pcs", max_length=32)
    fields: list[dict[str, Any]] = []
    default_status_id: int | None = None
    label_template_id: int | None = None
    code_prefix: str = Field(default="", max_length=16)
    code_mode: str = Field(default="random", pattern="^(random|sequential)$")
    code_length: int = Field(default=7, ge=3, le=16)
    name_template: str = Field(default="", max_length=255)
    min_quantity: float | None = None
    sort_order: int = 0
    is_archived: bool = False
    # v2 (absent on a PUT = unchanged): the questions of the values asked when scanning,
    # {"inputs": [{"key": "prefix", "label": "Name prefix"}]}
    naming: dict[str, Any] | None = None


TYPE_V2_KEYS = ("naming",)


def item_type_dict(t: ItemType, db: Session | None = None) -> dict:
    out = {
        "id": t.id, "name": t.name, "description": t.description, "icon": t.icon, "color": t.color,
        "category_id": t.category_id, "tracking": t.tracking, "unit": t.unit, "fields": t.fields or [],
        "default_status_id": t.default_status_id, "label_template_id": t.label_template_id,
        "code_prefix": t.code_prefix, "code_mode": t.code_mode, "code_length": t.code_length,
        "name_template": t.name_template, "naming": read_naming(t.naming), "min_quantity": t.min_quantity,
        "sort_order": t.sort_order, "is_archived": t.is_archived,
    }
    if db is not None:
        out["identifiers"] = [identifier_dict(i) for i in list_identifiers(db, "item_type", t.id)]
    return out


def _save_type(db: Session, t: ItemType, body: ItemTypeIn, *, create: bool = False) -> None:
    try:
        fields = validate_definitions(body.fields)
    except FieldError as exc:
        raise _field_error(exc)
    template = body.name_template
    # a stored template that does not parse (literal text before v2) does not block unrelated edits
    if create or template != (t.name_template or ""):
        problems = check_template(template, mode="name")
        if problems:
            raise HTTPException(422, {"message": "Invalid automatic name", "errors": {"name_template": "; ".join(problems)}})
    prefix = body.code_prefix.strip().upper()
    if not valid_prefix(prefix):
        raise HTTPException(400, "Code prefix may use A-Z, 0-9 and . _ - (max 16)")
    if body.category_id is not None and db.get(Category, body.category_id) is None:
        raise HTTPException(400, "Category not found")
    if body.default_status_id is not None and db.get(Status, body.default_status_id) is None:
        raise HTTPException(400, "Status not found")
    if body.label_template_id is not None and db.get(LabelTemplate, body.label_template_id) is None:
        raise HTTPException(400, "Label template not found")
    data = _body_data(body, TYPE_V2_KEYS, create=create)
    # the inputs whose key the template no longer asks for are dropped on every save
    data["naming"] = normalize_naming(data["naming"] if "naming" in data else t.naming, template)
    data.update({"fields": fields, "code_prefix": prefix})
    for k, v in data.items():
        setattr(t, k, v)


@router.get("/item-types")
def list_item_types(db: Session = Depends(get_db), _u: User = Depends(require_viewer)):
    return [item_type_dict(t, db) for t in db.scalars(select(ItemType).order_by(ItemType.sort_order, ItemType.name))]


@router.post("/item-types")
def create_item_type(body: ItemTypeIn, db: Session = Depends(get_db), _u: User = Depends(require_admin)):
    t = ItemType()
    _save_type(db, t, body, create=True)
    db.add(t)
    db.commit()
    return item_type_dict(t, db)


@router.put("/item-types/{type_id}")
def update_item_type(type_id: int, body: ItemTypeIn, db: Session = Depends(get_db), _u: User = Depends(require_admin)):
    t = db.get(ItemType, type_id) or _404("Item type")
    _save_type(db, t, body)
    db.commit()
    return item_type_dict(t, db)


@router.delete("/item-types/{type_id}")
def delete_item_type(type_id: int, db: Session = Depends(get_db), _u: User = Depends(require_admin)):
    t = db.get(ItemType, type_id) or _404("Item type")
    used = db.scalar(select(func.count()).select_from(Item).where(Item.item_type_id == t.id)) or 0
    if used:
        raise HTTPException(409, f"{used} items use this type. Archive the type instead.")
    delete_entity_identifiers(db, "item_type", t.id)
    db.delete(t)
    db.commit()
    return {"ok": True}


class IdentifierIn(BaseModel):
    kind: str = "gtin"
    value: str = Field(min_length=1, max_length=255)


@router.post("/item-types/{type_id}/identifiers")
def add_type_identifier(type_id: int, body: IdentifierIn, db: Session = Depends(get_db), _u: User = Depends(require_admin)):
    t = db.get(ItemType, type_id) or _404("Item type")
    try:
        add_identifier(db, "item_type", t.id, body.kind, body.value)
    except ValueError as exc:
        raise HTTPException(400, str(exc))
    db.commit()
    return item_type_dict(t, db)


# ---- location types --------------------------------------------------------------------

class LocationTypeIn(BaseModel):
    name: str = Field(min_length=1, max_length=150)
    icon: str = ""
    color: str = Field(default="", pattern=HEX)
    fields: list[dict[str, Any]] = []
    label_template_id: int | None = None
    code_prefix: str = Field(default="L-", max_length=16)
    code_mode: str = Field(default="random", pattern="^(random|sequential)$")
    code_length: int = Field(default=6, ge=3, le=16)
    can_hold_items: bool = True
    sort_order: int = 0


def location_type_dict(t: LocationType) -> dict:
    return {
        "id": t.id, "name": t.name, "icon": t.icon, "color": t.color, "fields": t.fields or [],
        "label_template_id": t.label_template_id, "code_prefix": t.code_prefix, "code_mode": t.code_mode,
        "code_length": t.code_length, "can_hold_items": t.can_hold_items, "sort_order": t.sort_order,
    }


def _save_location_type(db: Session, t: LocationType, body: LocationTypeIn) -> None:
    try:
        fields = validate_definitions(body.fields)
    except FieldError as exc:
        raise _field_error(exc)
    prefix = body.code_prefix.strip().upper()
    if not valid_prefix(prefix):
        raise HTTPException(400, "Code prefix may use A-Z, 0-9 and . _ - (max 16)")
    if body.label_template_id is not None and db.get(LabelTemplate, body.label_template_id) is None:
        raise HTTPException(400, "Label template not found")
    data = body.model_dump()
    data.update({"fields": fields, "code_prefix": prefix})
    for k, v in data.items():
        setattr(t, k, v)


@router.get("/location-types")
def list_location_types(db: Session = Depends(get_db), _u: User = Depends(require_viewer)):
    return [location_type_dict(t) for t in db.scalars(select(LocationType).order_by(LocationType.sort_order, LocationType.name))]


@router.post("/location-types")
def create_location_type(body: LocationTypeIn, db: Session = Depends(get_db), _u: User = Depends(require_admin)):
    t = LocationType()
    _save_location_type(db, t, body)
    db.add(t)
    db.commit()
    return location_type_dict(t)


@router.put("/location-types/{type_id}")
def update_location_type(type_id: int, body: LocationTypeIn, db: Session = Depends(get_db), _u: User = Depends(require_admin)):
    t = db.get(LocationType, type_id) or _404("Location type")
    _save_location_type(db, t, body)
    db.commit()
    return location_type_dict(t)


@router.delete("/location-types/{type_id}")
def delete_location_type(type_id: int, db: Session = Depends(get_db), _u: User = Depends(require_admin)):
    t = db.get(LocationType, type_id) or _404("Location type")
    used = db.scalar(select(func.count()).select_from(Location).where(Location.location_type_id == t.id)) or 0
    if used:
        raise HTTPException(409, f"{used} locations use this type.")
    db.delete(t)
    db.commit()
    return {"ok": True}


def _404(what: str):
    raise HTTPException(404, f"{what} not found")
