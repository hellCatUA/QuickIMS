from __future__ import annotations

import logging
import os
import shutil
import sqlite3
import stat
import tarfile
import tempfile
import time
from dataclasses import dataclass
from datetime import datetime
from functools import cached_property
from typing import Any, BinaryIO, Iterator

from fastapi import APIRouter, Depends, File, HTTPException, Request, UploadFile
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..auth.oidc import SSOError, test_configuration
from ..auth.passwords import hash_password, validate_new_password
from ..auth.sessions import delete_user_sessions, request_is_https
from ..db import get_db
from ..deps import get_cfg, require_admin
from ..models import User
from ..routers.auth import callback_url
from ..services import importer
from ..services.sysconfig import SystemConfig
from ..services.users import active_admin_count, user_dict

log = logging.getLogger("quickims.backup")
router = APIRouter(prefix="/api/admin")


# ---- system configuration ------------------------------------------------------------------

def _system_payload(request: Request, cfg: SystemConfig) -> dict:
    # what this browser gets: also Secure for a request to the saved https:// address that arrived as plain
    # HTTP (auth/sessions.py request_is_https), as the sign-in itself does
    attrs = cfg.cookie_attrs(request_is_https(request, cfg))
    proxy = request.app.state.proxy_monitor.report(request.scope, cfg["public_url"])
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
            # reverse proxy trust (FORWARDED_ALLOW_IPS): what is trusted, where that came from, proxies
            # whose headers were ignored, and what this request looked like
            "proxy": proxy,
            # [{code, message}] to show as warnings on this page (codes: proxy_not_trusted,
            # proxy_headers_ignored, proxy_trusts_everyone, request_not_https)
            "warnings": list(proxy["warnings"]),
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


_BLOCK = tarfile.BLOCKSIZE  # 512
_RECORD = tarfile.RECORDSIZE  # 10240: tar pads the archive to whole records
_CHUNK = 1024 * 1024


@dataclass
class _Member:
    info: tarfile.TarInfo
    path: str | None = None  # regular file to read while streaming
    fileobj: BinaryIO | None = None  # or an already open file (the database snapshot)

    @cached_property
    def header(self) -> bytes:
        return self.info.tobuf(tarfile.PAX_FORMAT, "utf-8", "surrogateescape")

    @property
    def length(self) -> int:
        return len(self.header) + self.info.size + (-self.info.size % _BLOCK)


def _info(name: str, st: os.stat_result, kind: bytes) -> tarfile.TarInfo:
    info = tarfile.TarInfo(name)
    info.type = kind
    info.mode = stat.S_IMODE(st.st_mode)
    info.mtime = int(st.st_mtime)
    info.uid, info.gid = st.st_uid, st.st_gid
    info.size = st.st_size if kind == tarfile.REGTYPE else 0
    return info


def _attachment_members(root: str) -> list[_Member]:
    """attachments/ as tar members: directories and regular files only (no links, sockets, ...)."""
    members = [_Member(_info("attachments", os.lstat(root), tarfile.DIRTYPE))]
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames.sort()
        rel = os.path.relpath(dirpath, root)
        prefix = "attachments" if rel == "." else f"attachments/{rel.replace(os.sep, '/')}"
        for name in list(dirnames):
            st = os.lstat(os.path.join(dirpath, name))
            if stat.S_ISDIR(st.st_mode):
                members.append(_Member(_info(f"{prefix}/{name}", st, tarfile.DIRTYPE)))
            else:
                dirnames.remove(name)
        for name in sorted(filenames):
            path = os.path.join(dirpath, name)
            st = os.lstat(path)
            if stat.S_ISREG(st.st_mode):
                members.append(_Member(_info(f"{prefix}/{name}", st, tarfile.REGTYPE), path=path))
            else:
                log.warning("Backup skips %s (not a regular file)", path)
    return members


def _archive_size(members: list[_Member]) -> int:
    size = sum(m.length for m in members) + 2 * _BLOCK
    return size + (-size % _RECORD)


def _stream_tar(members: list[_Member], workdir: str, total: int) -> Iterator[bytes]:
    """The tar archive, produced while it is sent: the first bytes leave within moments however large
    the attachments folder is, so a reverse proxy's read timeout (NPM: 90 s) never fires."""
    sent = 0
    started = time.monotonic()
    try:
        for m in members:
            yield m.header
            sent += len(m.header)
            if m.info.type == tarfile.REGTYPE:
                left = m.info.size
                try:
                    f = m.fileobj or open(m.path, "rb")  # noqa: SIM115 - closed below
                except OSError as exc:  # deleted since the listing: keep the archive readable
                    log.warning("Backup: %s is gone (%s); stored as zeros", m.path, exc)
                    f = None
                try:
                    while left > 0 and f is not None:
                        chunk = f.read(min(_CHUNK, left))
                        if not chunk:
                            break  # shrank since the listing
                        left -= len(chunk)
                        sent += len(chunk)
                        yield chunk
                finally:
                    if f is not None:
                        f.close()
                while left > 0:
                    pad = min(_CHUNK, left)
                    left -= pad
                    sent += pad
                    yield bytes(pad)
                pad = -m.info.size % _BLOCK
                if pad:
                    sent += pad
                    yield bytes(pad)
        yield bytes(total - sent)  # two zero blocks, then up to a whole record
        log.info("Backup sent: %d files, %.1f MB in %.1f s", sum(1 for m in members if m.info.type == tarfile.REGTYPE),
                 total / 1e6, time.monotonic() - started)
    finally:
        for m in members:
            if m.fileobj is not None and not m.fileobj.closed:
                m.fileobj.close()
        shutil.rmtree(workdir, ignore_errors=True)


@router.get("/backup")
def backup(request: Request, include_files: bool = True, user: User = Depends(require_admin)):
    """Consistent snapshot of the database (and the attachments) as a .tar archive, streamed.

    The database is copied with SQLite's online backup first; the attachments are read while the
    archive is sent. Photos and PDFs are compressed already, so the archive is not gzipped.
    """
    boot = request.app.state.boot
    workdir = tempfile.mkdtemp(dir=boot.tmp_dir)
    try:
        snapshot = os.path.join(workdir, "quickims.db")
        src = sqlite3.connect(_sqlite_path(request))
        dst = sqlite3.connect(snapshot)
        try:
            src.backup(dst)
        finally:
            dst.close()
            src.close()
        db_file = open(snapshot, "rb")  # noqa: SIM115 - closed by _stream_tar
        # Linux keeps an open file readable after it is deleted: nothing is left in tmp/ even if the
        # download is cancelled (elsewhere the folder is removed when the stream ends).
        shutil.rmtree(workdir, ignore_errors=True)
        st = os.fstat(db_file.fileno())
        info = _info("quickims.db", st, tarfile.REGTYPE)
        info.mtime = int(time.time())
        members = [_Member(info, fileobj=db_file)]
        if include_files and boot.attachments_dir.exists():
            members += _attachment_members(str(boot.attachments_dir))
    except BaseException:
        shutil.rmtree(workdir, ignore_errors=True)
        raise
    total = _archive_size(members)
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    name = f"quickims-backup-{stamp}.tar" if include_files else f"quickims-database-{stamp}.tar"
    log.info("Backup for %s: %d entries, %.1f MB", user.username, len(members), total / 1e6)
    return StreamingResponse(
        _stream_tar(members, workdir, total),
        media_type="application/x-tar",
        headers={"Content-Disposition": f'attachment; filename="{name}"', "Content-Length": str(total)},
    )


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
