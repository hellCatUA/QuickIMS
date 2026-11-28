from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

from sqlalchemy.orm import Session

from ..models import Event, User


def record(
    db: Session,
    entity_type: str,
    entity_id: int,
    action: str,
    *,
    user: User | None = None,
    summary: str = "",
    data: dict[str, Any] | None = None,
    workflow_id: int | None = None,
    op_id: str | None = None,
    occurred_at: datetime | None = None,
) -> Event:
    ev = Event(
        entity_type=entity_type,
        entity_id=entity_id,
        action=action,
        summary=summary[:500],
        data=data or {},
        user_id=user.id if user else None,
        workflow_id=workflow_id,
        op_id=op_id,
        occurred_at=occurred_at or datetime.now(timezone.utc),
    )
    db.add(ev)
    return ev


def event_dict(ev: Event, users: dict[int, User]) -> dict:
    u = users.get(ev.user_id) if ev.user_id else None
    return {
        "id": ev.id,
        "entity_type": ev.entity_type,
        "entity_id": ev.entity_id,
        "action": ev.action,
        "summary": ev.summary,
        "data": ev.data or {},
        "user": {"id": u.id, "name": u.display_name or u.username} if u else None,
        "workflow_id": ev.workflow_id,
        "occurred_at": ev.occurred_at.isoformat(),
        "created_at": ev.created_at.isoformat(),
    }
