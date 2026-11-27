from __future__ import annotations

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from ..auth.oidc import Identity
from ..auth.passwords import hash_password
from ..auth.roles import role_from_groups
from ..models import User
from .sysconfig import SystemConfig


class AccessDenied(Exception):
    pass


def user_dict(user: User, with_admin_fields: bool = False) -> dict:
    out = {
        "id": user.id,
        "username": user.username,
        "display_name": user.display_name or user.username,
        "email": user.email,
        "role": user.role,
        "is_local": user.subject.startswith("local:"),
    }
    if with_admin_fields:
        out.update(
            {
                "subject": user.subject,
                "groups": user.groups or [],
                "role_locked": user.role_locked,
                "is_active": user.is_active,
                "created_at": user.created_at.isoformat() if user.created_at else None,
                "last_login_at": user.last_login_at.isoformat() if user.last_login_at else None,
            }
        )
    return out


def active_admin_count(db: Session) -> int:
    return db.scalar(select(func.count()).select_from(User).where(User.role == "admin", User.is_active.is_(True))) or 0


def upsert_sso_user(db: Session, cfg: SystemConfig, ident: Identity) -> User:
    role = role_from_groups(cfg, ident.groups)
    user = db.scalar(select(User).where(User.subject == ident.subject))
    if user is not None and not user.is_active:
        raise AccessDenied("Your account is disabled in QuickIMS. Ask an administrator.")
    if role is None and not (user is not None and user.role_locked):
        raise AccessDenied("Your account is not in a group that may use QuickIMS.")
    if user is None:
        user = User(subject=ident.subject, username=ident.username, role=role or "viewer")
        if active_admin_count(db) == 0:
            user.role = "admin"  # bootstrap: first person in becomes admin
        db.add(user)
    elif not user.role_locked and role is not None:
        user.role = role
    user.username = ident.username or user.username
    user.display_name = ident.display_name or user.username
    user.email = ident.email
    user.groups = ident.groups
    db.commit()
    db.refresh(user)
    return user


def ensure_local_admin(db: Session, username: str, password: str) -> User:
    """Create or reset the bootstrap admin from ADMIN_USERNAME / ADMIN_PASSWORD."""
    subject = f"local:{username}"
    user = db.scalar(select(User).where(User.subject == subject))
    if user is None:
        user = User(subject=subject, username=username, display_name=username)
        db.add(user)
    user.password_hash = hash_password(password)
    user.role = "admin"
    user.role_locked = True
    user.is_active = True
    db.commit()
    return user
