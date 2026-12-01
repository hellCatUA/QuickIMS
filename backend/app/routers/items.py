from __future__ import annotations

import csv
import io
from datetime import datetime, timezone
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field
from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from ..db import get_db
from ..deps import require_admin, require_editor, require_viewer
from ..models import Identifier, Item, ItemType, Location, User
from ..services.attachments import delete_entity_attachments
from ..services.events import record
from ..services.fields import FieldError, display_value
from ..services.identifiers import add_identifier
from ..services.items import (
    ItemError,
    NoNameRule,
    create_item,
    delete_item,
    item_dict,
    refresh_search_text,
    update_item,
)
from ..services.naming import clean_name_input, has_rule, item_name, latest_name_input
from ..services.refs import Refs

router = APIRouter(prefix="/api")

SORTS = {
    "updated": Item.updated_at.desc(),
    "-updated": Item.updated_at.asc(),
    "created": Item.created_at.desc(),
    "name": Item.name.asc(),
    "-name": Item.name.desc(),
    "code": Item.code.asc(),
    "status": Item.status_id.asc(),
}


def _err(exc: Exception) -> HTTPException:
    if isinstance(exc, NoNameRule):
        return HTTPException(422, str(exc))
    if isinstance(exc, FieldError):
        return HTTPException(422, {"message": "Please check the fields", "errors": exc.errors})
    if isinstance(exc, IntegrityError):
        return HTTPException(409, "That code is already in use")
    return HTTPException(400, str(exc))


def _users(db: Session, ids) -> dict[int, User]:
    ids = {i for i in ids if i}
    return {u.id: u for u in db.scalars(select(User).where(User.id.in_(ids)))} if ids else {}


def _filtered(
    db: Session,
    refs: Refs,
    q: str | None,
    type_id: int | None,
    category_id: int | None,
    status_id: list[int] | None,
    location_id: int | None,
    recursive: bool,
    include_closed: bool,
    archived: bool,
    assigned: bool | None,
    no_location: bool = False,
    low_stock: bool = False,
):
    stmt = select(Item)
    if low_stock:
        stmt = stmt.join(ItemType, ItemType.id == Item.item_type_id).where(
            ItemType.tracking == "bulk", ItemType.min_quantity.is_not(None), Item.quantity < ItemType.min_quantity
        )
    stmt = stmt.where(Item.is_archived.is_(archived))
    if q and q.strip():
        for term in q.lower().split():
            stmt = stmt.where(Item.search_text.contains(term, autoescape=True))
    if type_id:
        stmt = stmt.where(Item.item_type_id == type_id)
    if category_id:
        stmt = stmt.where(Item.category_id.in_(refs.category_descendants(category_id)))
    if status_id:
        stmt = stmt.where(Item.status_id.in_(status_id))
    elif not include_closed:
        closed = [s.id for s in refs.statuses.values() if s.is_closed]
        if closed:
            stmt = stmt.where((Item.status_id.is_(None)) | (Item.status_id.not_in(closed)))
    if location_id:
        loc = db.get(Location, location_id)
        if loc is None:
            raise HTTPException(404, "Location not found")
        if recursive:
            stmt = stmt.where(Item.location_id.in_(select(Location.id).where(Location.path.startswith(loc.path))))
        else:
            stmt = stmt.where(Item.location_id == loc.id)
    if no_location:
        stmt = stmt.where(Item.location_id.is_(None))
    if assigned is True:
        stmt = stmt.where(Item.assignee_name.is_not(None))
    elif assigned is False:
        stmt = stmt.where(Item.assignee_name.is_(None))
    return stmt


@router.get("/items")
def list_items(
    q: str | None = None,
    type_id: int | None = None,
    category_id: int | None = None,
    status_id: list[int] | None = Query(None),
    location_id: int | None = None,
    recursive: bool = True,
    include_closed: bool = False,
    archived: bool = False,
    assigned: bool | None = None,
    no_location: bool = False,
    low_stock: bool = False,
    sort: str = "updated",
    page: int = 1,
    per_page: int = 50,
    db: Session = Depends(get_db),
    _u: User = Depends(require_viewer),
):
    refs = Refs(db)
    stmt = _filtered(db, refs, q, type_id, category_id, status_id, location_id, recursive, include_closed, archived, assigned, no_location, low_stock)
    total = db.scalar(select(func.count()).select_from(stmt.subquery())) or 0
    per_page = max(1, min(per_page, 500))
    page = max(1, page)
    rows = db.scalars(stmt.order_by(SORTS.get(sort, SORTS["updated"]), Item.id.desc()).offset((page - 1) * per_page).limit(per_page))
    return {"items": [item_dict(i, refs) for i in rows], "total": total, "page": page, "per_page": per_page}


