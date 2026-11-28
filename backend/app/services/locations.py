from __future__ import annotations

from datetime import datetime
from typing import Any

from sqlalchemy import func, literal, select, update
from sqlalchemy.orm import Session

from ..models import Item, Location, User
from .codes import claim_code, generate_code
from .events import record
from .fields import display_value, validate_values
from .identifiers import delete_entity_identifiers, identifier_dict, list_identifiers, sync_field_identifiers
from .refs import Refs


class LocationError(ValueError):
    pass


def refresh_search_text(db: Session, loc: Location) -> None:
    parts = [loc.name, loc.code, loc.description or ""]
    parts += [display_value(v) for v in (loc.attributes or {}).values()]
    parts += [i.value for i in list_identifiers(db, "location", loc.id)]
    loc.search_text = " ".join(p for p in parts if p).lower()


def location_dict(loc: Location, refs: Refs, *, detail: bool = False, db: Session | None = None) -> dict:
    out: dict[str, Any] = {
        "id": loc.id,
        "code": loc.code,
        "name": loc.name,
        "parent_id": loc.parent_id,
        "type": refs.location_type_short(loc.location_type_id),
        "path": refs.locations.path_str(loc.parent_id),
        "full_path": refs.locations.path_str(loc.id) or loc.name,
        "is_archived": loc.is_archived,
        "updated_at": loc.updated_at.isoformat() if loc.updated_at else None,
    }
    if detail:
        out.update(
            {
                "description": loc.description,
                "attributes": loc.attributes or {},
                "fields": refs.location_fields(loc.location_type_id),
                "breadcrumb": refs.locations.breadcrumb(loc.id),
                "created_at": loc.created_at.isoformat() if loc.created_at else None,
                "identifiers": [identifier_dict(i) for i in list_identifiers(db, "location", loc.id)] if db else [],
            }
        )
    return out


def _check_parent(refs: Refs, parent_id: int | None) -> Location | None:
    if parent_id is None:
        return None
    parent = refs.db.get(Location, parent_id)
    if parent is None:
        raise LocationError("Parent location not found")
    return parent


def create_location(
    db: Session,
    refs: Refs,
    user: User | None,
    *,
    name: str,
    location_type_id: int | None,
    parent_id: int | None = None,
    code: str | None = None,
    description: str = "",
    attributes: dict | None = None,
    op_id: str | None = None,
    occurred_at: datetime | None = None,
) -> Location:
    name = (name or "").strip()
    if not name:
        raise LocationError("Name is required")
    lt = refs.location_types.get(location_type_id) if location_type_id else None
    if location_type_id and lt is None:
        raise LocationError("Location type not found")
    parent = _check_parent(refs, parent_id)
    fields = refs.location_fields(location_type_id)
    attrs = validate_values(fields, attributes or {}, check_required=True)
    if code:
        final_code = claim_code(db, code)
    else:
        final_code = generate_code(
            db, lt.code_prefix if lt else "L-", lt.code_mode if lt else "random", lt.code_length if lt else 6
        )
    loc = Location(
        code=final_code,
        name=name,
        location_type_id=location_type_id,
        parent_id=parent.id if parent else None,
        description=description or "",
        attributes=attrs,
        path="/",
    )
    db.add(loc)
    db.flush()
    loc.path = f"{parent.path if parent else '/'}{loc.id}/"
    sync_field_identifiers(db, "location", loc.id, fields, attrs)
    refresh_search_text(db, loc)
    refs.reset_locations()
    record(
        db,
        "location",
        loc.id,
        "created",
        user=user,
        summary=f"Created in {refs.locations.path_str(loc.parent_id) or 'top level'}",
        data={"parent_id": loc.parent_id},
        op_id=op_id,
        occurred_at=occurred_at,
    )
    return loc


