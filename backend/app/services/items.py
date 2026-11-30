from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from ..models import Item, Location, User
from .codes import claim_code, generate_code
from .events import record
from .fields import display_value, validate_values
from .identifiers import (
    add_identifier,
    delete_entity_identifiers,
    identifier_dict,
    list_identifiers,
    sync_field_identifiers,
)
from .naming import clean_name_input, has_rule, latest_name_input, render_name
from .refs import Refs


class ItemError(ValueError):
    pass


class NoNameRule(ItemError):
    """Auto-name on an item whose type has no automatic name (HTTP 422)."""


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _round_qty(q: float) -> float:
    q = round(float(q), 4)
    return int(q) if float(q).is_integer() else q


def refresh_search_text(db: Session, refs: Refs, item: Item) -> None:
    parts = [item.name, item.code, item.notes or "", item.assignee_name or ""]
    parts += [display_value(v) for v in (item.attributes or {}).values()]
    parts += [i.value for i in list_identifiers(db, "item", item.id)]
    t = refs.types.get(item.item_type_id)
    if t:
        parts.append(t.name)
    item.search_text = " ".join(p for p in parts if p).lower()


def item_dict(item: Item, refs: Refs, *, detail: bool = False, db: Session | None = None, users: dict | None = None) -> dict:
    t = refs.types.get(item.item_type_id)
    out: dict[str, Any] = {
        "id": item.id,
        "code": item.code,
        "name": item.name,
        "quantity": _round_qty(item.quantity or 0),
        "unit": t.unit if t else "pcs",
        "tracking": t.tracking if t else "unit",
        "type": refs.type_short(item.item_type_id),
        "status": refs.status_short(item.status_id),
        "category": refs.category_short(item.category_id),
        "location": refs.locations.short(item.location_id),
        "assignee": (
            {
                "name": item.assignee_name,
                "user_id": item.assignee_user_id,
                "assigned_at": item.assigned_at.isoformat() if item.assigned_at else None,
                "due_at": item.due_at.isoformat() if item.due_at else None,
            }
            if item.assignee_name
            else None
        ),
        "attributes": item.attributes or {},
        "is_archived": item.is_archived,
        "low_stock": bool(t and t.tracking == "bulk" and t.min_quantity is not None and (item.quantity or 0) < t.min_quantity),
        "created_at": item.created_at.isoformat() if item.created_at else None,
        "updated_at": item.updated_at.isoformat() if item.updated_at else None,
    }
    if detail:
        users = users or {}
        cu = users.get(item.created_by_id)
        uu = users.get(item.updated_by_id)
        out.update(
            {
                "notes": item.notes,
                "fields": refs.item_fields(item.item_type_id, item.category_id),
                "identifiers": [identifier_dict(i) for i in list_identifiers(db, "item", item.id)] if db else [],
                "location_breadcrumb": refs.locations.breadcrumb(item.location_id),
                "status_changed_at": item.status_changed_at.isoformat() if item.status_changed_at else None,
                "created_by": (cu.display_name or cu.username) if cu else None,
                "updated_by": (uu.display_name or uu.username) if uu else None,
                # the values asked when scanning that its name was made with (the newest recorded)
                "name_input": latest_name_input(db, item.id) if db else {},
            }
        )
    return out


def _check_location(db: Session, location_id: int | None) -> Location | None:
    if location_id is None:
        return None
    loc = db.get(Location, location_id)
    if loc is None:
        raise ItemError("Location not found")
    return loc


def _apply_defaults(fields: list[dict], attrs: dict) -> dict:
    out = dict(attrs or {})
    for f in fields:
        if f.get("default") not in (None, "") and out.get(f["key"]) in (None, ""):
            out[f["key"]] = f["default"]
    return out


def _rule_name(db: Session, refs: Refs, item: Item, input: dict, when: datetime) -> str:
    """The name the type's rule gives this item now, read like a label reads it (its stored code,
    identifiers by id and lookup mirrors; flush first). The date is the op's date; no org."""
    from .fieldctx import item_context

    t = refs.types[item.item_type_id]
    return render_name(t.name_template, item_context(db, refs, item, "", input=input, today=when), t.name)


