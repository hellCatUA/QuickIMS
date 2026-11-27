"""Server-side sessions. The cookie only carries a random token; the DB holds the rest."""

from __future__ import annotations

import hashlib
import secrets
from datetime import datetime, timedelta, timezone

from fastapi import Request, Response
from sqlalchemy import delete, select
from sqlalchemy.orm import Session

from ..models import AuthSession, User
from ..services.sysconfig import SystemConfig

SESSION_COOKIE = "qims_session"
LOGIN_COOKIE = "qims_login"
_RENEW_AFTER = timedelta(hours=1)


def _hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def request_is_https(request: Request) -> bool:
    return request.url.scheme == "https"


def create_session(db: Session, user: User, user_agent: str, days: int) -> str:
    token = secrets.token_urlsafe(32)
    now = datetime.now(timezone.utc)
    db.add(
        AuthSession(
            token_hash=_hash(token),
            user_id=user.id,
            csrf_token=secrets.token_urlsafe(24),
            created_at=now,
            last_seen_at=now,
            expires_at=now + timedelta(days=max(1, days)),
            user_agent=(user_agent or "")[:255],
        )
    )
    user.last_login_at = now
    # Opportunistic cleanup of expired sessions.
    db.execute(delete(AuthSession).where(AuthSession.expires_at < now))
    db.commit()
    return token


def resolve_session(db: Session, token: str | None, days: int) -> tuple[AuthSession, User] | None:
    if not token:
        return None
    sess = db.scalar(select(AuthSession).where(AuthSession.token_hash == _hash(token)))
    if sess is None:
        return None
    now = datetime.now(timezone.utc)
    if sess.expires_at <= now:
        db.delete(sess)
        db.commit()
        return None
    user = db.get(User, sess.user_id)
    if user is None or not user.is_active:
        return None
    if now - sess.last_seen_at > _RENEW_AFTER:  # sliding expiration
        sess.last_seen_at = now
        sess.expires_at = now + timedelta(days=max(1, days))
        db.commit()
    return sess, user


def delete_session(db: Session, token: str | None) -> None:
    if token:
        db.execute(delete(AuthSession).where(AuthSession.token_hash == _hash(token)))
        db.commit()


def delete_user_sessions(db: Session, user_id: int) -> None:
    db.execute(delete(AuthSession).where(AuthSession.user_id == user_id))
    db.commit()


def set_cookie(response: Response, name: str, value: str, cfg: SystemConfig, request: Request, max_age: int) -> None:
    attrs = cfg.cookie_attrs(request_is_https(request))
    response.set_cookie(
        name,
        value,
        max_age=max_age,
        path="/",
        httponly=True,
        secure=attrs["secure"],
        samesite=attrs["samesite"],
        partitioned=attrs["partitioned"],
    )


def clear_cookie(response: Response, name: str, cfg: SystemConfig, request: Request) -> None:
    attrs = cfg.cookie_attrs(request_is_https(request))
    response.delete_cookie(
        name,
        path="/",
        httponly=True,
        secure=attrs["secure"],
        samesite=attrs["samesite"],
        partitioned=attrs["partitioned"],
    )