def move_location(
    db: Session,
    refs: Refs,
    user: User | None,
    loc: Location,
    new_parent_id: int | None,
    *,
    workflow_id: int | None = None,
    op_id: str | None = None,
    occurred_at: datetime | None = None,
) -> bool:
    if new_parent_id == loc.parent_id:
        return False
    parent = _check_parent(refs, new_parent_id)
    if parent is not None and (parent.id == loc.id or parent.path.startswith(loc.path)):
        raise LocationError("A location cannot be moved inside itself")
    old_path = loc.path
    new_path = f"{parent.path if parent else '/'}{loc.id}/"
    from_label = refs.locations.path_str(loc.parent_id) or "top level"
    db.execute(
        update(Location)
        .where(Location.path.startswith(old_path))
        .values(path=literal(new_path) + func.substr(Location.path, len(old_path) + 1))
        .execution_options(synchronize_session=False)
    )
    old_parent = loc.parent_id
    loc.parent_id = parent.id if parent else None
    loc.path = new_path
    refs.reset_locations()
    to_label = refs.locations.path_str(loc.parent_id) or "top level"
    record(
        db,
        "location",
        loc.id,
        "moved",
        user=user,
        summary=f"Moved from {from_label} to {to_label}",
        data={"from": old_parent, "to": loc.parent_id, "from_path": from_label, "to_path": to_label},
        workflow_id=workflow_id,
        op_id=op_id,
        occurred_at=occurred_at,
    )
    return True


def update_location(db: Session, refs: Refs, user: User | None, loc: Location, changes: dict) -> None:
    diffs: dict[str, list] = {}
    if "name" in changes and changes["name"] is not None:
        name = changes["name"].strip()
        if not name:
            raise LocationError("Name is required")
        if name != loc.name:
            diffs["name"] = [loc.name, name]
            loc.name = name
    if "description" in changes and changes["description"] is not None and changes["description"] != loc.description:
        diffs["description"] = [loc.description, changes["description"]]
        loc.description = changes["description"]
    type_changed = "location_type_id" in changes and changes["location_type_id"] != loc.location_type_id
    if type_changed:
        if changes["location_type_id"] and changes["location_type_id"] not in refs.location_types:
            raise LocationError("Location type not found")
        diffs["type"] = [loc.location_type_id, changes["location_type_id"]]
        loc.location_type_id = changes["location_type_id"]
    if "attributes" in changes or type_changed:
        fields = refs.location_fields(loc.location_type_id)
        new_attrs = validate_values(fields, changes.get("attributes", loc.attributes) or {}, check_required=True)
        if new_attrs != (loc.attributes or {}):
            diffs["attributes"] = [loc.attributes or {}, new_attrs]
            loc.attributes = new_attrs
        sync_field_identifiers(db, "location", loc.id, fields, new_attrs)
    if "is_archived" in changes and changes["is_archived"] is not None and changes["is_archived"] != loc.is_archived:
        loc.is_archived = bool(changes["is_archived"])
        record(db, "location", loc.id, "archived" if loc.is_archived else "restored", user=user)
    if "parent_id" in changes:
        move_location(db, refs, user, loc, changes["parent_id"])
    refresh_search_text(db, loc)
    refs.reset_locations()
    if diffs:
        record(db, "location", loc.id, "updated", user=user, summary="Edited " + ", ".join(diffs), data={"changes": diffs})


def location_counts(db: Session, loc: Location) -> dict:
    sub = select(Location.id).where(Location.path.startswith(loc.path))
    return {
        "children": db.scalar(select(func.count()).select_from(Location).where(Location.parent_id == loc.id)) or 0,
        "items_here": db.scalar(select(func.count()).select_from(Item).where(Item.location_id == loc.id, Item.is_archived.is_(False))) or 0,
        "items_total": db.scalar(
            select(func.count()).select_from(Item).where(Item.location_id.in_(sub), Item.is_archived.is_(False))
        )
        or 0,
    }


def delete_location(db: Session, refs: Refs, user: User | None, loc: Location) -> None:
    children = db.scalar(select(func.count()).select_from(Location).where(Location.parent_id == loc.id)) or 0
    items = db.scalar(select(func.count()).select_from(Item).where(Item.location_id == loc.id)) or 0
    if children or items:
        raise LocationError(
            f"Location is not empty ({children} sub-locations, {items} items). Move or delete them first, or archive it."
        )
    delete_entity_identifiers(db, "location", loc.id)
    record(db, "location", loc.id, "deleted", user=user, summary=f"Deleted {loc.name} ({loc.code})")
    db.delete(loc)
    refs.reset_locations()
