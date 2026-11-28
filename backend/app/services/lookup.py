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