@router.get("/items/export.csv")
def export_items(
    q: str | None = None,
    type_id: int | None = None,
    category_id: int | None = None,
    status_id: list[int] | None = Query(None),
    location_id: int | None = None,
    recursive: bool = True,
    include_closed: bool = True,
    archived: bool = False,
    db: Session = Depends(get_db),
    _u: User = Depends(require_viewer),
):
    refs = Refs(db)
    stmt = _filtered(db, refs, q, type_id, category_id, status_id, location_id, recursive, include_closed, archived, None)
    items = list(db.scalars(stmt.order_by(Item.id)))
    keys: list[str] = []
    for it in items:
        for k in (it.attributes or {}):
            if k not in keys:
                keys.append(k)
    ident_rows = db.execute(
        select(Identifier.entity_id, Identifier.kind, Identifier.value).where(
            Identifier.entity_type == "item", Identifier.entity_id.in_([i.id for i in items] or [0])
        )
    ).all()
    idents: dict[int, dict[str, list[str]]] = {}
    kinds: list[str] = []
    for eid, kind, value in ident_rows:
        idents.setdefault(eid, {}).setdefault(kind, []).append(value)
        if kind not in kinds:
            kinds.append(kind)
    buf = io.StringIO()
    w = csv.writer(buf)
    w.writerow(["code", "name", "type", "category", "status", "location", "location_code", "quantity", "unit",
                "assignee", "notes", "created_at", "updated_at"] + [f"field:{k}" for k in keys] + [f"id:{k}" for k in kinds])
    for it in items:
        t = refs.types.get(it.item_type_id)
        s = refs.statuses.get(it.status_id) if it.status_id else None
        loc = refs.locations.get(it.location_id)
        w.writerow(
            [it.code, it.name, t.name if t else "", refs.category_path(it.category_id), s.name if s else "",
             refs.locations.path_str(it.location_id), loc.code if loc else "", it.quantity, t.unit if t else "",
             it.assignee_name or "", it.notes or "", it.created_at.isoformat(), it.updated_at.isoformat()]
            + [display_value((it.attributes or {}).get(k)) for k in keys]
            + ["; ".join(idents.get(it.id, {}).get(k, [])) for k in kinds]
        )
    data = "﻿" + buf.getvalue()  # BOM so Excel opens UTF-8 correctly
    stamp = datetime.now().strftime("%Y%m%d-%H%M")
    return StreamingResponse(
        iter([data.encode("utf-8")]),
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": f'attachment; filename="quickims-items-{stamp}.csv"'},
    )


@router.get("/items/{item_id}")
def get_item(item_id: int, db: Session = Depends(get_db), _u: User = Depends(require_viewer)):
    refs = Refs(db)
    item = db.get(Item, item_id)
    if item is None:
        raise HTTPException(404, "Item not found")
    return item_dict(item, refs, detail=True, db=db, users=_users(db, [item.created_by_id, item.updated_by_id]))


class IdentIn(BaseModel):
    kind: str = "other"
    value: str = Field(min_length=1, max_length=255)


class ItemIn(BaseModel):
    item_type_id: int
    name: str | None = None
    code: str | None = None
    category_id: int | None = None
    status_id: int | None = None
    location_id: int | None = None
    quantity: float | None = None
    attributes: dict[str, Any] = {}
    notes: str = ""
    identifiers: list[IdentIn] = []
    assignee_name: str | None = None
    merge: bool = False
    # the values asked when scanning ({{input.<key>}} of the type's automatic name)
    name_input: dict[str, Any] = {}