def create_item(
    db: Session,
    refs: Refs,
    user: User | None,
    *,
    item_type_id: int,
    name: str | None = None,
    code: str | None = None,
    category_id: int | None = None,
    status_id: int | None = None,
    location_id: int | None = None,
    quantity: float | None = None,
    attributes: dict | None = None,
    notes: str = "",
    identifiers: list[dict] | None = None,
    assignee_name: str | None = None,
    merge: bool = False,
    workflow_id: int | None = None,
    op_id: str | None = None,
    occurred_at: datetime | None = None,
    event_note: str | None = None,
    name_input: dict | None = None,
) -> tuple[Item, bool]:
    """Create an item (or add the quantity to matching stock with merge). A typed name wins over the
    type's rule, which wins over the type name; the rule is rendered after the code, the given
    identifiers and the lookup mirrors are stored, with the asked values ``name_input``."""
    t = refs.types.get(item_type_id)
    if t is None:
        raise ItemError("Item type not found")
    if t.is_archived:
        raise ItemError(f"Item type '{t.name}' is archived")
    cat_id = category_id if category_id is not None else t.category_id
    if cat_id is not None and cat_id not in refs.categories:
        raise ItemError("Category not found")
    fields = refs.item_fields(t.id, cat_id)
    attrs = validate_values(fields, _apply_defaults(fields, attributes or {}), check_required=True)
    sid = status_id if status_id is not None else refs.default_status_id(t)
    if sid is not None and sid not in refs.statuses:
        raise ItemError("Status not found")
    loc = _check_location(db, location_id)
    if t.tracking == "bulk":
        qty = float(quantity) if quantity is not None else 1.0
        if qty <= 0:
            raise ItemError("Quantity must be greater than zero")
    else:
        qty = 1.0
    when = occurred_at or _now()

    if t.tracking == "bulk" and merge and loc is not None and not code:
        existing = db.scalars(
            select(Item).where(
                Item.item_type_id == t.id,
                Item.location_id == loc.id,
                Item.status_id == sid,
                Item.is_archived.is_(False),
            )
        ).all()
        for ex in existing:
            if (ex.attributes or {}) == attrs:
                before = ex.quantity
                ex.quantity = _round_qty(before + qty)
                ex.updated_by_id = user.id if user else None
                record(
                    db, "item", ex.id, "quantity", user=user,
                    summary=f"Received {_round_qty(qty)} {t.unit}: {_round_qty(before)} → {_round_qty(ex.quantity)}",
                    data={"from": before, "to": ex.quantity, "delta": qty, "note": event_note},
                    workflow_id=workflow_id, op_id=op_id, occurred_at=when,
                )
                refresh_search_text(db, refs, ex)
                return ex, True

    final_code = claim_code(db, code) if code else generate_code(db, t.code_prefix, t.code_mode, t.code_length)
    typed = (name or "").strip()[:255]
    inputs = clean_name_input(name_input)
    item = Item(
        code=final_code,
        name=typed or t.name,  # the type name until the rule is rendered below
        item_type_id=t.id,
        category_id=cat_id,
        status_id=sid,
        location_id=loc.id if loc else None,
        quantity=qty,
        attributes=attrs,
        notes=notes or "",
        assignee_name=(assignee_name or "").strip() or None,
        assigned_at=when if (assignee_name or "").strip() else None,
        status_changed_at=when,
        created_by_id=user.id if user else None,
        updated_by_id=user.id if user else None,
    )
    db.add(item)
    db.flush()
    for ident in identifiers or []:
        add_identifier(db, "item", item.id, ident.get("kind") or "other", ident.get("value") or "")
    sync_field_identifiers(db, "item", item.id, fields, attrs)
    db.flush()
    if not typed and has_rule(t):
        item.name = _rule_name(db, refs, item, inputs, when)
    refresh_search_text(db, refs, item)
    where = refs.locations.path_str(item.location_id) if item.location_id else "no location"
    status_name = refs.statuses[sid].name if sid in refs.statuses else "-"
    data = {"status_id": sid, "location_id": item.location_id, "quantity": qty, "note": event_note}
    if inputs:
        data["name_input"] = inputs
    record(
        db, "item", item.id, "created", user=user,
        summary=f"Created ({status_name}) at {where}",
        data=data,
        workflow_id=workflow_id, op_id=op_id, occurred_at=when,
    )
    return item, False


