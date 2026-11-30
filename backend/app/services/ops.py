"""Operations sent by devices.

Every workflow action (receive, status transition, move, quantity change, audit, attach code)
is an *operation* with a client-generated UUID. The web app sends it immediately when online,
or keeps it in an offline queue and sends it later. Re-sending an operation that was already
applied returns the stored result instead of applying it twice.

Entities are referenced by code (``{"code": "L-7K3M9Q"}``) or id (``{"type": "item", "id": 5}``)
so that operations recorded offline can be resolved on the server.
"""

from __future__ import annotations

import logging
import threading
from collections import Counter
from datetime import datetime, timedelta, timezone
from typing import Any

from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from ..auth.roles import has_role
from ..models import ClientOp, Identifier, Item, ItemType, Location, Status, User, Workflow
from .codes import identifier_variants, normalize_code, normalize_identifier
from .events import record
from .fields import FieldError
from .identifiers import IDENTITY_KINDS, KIND_RE, add_identifier, clean_kind
from .items import ItemError, create_item, item_dict, split_item, update_item
from .locations import LocationError, location_dict, move_location
from .refs import Refs
from .tracking import detect, normalize_tracking

log = logging.getLogger("quickims.ops")
OP_TYPES = ("receive", "transition", "move", "adjust", "audit", "identify")

# Receive ops with unique_check run their duplicate check, the handler and the commit under this lock,
# so two requests cannot both find a serial free and both store it (QuickIMS runs one worker process;
# POST /api/ops is a sync route that runs in a thread pool).
_RECEIVE_LOCK = threading.Lock()
MAX_UNIQUE_KINDS = 5
# Shared by every device of a model or every parcel: never a duplicate (design 3.4).
NOT_IDENTITY = ("mpn", "gtin", "model", "other", "tracking")
KIND_NAMES = {"serial": "Serial number", "mac": "MAC address", "imei": "IMEI", "asset": "Asset tag",
              "mpn": "Part number", "gtin": "Product barcode", "tracking": "Tracking number", "other": "Other code"}


class OpError(ValueError):
    pass


def _parse_time(value: Any) -> datetime:
    now = datetime.now(timezone.utc)
    if not value:
        return now
    try:
        dt = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return now
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return min(dt, now + timedelta(minutes=5))


def resolve(db: Session, ref: Any, allowed: tuple[str, ...] = ("item", "location")) -> tuple[str, Any]:
    """Resolve {"code": ...} / {"type": ..., "id": ...} / "CODE" to an entity."""
    if ref is None or ref == "":
        raise OpError("Nothing was scanned")
    if isinstance(ref, str):
        ref = {"code": ref}
    if ref.get("id") is not None:
        kind = ref.get("type") or ref.get("entity_type") or allowed[0]
        model = {"item": Item, "location": Location, "item_type": ItemType}.get(kind)
        obj = db.get(model, int(ref["id"])) if model else None
        if obj is None or kind not in allowed:
            raise OpError(f"{kind} #{ref['id']} not found")
        return kind, obj
    raw = str(ref.get("code") or "").strip()
    if not raw:
        raise OpError("Empty code")
    code = normalize_code(raw)
    if "item" in allowed:
        item = db.scalar(select(Item).where(Item.code == code))
        if item:
            return "item", item
    if "location" in allowed:
        loc = db.scalar(select(Location).where(Location.code == code))
        if loc:
            return "location", loc
    values = set(identifier_variants(raw))
    for t in detect(raw):
        values.add(normalize_tracking(t["tracking_number"]))
    idents = db.scalars(
        select(Identifier).where(Identifier.value_norm.in_(values), Identifier.entity_type.in_(allowed))
    ).all()
    targets = {(i.entity_type, i.entity_id) for i in idents}
    if len(targets) == 1:
        kind, ent_id = next(iter(targets))
        model = {"item": Item, "location": Location, "item_type": ItemType}[kind]
        obj = db.get(model, ent_id)
        if obj is not None:
            return kind, obj
    if len(targets) > 1:
        raise OpError(f"Code {raw} matches {len(targets)} records - scan the QR label instead")
    raise OpError(f"Unknown code {raw}")


