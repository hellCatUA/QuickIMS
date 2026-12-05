"""Scan rules (Administration -> Scan rules): viewers read them (they are also in the bootstrap),
administrators write them. See services/scan_rules.py for the rule format."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from ..db import get_db
from ..deps import require_admin, require_viewer
from ..models import ItemType, ScanRule, User
from ..services.scan_rules import RuleError, normalize_rule, rule_dict

router = APIRouter(prefix="/api")


class RuleIn(BaseModel):
    name: str = ""
    enabled: bool = True
    type_ids: list[Any] = []
    outputs: list[Any] = []


class OrderIn(BaseModel):
    ids: list[int] = Field(max_length=1000)


def _ordered(db: Session) -> list[ScanRule]:
    return list(db.scalars(select(ScanRule).order_by(ScanRule.sort_order, ScanRule.id)))


def _normalized(db: Session, body: dict) -> dict:
    known = set(db.scalars(select(ItemType.id)))
    try:
        return normalize_rule(body, known)
    except RuleError as exc:
        raise HTTPException(422, {"message": "Invalid scan rule", "errors": exc.errors})


def _rule_or_404(db: Session, rule_id: int) -> ScanRule:
    r = db.get(ScanRule, rule_id)
    if r is None:
        raise HTTPException(404, "Scan rule not found")
    return r


@router.get("/scan-rules")
def list_rules(db: Session = Depends(get_db), _u: User = Depends(require_viewer)):
    return [rule_dict(r) for r in _ordered(db)]


@router.post("/scan-rules")
def create_rule(body: RuleIn, db: Session = Depends(get_db), _u: User = Depends(require_admin)):
    data = _normalized(db, body.model_dump())
    last = db.scalar(select(func.max(ScanRule.sort_order)))
    r = ScanRule(**data, sort_order=(last + 1) if last is not None else 0)
    db.add(r)
    db.commit()
    return rule_dict(r)


@router.put("/scan-rules/order")  # before /scan-rules/{rule_id}
def order_rules(body: OrderIn, db: Session = Depends(get_db), _u: User = Depends(require_admin)):
    """The listed rules first, in this order; rules left out keep their order after them."""
    rules = _ordered(db)
    by_id = {r.id: r for r in rules}
    first: list[ScanRule] = []
    for i in body.ids:
        r = by_id.get(i)
        if r is not None and r not in first:
            first.append(r)
    for n, r in enumerate(first + [r for r in rules if r not in first]):
        r.sort_order = n
    db.commit()
    return [rule_dict(r) for r in _ordered(db)]


@router.put("/scan-rules/{rule_id}")
def update_rule(rule_id: int, body: RuleIn, db: Session = Depends(get_db), _u: User = Depends(require_admin)):
    """Keys the body leaves out keep their stored values (so the On/Off switch can send only "enabled")."""
    r = _rule_or_404(db, rule_id)
    current = rule_dict(r)
    given = body.model_dump(include=body.model_fields_set)
    data = _normalized(db, {**current, **given})
    for k, v in data.items():
        setattr(r, k, v)
    db.commit()
    return rule_dict(r)


@router.delete("/scan-rules/{rule_id}")
def delete_rule(rule_id: int, db: Session = Depends(get_db), _u: User = Depends(require_admin)):
    r = _rule_or_404(db, rule_id)
    db.delete(r)
    db.commit()
    return {"ok": True}