@router.post("/items")
def create(body: ItemIn, db: Session = Depends(get_db), user: User = Depends(require_editor)):
    refs = Refs(db)
    for attempt in range(3):
        try:
            item, merged = create_item(
                db, refs, user, **body.model_dump(exclude={"identifiers"}),
                identifiers=[i.model_dump() for i in body.identifiers],
            )
            db.commit()
            break
        except IntegrityError as exc:
            db.rollback()
            refs = Refs(db)
            if body.code or attempt == 2:
                raise _err(exc)
        except (ItemError, FieldError, ValueError) as exc:
            db.rollback()
            raise _err(exc)
    return {**item_dict(item, refs, detail=True, db=db), "merged": merged}


class ItemPatch(BaseModel):
    name: str | None = None
    item_type_id: int | None = None
    category_id: int | None = None
    status_id: int | None = None
    location_id: int | None = None
    quantity: float | None = None
    attributes: dict[str, Any] | None = None
    notes: str | None = None
    assignee_name: str | None = None
    due_at: str | None = None
    is_archived: bool | None = None
    note: str | None = None
    # Auto-name: rename from the type's rule after the other changes ("name" is then ignored)
    auto_name: bool | None = None
    name_input: dict[str, Any] | None = None


@router.patch("/items/{item_id}")
def patch(item_id: int, body: ItemPatch, db: Session = Depends(get_db), user: User = Depends(require_editor)):
    refs = Refs(db)
    item = db.get(Item, item_id)
    if item is None:
        raise HTTPException(404, "Item not found")
    changes = body.model_dump(exclude_unset=True)
    note = changes.pop("note", None)
    try:
        update_item(db, refs, user, item, changes, note=note)
        db.commit()
    except (ItemError, FieldError, ValueError) as exc:
        db.rollback()
        raise _err(exc)
    return item_dict(item, refs, detail=True, db=db, users=_users(db, [item.created_by_id, item.updated_by_id]))


@router.delete("/items/{item_id}")
def delete(item_id: int, db: Session = Depends(get_db), user: User = Depends(require_admin)):
    refs = Refs(db)
    item = db.get(Item, item_id)
    if item is None:
        raise HTTPException(404, "Item not found")
    delete_entity_attachments(db, "item", item.id)
    delete_item(db, refs, user, item)
    db.commit()
    return {"ok": True}


class BulkIn(BaseModel):
    ids: list[int] = Field(min_length=1, max_length=2000)
    action: str = Field(pattern="^(move|status|assign|return|archive|restore|delete|set_field|auto_name)$")
    location_id: int | None = None
    status_id: int | None = None
    assignee_name: str | None = None
    due_at: str | None = None
    field_key: str | None = None
    field_value: Any = None
    note: str | None = None
    # auto_name: values for the asked questions (an empty one keeps each item's own) and a dry run
    name_input: dict[str, Any] = {}
    dry_run: bool = False


def _bulk_auto_name(db: Session, refs: Refs, user: User, body: BulkIn) -> dict:
    """Rename the selected items from their types' rules. An item whose type has no rule, or whose
    name stays the same, is unchanged. The dry run lists old and new names and writes nothing."""
    order = list(dict.fromkeys(body.ids))
    items = {i.id: i for i in db.scalars(select(Item).where(Item.id.in_(order)))}
    given = {k: v for k, v in clean_name_input(body.name_input).items() if v != ""}
    now = datetime.now(timezone.utc)
    if body.dry_run:
        preview = []
        for item_id in order:
            item = items.get(item_id)
            if item is None:
                continue
            new, rule = item_name(db, refs, item, {**latest_name_input(db, item.id), **given}, today=now)
            preview.append({"id": item.id, "code": item.code, "old": item.name, "new": new, "rule": rule})
        db.rollback()
        return {"preview": preview, "done": 0, "unchanged": 0, "errors": [], "rolled_back": False}
    done = unchanged = 0
    for item_id in order:
        item = items.get(item_id)
        if item is None:
            continue
        if not has_rule(refs.types.get(item.item_type_id)):
            unchanged += 1
            continue
        before = item.name
        try:
            update_item(db, refs, user, item, {"auto_name": True, "name_input": given or None}, occurred_at=now)
            db.flush()
        except (ItemError, FieldError, ValueError) as exc:
            db.rollback()
            return {"done": 0, "unchanged": 0, "errors": [{"id": item.id, "code": item.code, "error": str(exc)}],
                    "rolled_back": True}
        if item.name != before:
            done += 1
        else:
            unchanged += 1
    db.commit()
    return {"done": done, "unchanged": unchanged, "errors": [], "rolled_back": False}