def _workflow(db: Session, payload: dict) -> Workflow | None:
    wid = payload.get("workflow_id")
    if not wid:
        return None
    wf = db.get(Workflow, int(wid))
    if wf is None:
        raise OpError("Workflow not found (it may have been deleted)")
    return wf


def _check_item_allowed(wf: Workflow | None, item: Item) -> None:
    if wf is None:
        return
    opts = wf.options or {}
    types = opts.get("item_type_ids") or []
    if types and item.item_type_id not in types:
        raise OpError(f"{item.code}: this workflow does not handle this item type")
    from_status = opts.get("from_status_ids") or []
    if from_status and item.status_id not in from_status:
        raise OpError(f"{item.code}: current status does not allow '{wf.name}'")


def _location_from(db: Session, ref: Any) -> Location | None:
    if ref is None:
        return None
    kind, loc = resolve(db, ref, ("location",))
    return loc


def checked_kinds(refs: Refs, extra: Any = None) -> set[str]:
    """The identifier kinds a duplicate is judged by: serial, mac, imei, asset, the keys of every field
    marked unique in any item type or category, and up to 5 extra kinds (a Quick scan batch's key)."""
    kinds = set(IDENTITY_KINDS)
    for owner in list(refs.types.values()) + list(refs.categories.values()):
        for f in owner.fields or []:
            if isinstance(f, dict) and f.get("unique") and KIND_RE.match(str(f.get("key") or "")):
                kinds.add(f["key"])
    for k in (extra if isinstance(extra, list) else [])[:MAX_UNIQUE_KINDS]:
        if isinstance(k, str) and KIND_RE.match(k):
            kinds.add(k)
    return kinds - set(NOT_IDENTITY)


def _guard_duplicates(db: Session, refs: Refs, user: User, p: dict, type_id: int, identifiers: list[dict]) -> None:
    """unique_check: refuse a device whose identity value is already on another non-archived item. The
    query runs before the op writes anything (and under _RECEIVE_LOCK)."""
    if not p.get("unique_check"):
        return
    if p.get("allow_duplicate"):
        if not has_role(user.role, "admin"):
            raise OpError("Only an administrator can receive a duplicate serial number")
        return
    kinds = checked_kinds(refs, p.get("unique_kinds"))
    t = refs.types.get(type_id)
    category_id = p.get("category_id") if p.get("category_id") is not None else (t.category_id if t else None)
    fields = refs.item_fields(type_id, category_id)
    labels = {f["key"]: f.get("label") or f["key"] for f in fields}
    wanted: dict[str, tuple[str, str]] = {}  # value_norm -> (kind, value as sent)
    for ident in identifiers:
        value = str(ident.get("value") or "").strip()
        if ident["kind"] in kinds and value:
            wanted.setdefault(normalize_identifier(value, ident["kind"]), (ident["kind"], value))
    attrs = p.get("attributes") or {}
    for f in fields:
        if not f.get("lookup") or f["key"] not in kinds or not isinstance(attrs, dict):
            continue
        v = attrs.get(f["key"])
        for one in v if isinstance(v, list) else [v]:
            value = "" if one is None or isinstance(one, (dict, list)) else str(one).strip()
            if value:
                wanted.setdefault(normalize_identifier(value, f["key"]), (f["key"], value))
    if not wanted:
        return
    hit = db.execute(
        select(Identifier.value_norm, Item.code, Item.name)
        .join(Item, Item.id == Identifier.entity_id)
        .where(Identifier.entity_type == "item", Identifier.value_norm.in_(list(wanted)),
               Identifier.kind.in_(sorted(kinds)), Item.is_archived.is_(False))
        .order_by(Identifier.id)
        .limit(1)
    ).first()
    if hit is not None:
        kind, value = wanted[hit.value_norm]
        raise OpError(f"{_kind_label(refs, labels, kind)} {value} is already on {hit.name} ({hit.code})")


