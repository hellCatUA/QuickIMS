from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..db import get_db
from ..deps import require_admin, require_editor, require_viewer
from ..models import User, Workflow
from ..services.ops import apply_ops
from ..services.workflows import DEFAULTS, KINDS, WorkflowError, normalize_options

router = APIRouter(prefix="/api")


def workflow_dict(w: Workflow) -> dict:
    return {
        "id": w.id, "name": w.name, "description": w.description, "icon": w.icon, "color": w.color,
        "kind": w.kind, "options": normalize_options(w.kind, w.options), "is_active": w.is_active,
        "sort_order": w.sort_order,
    }


class WorkflowIn(BaseModel):
    name: str = Field(min_length=1, max_length=150)
    description: str = ""
    icon: str = ""
    color: str = ""
    kind: str
    options: dict[str, Any] = {}
    is_active: bool = True
    sort_order: int = 0


@router.get("/workflows")
def list_workflows(db: Session = Depends(get_db), _u: User = Depends(require_viewer)):
    return [workflow_dict(w) for w in db.scalars(select(Workflow).order_by(Workflow.sort_order, Workflow.id))]


@router.get("/workflows/defaults")
def workflow_defaults(_u: User = Depends(require_viewer)):
    return {"kinds": list(KINDS), "defaults": DEFAULTS}


def _save(w: Workflow, body: WorkflowIn) -> None:
    options = dict(body.options or {})
    if w.id is not None and body.kind == "receive" and "quick" not in options and "quick" in (w.options or {}):
        # options without "quick" come from a tab or a cached app from before Quick scan: keep the stored ones
        options["quick"] = w.options["quick"]
    try:
        opts = normalize_options(body.kind, options)
    except WorkflowError as exc:
        raise HTTPException(400, str(exc))
    w.name, w.description, w.icon, w.color = body.name, body.description, body.icon, body.color
    w.kind, w.options, w.is_active, w.sort_order = body.kind, opts, body.is_active, body.sort_order


@router.post("/workflows")
def create_workflow(body: WorkflowIn, db: Session = Depends(get_db), _u: User = Depends(require_admin)):
    w = Workflow()
    _save(w, body)
    db.add(w)
    db.commit()
    return workflow_dict(w)


@router.put("/workflows/{workflow_id}")
def update_workflow(workflow_id: int, body: WorkflowIn, db: Session = Depends(get_db), _u: User = Depends(require_admin)):
    w = db.get(Workflow, workflow_id)
    if w is None:
        raise HTTPException(404, "Workflow not found")
    _save(w, body)
    db.commit()
    return workflow_dict(w)


@router.delete("/workflows/{workflow_id}")
def delete_workflow(workflow_id: int, db: Session = Depends(get_db), _u: User = Depends(require_admin)):
    w = db.get(Workflow, workflow_id)
    if w is None:
        raise HTTPException(404, "Workflow not found")
    db.delete(w)
    db.commit()
    return {"ok": True}


class OpIn(BaseModel):
    id: str = Field(min_length=1, max_length=64)
    type: str
    payload: dict[str, Any] = {}
    performed_at: str | None = None


class OpsIn(BaseModel):
    ops: list[OpIn] = Field(min_length=1, max_length=500)


@router.post("/ops")
def post_ops(body: OpsIn, db: Session = Depends(get_db), user: User = Depends(require_editor)):
    return {"results": apply_ops(db, user, [o.model_dump() for o in body.ops])}
