from __future__ import annotations

import os
import shutil
import sqlite3
import tarfile
import tempfile
from datetime import datetime
from typing import Any

from fastapi import APIRouter, BackgroundTasks, Depends, File, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..auth.oidc import SSOError, test_configuration
from ..auth.passwords import hash_password, validate_new_password
from ..auth.sessions import delete_user_sessions
from ..db import get_db
from ..deps import get_cfg, require_admin
from ..models import User
from ..routers.auth import callback_url
from ..services import importer
from ..services.sysconfig import SystemConfig
from ..services.users import active_admin_count, user_dict

router = APIRouter(prefix="/api/admin")


# ---- system configuration ------------------------------------------------------------------

def _system_payload(request: Request, cfg: SystemConfig) -> dict:
    attrs = cfg.cookie_attrs(request.url.scheme == "https")
    return {
        "settings": cfg.admin_dict(),
        "derived": {
            "redirect_uri": callback_url(cfg, request),
            "frame_ancestors": cfg.frame_ancestors,
            "cookie": attrs,
            "nextcloud_oidc_discovery": (cfg["nextcloud_url"].rstrip("/") + "/index.php/.well-known/openid-configuration")
            if cfg["nextcloud_url"] else "",
            "detected_url": str(request.base_url).rstrip("/"),
            "request_scheme": request.url.scheme,
        },
    }


@router.get("/system")
def get_system(request: Request, cfg: SystemConfig = Depends(get_cfg), _u: User = Depends(require_admin)):
    return _system_payload(request, cfg)


class SystemIn(BaseModel):
    changes: dict[str, Any]
    clear_secrets: list[str] = []


@router.put("/system")
def put_system(body: SystemIn, request: Request, db: Session = Depends(get_db), _u: User = Depends(require_admin)):
    store = request.app.state.config
    try:
        ignored = store.update(db, body.changes)
    except ValueError as exc:
        raise HTTPException(400, str(exc))
    for key in body.clear_secrets:
        if key in ("oidc_client_secret", "nc_client_secret"):
            store.clear_secret(db, key)
    cfg = store.get()
    if not cfg["local_login"] and not cfg.sso_enabled:
        store.update(db, {"local_login": True})
        cfg = store.get()
        ignored.append("local_login (kept on: no single sign-on is configured)")
    return {**_system_payload(request, cfg), "ignored": ignored}


@router.post("/system/test-sso")
def test_sso(cfg: SystemConfig = Depends(get_cfg), _u: User = Depends(require_admin)):
    try:
        return test_configuration(cfg)
    except SSOError as exc:
        return {"ok": False, "error": str(exc)}


# ---- users -----------------------------------------------------------------------------------

@router.get("/users")
def list_users(db: Session = Depends(get_db), _u: User = Depends(require_admin)):
    return [user_dict(u, with_admin_fields=True) for u in db.scalars(select(User).order_by(User.username))]


class LocalUserIn(BaseModel):
    username: str = Field(min_length=2, max_length=64, pattern=r"^[A-Za-z0-9_.@-]+$")
    password: str
    display_name: str = ""
    role: str = Field(default="editor", pattern="^(viewer|editor|admin)$")


@router.post("/users")
def create_local_user(body: LocalUserIn, db: Session = Depends(get_db), _u: User = Depends(require_admin)):
    problem = validate_new_password(body.password)
    if problem:
        raise HTTPException(400, problem)
    subject = f"local:{body.username}"
    if db.scalar(select(User).where(User.subject == subject)):
        raise HTTPException(409, "That username is taken")
    user = User(subject=subject, username=body.username, display_name=body.display_name or body.username,
                password_hash=hash_password(body.password), role=body.role, role_locked=True)
    db.add(user)
    db.commit()
    return user_dict(user, with_admin_fields=True)


class UserPatch(BaseModel):
    role: str | None = Field(default=None, pattern="^(viewer|editor|admin)$")
    role_locked: bool | None = None
    is_active: bool | None = None
    display_name: str | None = None
    password: str | None = None


@router.patch("/users/{user_id}")
def patch_user(user_id: int, body: UserPatch, db: Session = Depends(get_db), admin: User = Depends(require_admin)):
    user = db.get(User, user_id)
    if user is None:
        raise HTTPException(404, "User not found")
    demoting = (body.role and body.role != "admin") or body.is_active is False
    if demoting and user.role == "admin" and active_admin_count(db) <= 1:
        raise HTTPException(400, "Keep at least one active administrator")
    if body.role is not None:
        user.role = body.role
        user.role_locked = True if body.role_locked is None else body.role_locked
    elif body.role_locked is not None:
        user.role_locked = body.role_locked
    if body.display_name is not None:
        user.display_name = body.display_name
    if body.password:
        if not user.subject.startswith("local:"):
            raise HTTPException(400, "Passwords only exist for local accounts")
        problem = validate_new_password(body.password)
        if problem:
            raise HTTPException(400, problem)
        user.password_hash = hash_password(body.password)
    if body.is_active is not None:
        user.is_active = body.is_active
    db.commit()
    if body.is_active is False or body.password:
        delete_user_sessions(db, user.id)
    return user_dict(user, with_admin_fields=True)


# ---- backup ------------------------------------------------------------------------------------

def _sqlite_path(request: Request) -> str:
    url = request.app.state.boot.database_url
    if not url.startswith("sqlite:///"):
        raise HTTPException(400, "Built-in backup supports the SQLite database only")
    return url[len("sqlite:///"):]


@router.get("/backup")
def backup(request: Request, background: BackgroundTasks, include_files: bool = True, _u: User = Depends(require_admin)):
    """Consistent snapshot of the database (and attachments) as .tar.gz."""
    boot = request.app.state.boot
    workdir = tempfile.mkdtemp(dir=boot.tmp_dir)
    background.add_task(shutil.rmtree, workdir, True)
    snapshot = os.path.join(workdir, "quickims.db")
    src = sqlite3.connect(_sqlite_path(request))
    dst = sqlite3.connect(snapshot)
    try:
        src.backup(dst)
    finally:
        dst.close()
        src.close()
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    archive = os.path.join(workdir, f"quickims-backup-{stamp}.tar.gz")
    with tarfile.open(archive, "w:gz") as tar:
        tar.add(snapshot, arcname="quickims.db")
        if include_files and boot.attachments_dir.exists():
            tar.add(boot.attachments_dir, arcname="attachments")
    return FileResponse(archive, media_type="application/gzip", filename=os.path.basename(archive))


# ---- import ------------------------------------------------------------------------------------

@router.post("/import/preview")
async def import_preview(request: Request, file: UploadFile = File(...), db: Session = Depends(get_db), _u: User = Depends(require_admin)):
    data = await file.read(30 * 1024 * 1024 + 1)
    if len(data) > 30 * 1024 * 1024:
        raise HTTPException(413, "File is too large (max 30 MB)")
    try:
        return importer.parse_file(db, request.app.state.boot.tmp_dir, file.filename or "", data)
    except Exception as exc:  # bad CSV/XLSX in many shapes
        raise HTTPException(400, f"Could not read the file: {exc}")


class ImportIn(BaseModel):
    token: str
    mapping: dict[str, str]
    options: dict[str, Any] = {}
    dry_run: bool = True


@router.post("/import/run")
def import_run(body: ImportIn, request: Request, db: Session = Depends(get_db), user: User = Depends(require_admin)):
    try:
        return importer.run_import(db, user, request.app.state.boot.tmp_dir, body.token, body.mapping, body.options, body.dry_run)
    except ValueError as exc:
        db.rollback()
        raise HTTPException(400, str(exc))