def _kind_label(refs: Refs, labels: dict[str, str], kind: str) -> str:
    """A kind as people know it: the label of the item's own field, the built-in name, else the label
    of a field with that key in any item type or category, else the kind itself."""
    if labels.get(kind):
        return labels[kind]
    if kind in KIND_NAMES:
        return KIND_NAMES[kind]
    for owner in list(refs.types.values()) + list(refs.categories.values()):
        for f in owner.fields or []:
            if isinstance(f, dict) and f.get("key") == kind and f.get("label"):
                return str(f["label"])
    return kind


def _identifier_pairs(db: Session, item: Item) -> list[list[str]]:
    """[value_norm, kind] of every identifier of the item, by id (teaches the offline index)."""
    rows = db.execute(
        select(Identifier.value_norm, Identifier.kind)
        .where(Identifier.entity_type == "item", Identifier.entity_id == item.id)
        .order_by(Identifier.id)
    ).all()
    return [[r[0], r[1]] for r in rows]


def _op_receive(db: Session, refs: Refs, user: User, p: dict, when: datetime, op_id: str) -> dict:
    wf = _workflow(db, p)
    type_id = p.get("item_type_id")
    if not type_id and p.get("type_code"):
        _, t = resolve(db, p["type_code"], ("item_type",))
        type_id = t.id
    if not type_id:
        raise OpError("Choose an item type")
    if wf and (wf.options or {}).get("item_type_ids") and int(type_id) not in wf.options["item_type_ids"]:
        raise OpError("This workflow does not receive that item type")
    identifiers = [{"kind": clean_kind(i.get("kind")), "value": i.get("value")} for i in (p.get("identifiers") or []) if i.get("value")]
    _guard_duplicates(db, refs, user, p, int(type_id), identifiers)
    loc = _location_from(db, p.get("location"))
    item, merged = create_item(
        db, refs, user,
        item_type_id=int(type_id), name=p.get("name"), code=p.get("code") or None,
        category_id=p.get("category_id"), status_id=p.get("status_id"),
        location_id=loc.id if loc else None, quantity=p.get("quantity"),
        attributes=p.get("attributes") or {}, notes=p.get("notes") or "",
        identifiers=identifiers, assignee_name=p.get("assignee_name"), merge=bool(p.get("merge", True)),
        workflow_id=wf.id if wf else None, op_id=op_id, occurred_at=when, event_note=p.get("note"),
        name_input=p.get("name_input"),
    )
    return {"entity_type": "item", "item": item_dict(item, refs), "merged": merged,
            "identifiers": _identifier_pairs(db, item)}


def _op_transition(db: Session, refs: Refs, user: User, p: dict, when: datetime, op_id: str) -> dict:
    wf = _workflow(db, p)
    _, item = resolve(db, p.get("target"), ("item",))
    _check_item_allowed(wf, item)
    changes: dict[str, Any] = {}
    if p.get("status_id"):
        changes["status_id"] = int(p["status_id"])
    mode = p.get("location_mode", "keep")
    if mode == "set":
        loc = _location_from(db, p.get("location"))
        changes["location_id"] = loc.id if loc else None
    elif mode == "clear":
        changes["location_id"] = None
    if p.get("attributes"):
        changes["attributes_merge"] = p["attributes"]
    assignee = p.get("assignee") or {}
    if assignee.get("mode") == "set":
        if not (assignee.get("name") or "").strip():
            raise OpError("Enter who receives the item")
        changes["assignee_name"] = assignee["name"]
        if assignee.get("due_at"):
            changes["due_at"] = assignee["due_at"]
    elif assignee.get("mode") == "clear":
        changes["assignee_name"] = None
    actions = update_item(db, refs, user, item, changes, note=p.get("note"),
                          workflow_id=wf.id if wf else None, op_id=op_id, occurred_at=when)
    for ident in p.get("identifiers") or []:
        if ident.get("value"):
            added = add_identifier(db, "item", item.id, ident.get("kind") or "other", ident["value"])
            if added is not None and added.id is None:
                db.flush()
                record(db, "item", item.id, "identifier", user=user,
                       summary=f"Added {added.kind}: {added.value}", data={"kind": added.kind, "value": added.value},
                       workflow_id=wf.id if wf else None, op_id=op_id, occurred_at=when)
    if wf and not actions:
        record(db, "item", item.id, "workflow", user=user, summary=wf.name, data={"note": p.get("note")},
               workflow_id=wf.id, op_id=op_id, occurred_at=when)
    return {"entity_type": "item", "item": item_dict(item, refs), "actions": actions}