def update_item(
    db: Session,
    refs: Refs,
    user: User | None,
    item: Item,
    changes: dict[str, Any],
    *,
    note: str | None = None,
    workflow_id: int | None = None,
    op_id: str | None = None,
    occurred_at: datetime | None = None,
) -> list[str]:
    """Apply changes and write history. Returns the list of event actions written.

    ``auto_name``: rename from the type's rule after the other changes (``name`` is ignored), with the
    newest recorded asked values overlaid by ``name_input`` when given; the rename and those values go
    into the same "updated" event. NoNameRule when the type has no rule."""
    when = occurred_at or _now()
    actions: list[str] = []
    diffs: dict[str, list] = {}
    ev = dict(user=user, workflow_id=workflow_id, op_id=op_id, occurred_at=when)
    auto_name = bool(changes.get("auto_name"))
    given_input = changes.get("name_input") if auto_name else None
    recorded_input: dict | None = None

    if changes.get("name") is not None and not auto_name:
        new = changes["name"].strip()[:255]
        if not new:
            raise ItemError("Name is required")
        if new != item.name:
            diffs["name"] = [item.name, new]
            item.name = new
    if changes.get("notes") is not None and changes["notes"] != item.notes:
        diffs["notes"] = [item.notes, changes["notes"]]
        item.notes = changes["notes"]

    type_changed = changes.get("item_type_id") is not None and changes["item_type_id"] != item.item_type_id
    if type_changed:
        t = refs.types.get(changes["item_type_id"])
        if t is None:
            raise ItemError("Item type not found")
        diffs["type"] = [refs.types[item.item_type_id].name if item.item_type_id in refs.types else None, t.name]
        item.item_type_id = t.id
    cat_changed = "category_id" in changes and changes["category_id"] != item.category_id
    if cat_changed:
        if changes["category_id"] is not None and changes["category_id"] not in refs.categories:
            raise ItemError("Category not found")
        diffs["category"] = [refs.category_path(item.category_id), refs.category_path(changes["category_id"])]
        item.category_id = changes["category_id"]

    fields = refs.item_fields(item.item_type_id, item.category_id)
    attrs_given = "attributes" in changes or "attributes_merge" in changes
    if attrs_given or type_changed or cat_changed:
        base = dict(item.attributes or {})
        if "attributes" in changes and changes["attributes"] is not None:
            base = dict(changes["attributes"])
        if changes.get("attributes_merge"):
            base.update(changes["attributes_merge"])
        new_attrs = validate_values(fields, base, check_required=attrs_given)
        if new_attrs != (item.attributes or {}):
            old = item.attributes or {}
            changed = {k: [old.get(k), new_attrs.get(k)] for k in set(old) | set(new_attrs) if old.get(k) != new_attrs.get(k)}
            diffs["fields"] = changed
            item.attributes = new_attrs
        sync_field_identifiers(db, "item", item.id, fields, item.attributes or {})

    if "status_id" in changes and changes["status_id"] is not None and changes["status_id"] != item.status_id:
        if changes["status_id"] not in refs.statuses:
            raise ItemError("Status not found")
        old = refs.statuses.get(item.status_id)
        new = refs.statuses[changes["status_id"]]
        item.status_id = new.id
        item.status_changed_at = when
        record(db, "item", item.id, "status", summary=f"{old.name if old else '—'} → {new.name}",
               data={"from": old.id if old else None, "to": new.id, "from_name": old.name if old else None,
                     "to_name": new.name, "note": note}, **ev)
        actions.append("status")

    if "location_id" in changes and changes["location_id"] != item.location_id:
        loc = _check_location(db, changes["location_id"])
        from_path = refs.locations.path_str(item.location_id) or "no location"
        to_path = refs.locations.path_str(loc.id) if loc else "no location"
        old_id = item.location_id
        item.location_id = loc.id if loc else None
        record(db, "item", item.id, "moved", summary=f"{from_path} → {to_path}",
               data={"from": old_id, "to": item.location_id, "from_path": from_path, "to_path": to_path, "note": note}, **ev)
        actions.append("moved")

    if "quantity" in changes and changes["quantity"] is not None:
        t = refs.types.get(item.item_type_id)
        q = float(changes["quantity"])
        if t and t.tracking != "bulk" and q != 1:
            raise ItemError("Quantity can only change for items tracked by quantity")
        if q < 0:
            raise ItemError("Quantity cannot be negative")
        if _round_qty(q) != _round_qty(item.quantity):
            before = item.quantity
            item.quantity = _round_qty(q)
            record(db, "item", item.id, "quantity", summary=f"Quantity {_round_qty(before)} → {item.quantity}",
                   data={"from": before, "to": item.quantity, "delta": _round_qty(item.quantity - before), "note": note}, **ev)
            actions.append("quantity")

    if "assignee_name" in changes:
        new_name = (changes["assignee_name"] or "").strip() or None
        if new_name != item.assignee_name:
            old_name = item.assignee_name
            item.assignee_name = new_name
            item.assignee_user_id = changes.get("assignee_user_id") if new_name else None
            item.assigned_at = when if new_name else None
            if not new_name:
                item.due_at = None
            action = "assigned" if new_name else "returned"
            summary = f"Handed to {new_name}" if new_name else f"Returned by {old_name}"
            record(db, "item", item.id, action, summary=summary, data={"from": old_name, "to": new_name, "note": note}, **ev)
            actions.append(action)
    if "due_at" in changes:
        due = changes["due_at"]
        if isinstance(due, str) and due:
            due = datetime.fromisoformat(due)
            if due.tzinfo is None:
                due = due.replace(tzinfo=timezone.utc)
        item.due_at = due or None

    if "is_archived" in changes and changes["is_archived"] is not None and bool(changes["is_archived"]) != item.is_archived:
        item.is_archived = bool(changes["is_archived"])
        action = "archived" if item.is_archived else "restored"
        record(db, "item", item.id, action, summary=action.capitalize(), data={"note": note}, **ev)
        actions.append(action)

    if auto_name:
        t = refs.types.get(item.item_type_id)
        if not has_rule(t):
            raise NoNameRule("This type has no automatic name")
        inputs = latest_name_input(db, item.id)
        given = clean_name_input(given_input)
        if given:  # new values (an empty one too) win from now on: recorded with the rename
            inputs = {**inputs, **given}
            recorded_input = inputs
        db.flush()  # the session does not autoflush: the render reads the stored identifiers
        new_name = _rule_name(db, refs, item, inputs, when)
        if new_name != item.name:
            diffs["name"] = [item.name, new_name]
            item.name = new_name

    if diffs:
        data = {"changes": diffs, "note": note}
        if recorded_input is not None:
            data["name_input"] = recorded_input
        record(db, "item", item.id, "updated", summary="Edited " + ", ".join(diffs), data=data, **ev)
        actions.append("updated")
    elif note and not actions:
        record(db, "item", item.id, "note", summary=note[:200], data={"note": note}, **ev)
        actions.append("note")

    if actions:
        item.updated_by_id = user.id if user else None
        item.updated_at = _now()
    refresh_search_text(db, refs, item)
    return actions


