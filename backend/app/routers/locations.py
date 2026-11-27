from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from ..db import get_db
from ..deps import require_editor, require_viewer
from ..models import Item, Location, User
from ..services.attachments import delete_entity_attachments
from ..services.events import record
from ..services.fields import FieldError
from ..services.identifiers import add_identifier
from ..services.locations import (
    LocationError,
    create_location,
    delete_location,
    location_counts,
    location_dict,
    refresh_search_text,
    update_location,
)
from ..services.refs import Refs

router = APIRouter(prefix="/api/locations")


def _err(exc: Exception) -> HTTPException:
    if isinstance(exc, FieldError):
        return HTTPException(422, {"message": "Please check the fields", "errors": exc.errors})
    return HTTPException(400, str(exc))


def _child_counts(db: Session, ids: list[int]) -> tuple[dict[int, int], dict[int, int]]:
    if not ids:
        return {}, {}
    children = dict(
        db.execute(select(Location.parent_id, func.count()).where(Location.parent_id.in_(ids)).group_by(Location.parent_id)).all()
    )
    items = dict(
        db.execute(
            select(Item.location_id, func.count())
            .where(Item.location_id.in_(ids), Item.is_archived.is_(False))
            .group_by(Item.location_id)
        ).all()
    )
    return children, items


@router.get("")
def list_locations(
    parent_id: int | None = None,
    q: str | None = None,
    type_id: int | None = None,
    archived: bool = False,
    limit: int = 500,
    db: Session = Depends(get_db),
    _u: User = Depends(require_viewer),
):
    refs = Refs(db)
    stmt = select(Location)
    if not archived:
        stmt = stmt.where(Location.is_archived.is_(False))
    if type_id:
        stmt = stmt.where(Location.location_type_id == type_id)
    if q and q.strip():
        for term in q.lower().split():
            stmt = stmt.where(Location.search_text.contains(term, autoescape=True))
        stmt = stmt.order_by(Location.name).limit(min(limit, 200))
    else:
        stmt = stmt.where(Location.parent_id == parent_id if parent_id else Location.parent_id.is_(None))
        stmt = stmt.order_by(Location.name).limit(min(limit, 2000))
    rows = list(db.scalars(stmt))
    children, items = _child_counts(db, [r.id for r in rows])
    return [
        {**location_dict(r, refs), "child_count": children.get(r.id, 0), "item_count": items.get(r.id, 0)}
        for r in rows
    ]


@router.get("/tree")
def location_tree(db: Session = Depends(get_db), _u: User = Depends(require_viewer)):
    rows = db.execute(
        select(Location.id, Location.parent_id, Location.name, Location.code, Location.location_type_id, Location.is_archived)
        .order_by(Location.name)
    ).all()
    return [
        {"id": r[0], "parent_id": r[1], "name": r[2], "code": r[3], "type_id": r[4], "is_archived": r[5]} for r in rows
    ]


@router.get("/{location_id}")
def get_location(location_id: int, db: Session = Depends(get_db), _u: User = Depends(require_viewer)):
    refs = Refs(db)
    loc = db.get(Location, location_id)
    if loc is None:
        raise HTTPException(404, "Location not found")
    kids = list(db.scalars(select(Location).where(Location.parent_id == loc.id).order_by(Location.name)))
    children, items = _child_counts(db, [k.id for k in kids])
    return {
        **location_dict(loc, refs, detail=True, db=db),
        "counts": location_counts(db, loc),
        "children": [
            {**location_dict(k, refs), "child_count": children.get(k.id, 0), "item_count": items.get(k.id, 0)}
            for k in kids
        ],
    }


class LocationIn(BaseModel):
    name: str = Field(min_length=1, max_length=200)
    location_type_id: int | None = None
    parent_id: int | None = None
    code: str | None = None
    description: str = ""
    attributes: dict[str, Any] = {}


@router.post("")
def create(body: LocationIn, db: Session = Depends(get_db), user: User = Depends(require_editor)):
    refs = Refs(db)
    try:
        loc = create_location(
            db, refs, user, name=body.name, location_type_id=body.location_type_id, parent_id=body.parent_id,
            code=body.code, description=body.description, attributes=body.attributes,
        )
        db.commit()
    except (LocationError, FieldError, ValueError) as exc:
        db.rollback()
        raise _err(exc)
    except IntegrityError:
        db.rollback()
        raise HTTPException(409, "That code is already in use")
    refs.reset_locations()
    return location_dict(loc, refs, detail=True, db=db)


class LocationPatch(BaseModel):
    name: str | None = None
    location_type_id: int | None = None
    parent_id: int | None = None
    description: str | None = None
    attributes: dict[str, Any] | None = None
    is_archived: bool | None = None


@router.patch("/{location_id}")
def patch(location_id: int, body: LocationPatch, db: Session = Depends(get_db), user: User = Depends(require_editor)):
    refs = Refs(db)
    loc = db.get(Location, location_id)
    if loc is None:
        raise HTTPException(404, "Location not found")
    changes = body.model_dump(exclude_unset=True)
    try:
        update_location(db, refs, user, loc, changes)
        db.commit()
    except (LocationError, FieldError, ValueError) as exc:
        db.rollback()
        raise _err(exc)
    refs.reset_locations()
    return location_dict(loc, refs, detail=True, db=db)


@router.delete("/{location_id}")
def delete(location_id: int, db: Session = Depends(get_db), user: User = Depends(require_editor)):
    refs = Refs(db)
    loc = db.get(Location, location_id)
    if loc is None:
        raise HTTPException(404, "Location not found")
    try:
        delete_entity_attachments(db, "location", loc.id)
        delete_location(db, refs, user, loc)
        db.commit()
    except LocationError as exc:
        db.rollback()
        raise HTTPException(409, str(exc))
    return {"ok": True}


class IdentifierIn(BaseModel):
    kind: str = "other"
    value: str = Field(min_length=1, max_length=255)


@router.post("/{location_id}/identifiers")
def add_location_identifier(location_id: int, body: IdentifierIn, db: Session = Depends(get_db), user: User = Depends(require_editor)):
    refs = Refs(db)
    loc = db.get(Location, location_id)
    if loc is None:
        raise HTTPException(404, "Location not found")
    try:
        ident = add_identifier(db, "location", loc.id, body.kind, body.value)
    except ValueError as exc:
        raise HTTPException(400, str(exc))
    db.flush()
    record(db, "location", loc.id, "identifier", user=user, summary=f"Added {ident.kind}: {ident.value}")
    refresh_search_text(db, loc)
    db.commit()
    return location_dict(loc, refs, detail=True, db=db)