def _op_move(db: Session, refs: Refs, user: User, p: dict, when: datetime, op_id: str) -> dict:
    wf = _workflow(db, p)
    dest = _location_from(db, p.get("location"))
    if dest is None:
        raise OpError("Scan the destination first")
    kind, obj = resolve(db, p.get("target"), ("item", "location"))
    if kind == "location":
        move_location(db, refs, user, obj, dest.id, workflow_id=wf.id if wf else None, op_id=op_id, occurred_at=when)
        return {"entity_type": "location", "location": location_dict(obj, refs)}
    _check_item_allowed(wf, obj)
    qty = p.get("quantity")
    status_id = int(p["status_id"]) if p.get("status_id") else None
    if qty is not None and refs.types.get(obj.item_type_id) and refs.types[obj.item_type_id].tracking == "bulk":
        moved = split_item(db, refs, user, obj, float(qty), dest.id, status_id=status_id, note=p.get("note"),
                           workflow_id=wf.id if wf else None, op_id=op_id, occurred_at=when)
        return {"entity_type": "item", "item": item_dict(moved, refs)}
    changes: dict[str, Any] = {"location_id": dest.id}
    if status_id:
        changes["status_id"] = status_id
    update_item(db, refs, user, obj, changes, note=p.get("note"), workflow_id=wf.id if wf else None, op_id=op_id, occurred_at=when)
    return {"entity_type": "item", "item": item_dict(obj, refs)}


def _op_adjust(db: Session, refs: Refs, user: User, p: dict, when: datetime, op_id: str) -> dict:
    wf = _workflow(db, p)
    mode = p.get("mode", "remove")
    try:
        qty = float(p.get("quantity"))
    except (TypeError, ValueError):
        raise OpError("Enter a quantity")
    if qty < 0 or (qty == 0 and mode != "set"):
        raise OpError("Quantity must be greater than zero")
    kind, obj = resolve(db, p.get("target"), ("item", "item_type"))
    loc = _location_from(db, p.get("location")) if p.get("location") else None
    if kind == "item_type":
        if loc is None:
            raise OpError("Scan the location of this stock")
        stock = db.scalars(
            select(Item).where(Item.item_type_id == obj.id, Item.location_id == loc.id, Item.is_archived.is_(False))
        ).all()
        if len(stock) > 1:
            raise OpError("Several stock records here - scan the item QR label instead")
        if not stock:
            if mode == "remove":
                raise OpError(f"No {obj.name} stock at {loc.name}")
            item, _ = create_item(db, refs, user, item_type_id=obj.id, location_id=loc.id, quantity=qty or 1, merge=True,
                                  workflow_id=wf.id if wf else None, op_id=op_id, occurred_at=when, event_note=p.get("note"))
            return {"entity_type": "item", "item": item_dict(item, refs)}
        obj = stock[0]
    t = refs.types.get(obj.item_type_id)
    if not t or t.tracking != "bulk":
        raise OpError(f"{obj.code} is tracked per unit, not by quantity")
    _check_item_allowed(wf, obj)
    if mode == "add":
        new_q = obj.quantity + qty
    elif mode == "set":
        new_q = qty
    else:
        if qty > obj.quantity:
            raise OpError(f"Only {obj.quantity:g} {t.unit} left of {obj.name}")
        new_q = obj.quantity - qty
    update_item(db, refs, user, obj, {"quantity": new_q}, note=p.get("note"), workflow_id=wf.id if wf else None, op_id=op_id, occurred_at=when)
    return {"entity_type": "item", "item": item_dict(obj, refs)}