def split_item(
    db: Session,
    refs: Refs,
    user: User | None,
    item: Item,
    quantity: float,
    location_id: int | None,
    *,
    status_id: int | None = None,
    note: str | None = None,
    workflow_id: int | None = None,
    op_id: str | None = None,
    occurred_at: datetime | None = None,
) -> Item:
    """Move part of a quantity-tracked stock to another location (merging if possible)."""
    t = refs.types.get(item.item_type_id)
    if not t or t.tracking != "bulk":
        raise ItemError("Only quantity-tracked items can be split")
    qty = float(quantity)
    if qty <= 0:
        raise ItemError("Quantity must be greater than zero")
    if qty >= item.quantity:
        update_item(db, refs, user, item, {"location_id": location_id, "status_id": status_id},
                    note=note, workflow_id=workflow_id, op_id=op_id, occurred_at=occurred_at)
        return item
    target_status = status_id if status_id is not None else item.status_id
    update_item(db, refs, user, item, {"quantity": item.quantity - qty}, note=note or "Split",
                workflow_id=workflow_id, op_id=op_id, occurred_at=occurred_at)
    moved, _ = create_item(
        db, refs, user, item_type_id=item.item_type_id, category_id=item.category_id, status_id=target_status,
        location_id=location_id, quantity=qty, attributes=dict(item.attributes or {}), notes=item.notes,
        merge=True, name=item.name, workflow_id=workflow_id, op_id=op_id, occurred_at=occurred_at,
        event_note=f"Split from {item.code}",
    )
    return moved


def delete_item(db: Session, refs: Refs, user: User | None, item: Item) -> None:
    delete_entity_identifiers(db, "item", item.id)
    record(db, "item", item.id, "deleted", user=user, summary=f"Deleted {item.name} ({item.code})")
    db.delete(item)
