from __future__ import annotations

from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..db import get_db
from ..deps import get_cfg, require_viewer
from ..models import Event, Item, Location, User
from ..services.events import event_dict
from ..services.items import item_dict
from ..services.locations import location_dict
from ..services.lookup import MAX_BATCH, lookup, lookup_batch
from ..services.refs import Refs
from ..services.sysconfig import SystemConfig
from ..services.tracking import detect

router = APIRouter(prefix="/api")


@router.get("/lookup")
def lookup_code(code: str = Query(min_length=1, max_length=4000), db: Session = Depends(get_db),
                cfg: SystemConfig = Depends(get_cfg), _u: User = Depends(require_viewer)):
    return lookup(db, Refs(db), cfg, code)


class LookupBatchIn(BaseModel):
    codes: list[str] = Field(min_length=1, max_length=MAX_BATCH)


@router.post("/lookup/batch")
def lookup_codes(body: LookupBatchIn, db: Session = Depends(get_db), cfg: SystemConfig = Depends(get_cfg),
                 _u: User = Depends(require_viewer)):
    """{"codes": [...]} (1-200) -> {"results": {code: {"items", "location", "item_type", "reserved"}}}."""
    return lookup_batch(db, Refs(db), cfg, [c[:4000] for c in body.codes])


@router.get("/tracking/detect")
def tracking_detect(code: str = Query(min_length=1, max_length=4000), cfg: SystemConfig = Depends(get_cfg),
                    _u: User = Depends(require_viewer)):
    return detect(code, cfg)


@router.get("/search")
def search(q: str = Query(min_length=1, max_length=200), db: Session = Depends(get_db), _u: User = Depends(require_viewer)):
    refs = Refs(db)
    terms = q.lower().split()
    istmt = select(Item).where(Item.is_archived.is_(False))
    lstmt = select(Location).where(Location.is_archived.is_(False))
    for t in terms:
        istmt = istmt.where(Item.search_text.contains(t, autoescape=True))
        lstmt = lstmt.where(Location.search_text.contains(t, autoescape=True))
    items = db.scalars(istmt.order_by(Item.updated_at.desc()).limit(20))
    locs = db.scalars(lstmt.order_by(Location.name).limit(10))
    return {"items": [item_dict(i, refs) for i in items], "locations": [location_dict(l, refs) for l in locs]}


@router.get("/stats")
def stats(db: Session = Depends(get_db), _u: User = Depends(require_viewer)):
    from sqlalchemy import func

    from ..models import ItemType

    by_status = dict(
        db.execute(select(Item.status_id, func.count()).where(Item.is_archived.is_(False)).group_by(Item.status_id)).all()
    )
    assigned = db.scalar(select(func.count()).select_from(Item).where(Item.is_archived.is_(False), Item.assignee_name.is_not(None))) or 0
    low = db.scalar(
        select(func.count())
        .select_from(Item)
        .join(ItemType, ItemType.id == Item.item_type_id)
        .where(Item.is_archived.is_(False), ItemType.tracking == "bulk", ItemType.min_quantity.is_not(None),
               Item.quantity < ItemType.min_quantity)
    ) or 0
    return {
        "items": sum(by_status.values()),
        "by_status": [{"status_id": k, "count": v} for k, v in by_status.items()],
        "locations": db.scalar(select(func.count()).select_from(Location).where(Location.is_archived.is_(False))) or 0,
        "assigned": assigned,
        "low_stock": low,
    }


@router.get("/history")
def history(
    entity_type: str | None = None,
    entity_id: int | None = None,
    before_id: int | None = None,
    limit: int = 50,
    db: Session = Depends(get_db),
    _u: User = Depends(require_viewer),
):
    stmt = select(Event)
    if entity_type:
        stmt = stmt.where(Event.entity_type == entity_type)
    if entity_id is not None:
        stmt = stmt.where(Event.entity_id == entity_id)
    if before_id:
        stmt = stmt.where(Event.id < before_id)
    rows = list(db.scalars(stmt.order_by(Event.occurred_at.desc(), Event.id.desc()).limit(max(1, min(limit, 200)))))
    users = {u.id: u for u in db.scalars(select(User).where(User.id.in_({e.user_id for e in rows if e.user_id})))}
    out = [event_dict(e, users) for e in rows]
    if not entity_type:
        # Activity feed: add a short label for each entity.
        refs = Refs(db)
        item_ids = {e.entity_id for e in rows if e.entity_type == "item"}
        names = {i.id: (i.code, i.name) for i in db.scalars(select(Item).where(Item.id.in_(item_ids)))} if item_ids else {}
        for ev in out:
            if ev["entity_type"] == "item" and ev["entity_id"] in names:
                ev["entity_label"] = f"{names[ev['entity_id']][1]} ({names[ev['entity_id']][0]})"
            elif ev["entity_type"] == "location":
                loc = refs.locations.get(ev["entity_id"])
                ev["entity_label"] = f"{loc.name} ({loc.code})" if loc else None
    return out