def _op_audit(db: Session, refs: Refs, user: User, p: dict, when: datetime, op_id: str) -> dict:
    wf = _workflow(db, p)
    loc = _location_from(db, p.get("location"))
    if loc is None:
        raise OpError("Choose the location you audited")
    recursive = bool(p.get("recursive", True))
    closed = {s.id for s in refs.statuses.values() if s.is_closed}
    q = select(Item).where(Item.is_archived.is_(False))
    if recursive:
        q = q.where(Item.location_id.in_(select(Location.id).where(Location.path.startswith(loc.path))))
    else:
        q = q.where(Item.location_id == loc.id)
    expected = [i for i in db.scalars(q) if i.status_id not in closed]
    expected_ids = {i.id for i in expected}
    counts = Counter(str(c).strip() for c in (p.get("codes") or []) if str(c).strip())
    found: dict[int, dict] = {}
    unexpected: dict[int, Item] = {}
    unknown: list[str] = []
    sublocations = 0
    for raw, n in counts.items():
        try:
            kind, obj = resolve(db, raw, ("item", "location"))
        except OpError:
            unknown.append(raw)
            continue
        if kind == "location":
            sublocations += 1
            continue
        if obj.id in expected_ids:
            entry = found.setdefault(obj.id, {"item": obj, "count": 0})
            entry["count"] += n
        else:
            unexpected[obj.id] = obj
    missing = [i for i in expected if i.id not in found]
    moved = marked = 0
    wid = wf.id if wf else None
    if p.get("move_unexpected"):
        for obj in unexpected.values():
            update_item(db, refs, user, obj, {"location_id": loc.id}, note="Found during audit", workflow_id=wid, op_id=op_id, occurred_at=when)
            moved += 1
    if p.get("missing_status_id"):
        sid = int(p["missing_status_id"])
        if sid not in refs.statuses:
            raise OpError("Status for missing items not found")
        for obj in missing:
            update_item(db, refs, user, obj, {"status_id": sid}, note=f"Not found during audit of {loc.name}", workflow_id=wid, op_id=op_id, occurred_at=when)
            marked += 1
    discrepancies = []
    for entry in found.values():
        it = entry["item"]
        t = refs.types.get(it.item_type_id)
        if t and t.tracking == "bulk" and p.get("count_quantities") and entry["count"] != it.quantity:
            discrepancies.append({"item": item_dict(it, refs), "counted": entry["count"], "expected": it.quantity})
            if p.get("apply_counts"):
                update_item(db, refs, user, it, {"quantity": entry["count"]}, note="Stock count", workflow_id=wid, op_id=op_id, occurred_at=when)
    summary = f"Audit: {len(found)} found, {len(missing)} missing, {len(unexpected)} unexpected"
    if unknown:
        summary += f", {len(unknown)} unknown codes"
    record(db, "location", loc.id, "audit", user=user, summary=summary,
           data={"found": [e["item"].id for e in found.values()], "missing": [i.id for i in missing],
                 "unexpected": list(unexpected), "unknown": unknown, "moved": moved, "marked_missing": marked,
                 "recursive": recursive, "note": p.get("note")},
           workflow_id=wid, op_id=op_id, occurred_at=when)
    return {
        "entity_type": "location",
        "location": location_dict(loc, refs),
        "summary": summary,
        "expected": len(expected),
        "found": [{"item": item_dict(e["item"], refs), "count": e["count"]} for e in found.values()],
        "missing": [item_dict(i, refs) for i in missing],
        "unexpected": [item_dict(i, refs) for i in unexpected.values()],
        "unknown": unknown,
        "sublocations": sublocations,
        "moved": moved,
        "marked_missing": marked,
        "discrepancies": discrepancies,
    }


