from __future__ import annotations

import re

from sqlalchemy import delete, select
from sqlalchemy.orm import Session

from ..models import Identifier
from .codes import normalize_identifier
from .tracking import detect, normalize_tracking

KIND_RE = re.compile(r"^[a-z][a-z0-9_]{0,31}$")
KNOWN_KINDS = ("serial", "gtin", "asset", "mpn", "mac", "imei", "tracking", "other")
# Kinds that identify one device: duplicate checks and double scans use these (and fields marked
# unique), never part numbers, product barcodes or tracking numbers. Mirrors IDENTITY_KINDS in
# frontend/src/lib/fields/catalog.js.
IDENTITY_KINDS = ("serial", "mac", "imei", "asset")


def clean_kind(kind: str | None) -> str:
    k = (kind or "other").strip().lower().replace(" ", "_")
    return k if KIND_RE.match(k) else "other"


def identifier_dict(i: Identifier) -> dict:
    return {
        "id": i.id,
        "kind": i.kind,
        "value": i.value,
        "source": i.source,
        "carrier": i.carrier,
        "created_at": i.created_at.isoformat(),
    }


def list_identifiers(db: Session, entity_type: str, entity_id: int) -> list[Identifier]:
    return list(
        db.scalars(
            select(Identifier)
            .where(Identifier.entity_type == entity_type, Identifier.entity_id == entity_id)
            .order_by(Identifier.id)
        )
    )


def add_identifier(
    db: Session, entity_type: str, entity_id: int, kind: str, value: str, source: str = "manual"
) -> Identifier | None:
    value = (value or "").strip()
    if not value:
        return None
    if len(value) > 255:
        raise ValueError("Identifier is too long (max 255 characters)")
    kind = clean_kind(kind)
    carrier = None
    if kind == "tracking":
        found = detect(value)
        if found:
            carrier = found[0]["carrier"]
            value = found[0]["tracking_number"]
        norm = normalize_tracking(value)
    else:
        norm = normalize_identifier(value, kind)
    existing = db.scalar(
        select(Identifier).where(
            Identifier.entity_type == entity_type,
            Identifier.entity_id == entity_id,
            Identifier.value_norm == norm,
            Identifier.kind == kind,
        )
    )
    if existing:
        return existing
    ident = Identifier(
        entity_type=entity_type,
        entity_id=entity_id,
        kind=kind,
        value=value,
        value_norm=norm,
        source=source,
        carrier=carrier,
    )
    db.add(ident)
    return ident


def sync_field_identifiers(db: Session, entity_type: str, entity_id: int, fields: list[dict], attributes: dict) -> None:
    """Mirror custom fields marked "lookup" into identifiers so scanning finds them."""
    db.execute(
        delete(Identifier).where(
            Identifier.entity_type == entity_type,
            Identifier.entity_id == entity_id,
            Identifier.source.like("field:%"),
        )
    )
    for f in fields:
        if not f.get("lookup"):
            continue
        v = attributes.get(f["key"])
        values = v if isinstance(v, list) else [v]
        for one in values:
            if one is None or str(one).strip() == "":
                continue
            add_identifier(db, entity_type, entity_id, f["key"], str(one), source=f"field:{f['key']}")


def delete_entity_identifiers(db: Session, entity_type: str, entity_id: int) -> None:
    db.execute(delete(Identifier).where(Identifier.entity_type == entity_type, Identifier.entity_id == entity_id))