@router.post("/items/bulk")
def bulk(body: BulkIn, db: Session = Depends(get_db), user: User = Depends(require_editor)):
    refs = Refs(db)
    if body.action == "delete" and user.role != "admin":
        raise HTTPException(403, "Only administrators can delete items")
    if body.action == "auto_name":
        return _bulk_auto_name(db, refs, user, body)
    items = list(db.scalars(select(Item).where(Item.id.in_(body.ids))))
    done, errors = 0, []
    for item in items:
        try:
            if body.action == "move":
                update_item(db, refs, user, item, {"location_id": body.location_id}, note=body.note)
            elif body.action == "status":
                if not body.status_id:
                    raise ItemError("Choose a status")
                update_item(db, refs, user, item, {"status_id": body.status_id}, note=body.note)
            elif body.action == "assign":
                if not (body.assignee_name or "").strip():
                    raise ItemError("Enter a name")
                update_item(db, refs, user, item, {"assignee_name": body.assignee_name, "due_at": body.due_at}, note=body.note)
            elif body.action == "return":
                update_item(db, refs, user, item, {"assignee_name": None}, note=body.note)
            elif body.action in ("archive", "restore"):
                update_item(db, refs, user, item, {"is_archived": body.action == "archive"}, note=body.note)
            elif body.action == "set_field":
                if not body.field_key:
                    raise ItemError("Choose a field")
                update_item(db, refs, user, item, {"attributes_merge": {body.field_key: body.field_value}}, note=body.note)
            elif body.action == "delete":
                delete_entity_attachments(db, "item", item.id)
                delete_item(db, refs, user, item)
            db.flush()
            done += 1
        except (ItemError, FieldError, ValueError) as exc:
            db.rollback()
            refs = Refs(db)
            errors.append({"id": item.id, "code": item.code, "error": str(exc)})
            # earlier successful changes were rolled back together with this one: stop here
            return {"done": 0, "errors": errors, "rolled_back": True}
    db.commit()
    return {"done": done, "errors": errors, "rolled_back": False}


@router.post("/items/{item_id}/identifiers")
def add_item_identifier(item_id: int, body: IdentIn, db: Session = Depends(get_db), user: User = Depends(require_editor)):
    refs = Refs(db)
    item = db.get(Item, item_id)
    if item is None:
        raise HTTPException(404, "Item not found")
    try:
        ident = add_identifier(db, "item", item.id, body.kind, body.value)
    except ValueError as exc:
        raise HTTPException(400, str(exc))
    db.flush()
    record(db, "item", item.id, "identifier", user=user, summary=f"Added {ident.kind}: {ident.value}",
           data={"kind": ident.kind, "value": ident.value})
    refresh_search_text(db, refs, item)
    db.commit()
    return item_dict(item, refs, detail=True, db=db)


@router.delete("/identifiers/{identifier_id}")
def delete_identifier(identifier_id: int, db: Session = Depends(get_db), user: User = Depends(require_editor)):
    ident = db.get(Identifier, identifier_id)
    if ident is None:
        raise HTTPException(404, "Identifier not found")
    if ident.entity_type == "item_type" and user.role != "admin":
        raise HTTPException(403, "Only administrators can change item types")
    if ident.source.startswith("field:"):
        raise HTTPException(400, "This code comes from a field - edit the field instead")
    if ident.entity_type in ("item", "location"):
        record(db, ident.entity_type, ident.entity_id, "identifier_removed", user=user,
               summary=f"Removed {ident.kind}: {ident.value}", data={"kind": ident.kind, "value": ident.value})
    db.delete(ident)
    db.flush()
    if ident.entity_type == "item":
        item = db.get(Item, ident.entity_id)
        if item:
            refresh_search_text(db, Refs(db), item)
    db.commit()
    return {"ok": True}
