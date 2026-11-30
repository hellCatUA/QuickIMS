"""Resolve a scanned or typed code to items / locations / item types."""

from __future__ import annotations

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from ..models import CodeReservation, Identifier, Item, ItemType, Location
from .codes import GS1_NAMES, scan_candidates
from .items import item_dict
from .locations import location_dict
from .refs import Refs
from .sysconfig import SystemConfig
from .tracking import detect, normalize_tracking


def type_stock(db: Session, refs: Refs, type_id: int) -> dict:
    rows = db.execute(
        select(Item.status_id, func.count(), func.sum(Item.quantity))
        .where(Item.item_type_id == type_id, Item.is_archived.is_(False))
        .group_by(Item.status_id)
    ).all()
    return {
        "items": sum(r[1] for r in rows),
        "quantity": sum(r[2] or 0 for r in rows),
        "by_status": [
            {"status": refs.status_short(r[0]), "count": r[1], "quantity": r[2] or 0} for r in rows
        ],
    }


def lookup(db: Session, refs: Refs, cfg: SystemConfig, raw: str) -> dict:
    c = scan_candidates(raw)
    matches: list[dict] = []
    seen: set[tuple[str, int]] = set()

    def add(kind: str, obj, how: str, ident_kind: str | None = None):
        key = (kind, obj.id)
        if key in seen:
            return
        seen.add(key)
        entry = {"entity_type": kind, "id": obj.id, "match": how, "identifier_kind": ident_kind}
        if kind == "item":
            entry["item"] = item_dict(obj, refs)
        elif kind == "location":
            entry["location"] = location_dict(obj, refs)
        else:
            entry["item_type"] = {**refs.type_short(obj.id), "stock": type_stock(db, refs, obj.id)}
        matches.append(entry)

    internal = c["internal"]
    if internal:
        item = db.scalar(select(Item).where(Item.code == internal))
        if item:
            add("item", item, "internal")
        loc = db.scalar(select(Location).where(Location.code == internal))
        if loc:
            add("location", loc, "internal")

    tracking = detect(c["text"] or raw, cfg)
    values = list(c["values"])
    for t in tracking:
        tn = normalize_tracking(t["tracking_number"])
        if tn not in values:
            values.append(tn)

    if values:
        idents = db.scalars(select(Identifier).where(Identifier.value_norm.in_(values)).limit(200)).all()
        for ident in idents:
            if ident.entity_type == "item":
                obj = db.get(Item, ident.entity_id)
            elif ident.entity_type == "location":
                obj = db.get(Location, ident.entity_id)
            else:
                obj = db.get(ItemType, ident.entity_id)
            if obj is not None:
                add(ident.entity_type, obj, "identifier", ident.kind)

    # Weak tracking guesses are noise when the code already identifies something.
    if matches:
        tracking = [t for t in tracking if t["strength"] != "weak"]
        if any(m["match"] == "internal" for m in matches):
            tracking = []

    reserved = bool(internal) and not matches and db.get(CodeReservation, internal) is not None

    suggestions: list[dict] = []
    text = c["text"]
    if not matches and text and 3 <= len(text) <= 100:
        q = text.lower()
        for item in db.scalars(
            select(Item).where(Item.search_text.contains(q, autoescape=True)).order_by(Item.updated_at.desc()).limit(5)
        ):
            suggestions.append({"entity_type": "item", "id": item.id, "item": item_dict(item, refs)})

    return {
        "query": raw,
        "text": text,
        "aim": c["aim"],
        "gs1": [{"ai": k, "name": GS1_NAMES.get(k, f"AI {k}"), "value": v} for k, v in c["gs1"].items()],
        "matches": matches,
        "tracking": tracking,
        "reserved_code": reserved,
        "internal_candidate": internal,
        "suggestions": suggestions,
    }


MAX_BATCH = 200


def lookup_batch(db: Session, refs: Refs, cfg: SystemConfig, codes: list[str]) -> dict:
    """Many scanned values at once (Quick scan checks its rows): per value the non-archived items it
    names - by internal code ("kind": "code") or by identifier, as lookup() matches them - the
    location with that code, the item type with that identifier, and whether the code is reserved
    (a pre-printed label not used yet). A few queries for the whole list."""
    cands = {code: scan_candidates(code) for code in dict.fromkeys(codes)}
    values: dict[str, list[str]] = {}
    for code, c in cands.items():
        vals = list(c["values"])
        for t in detect(c["text"] or code, cfg):
            tn = normalize_tracking(t["tracking_number"])
            if tn not in vals:
                vals.append(tn)
        values[code] = vals
    internals = {c["internal"] for c in cands.values() if c["internal"]}
    items_by_code = {i.code: i for i in db.scalars(
        select(Item).where(Item.code.in_(internals), Item.is_archived.is_(False)))} if internals else {}
    locs_by_code = {loc.code: loc for loc in db.scalars(
        select(Location).where(Location.code.in_(internals), Location.is_archived.is_(False)))} if internals else {}
    reserved = set(db.scalars(select(CodeReservation.code).where(CodeReservation.code.in_(internals)))) if internals else set()
    all_values = {v for vals in values.values() for v in vals}
    idents = list(db.scalars(
        select(Identifier).where(Identifier.value_norm.in_(all_values), Identifier.entity_type.in_(("item", "item_type")))
        .order_by(Identifier.id))) if all_values else []
    item_ids = {i.entity_id for i in idents if i.entity_type == "item"}
    items = {i.id: i for i in db.scalars(
        select(Item).where(Item.id.in_(item_ids), Item.is_archived.is_(False)))} if item_ids else {}
    by_value: dict[str, list[Identifier]] = {}
    for ident in idents:
        by_value.setdefault(ident.value_norm, []).append(ident)

    def item_entry(item: Item, kind: str) -> dict:
        return {"id": item.id, "code": item.code, "name": item.name, "kind": kind}

    results: dict[str, dict] = {}
    for code, c in cands.items():
        found: list[dict] = []
        seen: set[int] = set()
        item_type = None
        hit = items_by_code.get(c["internal"])
        if hit is not None:
            found.append(item_entry(hit, "code"))
            seen.add(hit.id)
        for value in values[code]:
            for ident in by_value.get(value, []):
                if ident.entity_type == "item":
                    item = items.get(ident.entity_id)
                    if item is not None and item.id not in seen:
                        seen.add(item.id)
                        found.append(item_entry(item, ident.kind))
                elif item_type is None and ident.entity_id in refs.types:
                    item_type = refs.type_short(ident.entity_id)
        loc = locs_by_code.get(c["internal"])
        results[code] = {
            "items": found,
            "location": ({"id": loc.id, "code": loc.code, "name": loc.name, "path": refs.locations.path_str(loc.id)}
                         if loc is not None else None),
            "item_type": item_type,
            "reserved": c["internal"] in reserved,
        }
    return {"results": results}