def _op_identify(db: Session, refs: Refs, user: User, p: dict, when: datetime, op_id: str) -> dict:
    kind, obj = resolve(db, p.get("target"), ("item", "location", "item_type"))
    value = str(p.get("value") or "").strip()
    if not value:
        raise OpError("Nothing to attach")
    ident = add_identifier(db, kind, obj.id, p.get("kind") or "other", value)
    db.flush()
    if kind in ("item", "location"):
        record(db, kind, obj.id, "identifier", user=user, summary=f"Added {ident.kind}: {ident.value}",
               data={"kind": ident.kind, "value": ident.value}, op_id=op_id, occurred_at=when)
    if kind == "item":
        from .items import refresh_search_text

        refresh_search_text(db, refs, obj)
        return {"entity_type": "item", "item": item_dict(obj, refs)}
    if kind == "location":
        return {"entity_type": "location", "location": location_dict(obj, refs)}
    return {"entity_type": "item_type", "item_type": refs.type_short(obj.id)}


_HANDLERS = {
    "receive": _op_receive,
    "transition": _op_transition,
    "move": _op_move,
    "adjust": _op_adjust,
    "audit": _op_audit,
    "identify": _op_identify,
}


def _apply_one(db: Session, refs: Refs, user: User, op: dict, op_id: str, *, reread: bool) -> tuple[dict, Refs]:
    """Apply one op and commit. Returns (its result entry, the Refs to go on with).

    reread: read the op's ClientOp row from the database again (under _RECEIVE_LOCK another request may
    have applied the same op id since this session first saw it)."""
    op_type = op.get("type")
    existing = db.get(ClientOp, op_id, populate_existing=True) if reread else db.get(ClientOp, op_id)
    if existing is not None and existing.status == "applied":
        return {"id": op_id, "status": "duplicate", "result": existing.result}, refs
    if existing is not None:
        db.delete(existing)
        db.commit()
    handler = _HANDLERS.get(op_type)
    when = _parse_time(op.get("performed_at"))
    if handler is None:
        return {"id": op_id, "status": "error", "error": f"Unknown operation '{op_type}'"}, refs
    try:
        result = handler(db, refs, user, op.get("payload") or {}, when, op_id)
        db.add(ClientOp(id=op_id, user_id=user.id, type=op_type, status="applied", result=result, performed_at=when))
        db.commit()
        return {"id": op_id, "status": "applied", "result": result}, refs
    except (OpError, ItemError, LocationError, FieldError, ValueError, IntegrityError) as exc:
        db.rollback()
        refs = Refs(db)
        message = str(exc.orig) if isinstance(exc, IntegrityError) else str(exc)
        if isinstance(exc, IntegrityError):
            message = "Conflicting data (duplicate code?) - " + message
        db.add(ClientOp(id=op_id, user_id=user.id, type=op_type, status="error", result={"error": message}, performed_at=when))
        db.commit()
        return {"id": op_id, "status": "error", "error": message}, refs
    except Exception:  # pragma: no cover - unexpected bug: keep processing the batch
        db.rollback()
        refs = Refs(db)
        log.exception("Operation %s (%s) failed", op_id, op_type)
        return {"id": op_id, "status": "error", "error": "Server error while applying this operation", "retry": True}, refs


def apply_ops(db: Session, user: User, ops: list[dict]) -> list[dict]:
    results: list[dict] = []
    refs = Refs(db)
    for op in ops:
        op_id = str(op.get("id") or "").strip()
        if not op_id or len(op_id) > 64:
            results.append({"id": op_id, "status": "error", "error": "Operation id missing or too long"})
            continue
        payload = op.get("payload") or {}
        if op.get("type") == "receive" and isinstance(payload, dict) and payload.get("unique_check"):
            # check, handler and commit under the lock: closes the check-then-insert race between requests
            with _RECEIVE_LOCK:
                entry, refs = _apply_one(db, refs, user, op, op_id, reread=True)
        else:
            entry, refs = _apply_one(db, refs, user, op, op_id, reread=False)
        results.append(entry)
    return results


def statuses_by_name(db: Session) -> dict[str, Status]:
    return {s.name.lower(): s for s in db.scalars(select(Status))}
