"""Reference data for the web app and the compact index used for offline scanning."""

from __future__ import annotations

import hashlib

from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse, Response
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from ..db import get_db
from ..deps import AuthContext, get_auth, get_cfg, require_viewer
from ..models import (
    Category,
    CodeReservation,
    Identifier,
    Item,
    ItemType,
    LabelTemplate,
    Location,
    LocationType,
    Printer,
    ScanRule,
    Status,
    User,
    Workflow,
)
from ..routers.labels import printer_dict, template_dict
from ..routers.meta import category_dict, item_type_dict, location_type_dict, status_dict
from ..routers.workflows import workflow_dict
from ..services.scan_rules import rule_dict
from ..services.sysconfig import SystemConfig
from ..services.users import user_dict

router = APIRouter(prefix="/api")


@router.get("/bootstrap")
def bootstrap(db: Session = Depends(get_db), cfg: SystemConfig = Depends(get_cfg),
              auth: AuthContext = Depends(get_auth), user: User = Depends(require_viewer)):
    return {
        "me": {**user_dict(user), "csrf_token": auth.session.csrf_token},
        "config": cfg.public_dict(),
        "statuses": [status_dict(s) for s in db.scalars(select(Status).order_by(Status.sort_order, Status.id))],
        "categories": [category_dict(c) for c in db.scalars(select(Category).order_by(Category.sort_order, Category.name))],
        "item_types": [item_type_dict(t, db) for t in db.scalars(select(ItemType).order_by(ItemType.sort_order, ItemType.name))],
        "location_types": [location_type_dict(t) for t in db.scalars(select(LocationType).order_by(LocationType.sort_order, LocationType.name))],
        "workflows": [workflow_dict(w) for w in db.scalars(select(Workflow).order_by(Workflow.sort_order, Workflow.id))],
        "label_templates": [template_dict(t) for t in db.scalars(select(LabelTemplate).order_by(LabelTemplate.name))],
        "printers": [printer_dict(p) for p in db.scalars(select(Printer).where(Printer.is_active.is_(True)).order_by(Printer.name))],
        # every rule (the runners skip disabled ones), so scans are parsed the same way offline
        "scan_rules": [rule_dict(r) for r in db.scalars(select(ScanRule).order_by(ScanRule.sort_order, ScanRule.id))],
    }


@router.get("/sync/index")
def sync_index(request: Request, db: Session = Depends(get_db), _u: User = Depends(require_viewer)):
    """Everything a device needs to recognise scanned codes while offline."""
    stamp_parts = [
        db.scalar(select(func.max(Item.updated_at))),
        db.scalar(select(func.count()).select_from(Item)),
        db.scalar(select(func.max(Location.updated_at))),
        db.scalar(select(func.count()).select_from(Location)),
        db.scalar(select(func.max(Identifier.id))),
        db.scalar(select(func.count()).select_from(Identifier)),
        # pre-printed labels not used yet: a new ETag when one is reserved or claimed
        db.scalar(select(func.count()).select_from(CodeReservation)),
        db.scalar(select(func.max(CodeReservation.created_at))),
    ]
    etag = '"' + hashlib.sha1(repr(stamp_parts).encode()).hexdigest() + '"'
    if request.headers.get("if-none-match") == etag:
        return Response(status_code=304, headers={"ETag": etag})
    items = db.execute(
        select(Item.id, Item.code, Item.name, Item.item_type_id, Item.status_id, Item.location_id, Item.category_id, Item.quantity)
        .where(Item.is_archived.is_(False))
    ).all()
    locations = db.execute(
        select(Location.id, Location.code, Location.name, Location.parent_id, Location.location_type_id)
        .where(Location.is_archived.is_(False))
    ).all()
    idents = db.execute(select(Identifier.value_norm, Identifier.entity_type, Identifier.entity_id, Identifier.kind)).all()
    payload = {
        "etag": etag,
        "items": [list(r) for r in items],
        "locations": [list(r) for r in locations],
        "identifiers": [list(r) for r in idents],
        "reserved": list(db.scalars(select(CodeReservation.code).order_by(CodeReservation.code))),
    }
    return JSONResponse(payload, headers={"ETag": etag, "Cache-Control": "no-cache"})
