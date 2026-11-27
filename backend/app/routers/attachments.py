from __future__ import annotations

from urllib.parse import quote

from fastapi import APIRouter, Depends, File, Form, HTTPException, UploadFile
from fastapi.responses import FileResponse
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..db import get_db
from ..deps import get_cfg, require_editor, require_viewer
from ..models import Attachment, Item, Location, User
from ..services import attachments as store
from ..services.events import record
from ..services.sysconfig import SystemConfig

router = APIRouter(prefix="/api/attachments")


def _entity_exists(db: Session, entity_type: str, entity_id: int) -> bool:
    model = {"item": Item, "location": Location}.get(entity_type)
    return model is not None and db.get(model, entity_id) is not None


@router.get("")
def list_attachments(entity_type: str, entity_id: int, db: Session = Depends(get_db), _u: User = Depends(require_viewer)):
    rows = store.list_for(db, entity_type, entity_id)
    users = {u.id: u for u in db.scalars(select(User).where(User.id.in_({a.created_by_id for a in rows if a.created_by_id})))}
    return [store.attachment_dict(a, users) for a in rows]


@router.post("")
async def upload(
    entity_type: str = Form(...),
    entity_id: int = Form(...),
    note: str = Form(""),
    file: UploadFile = File(...),
    db: Session = Depends(get_db),
    cfg: SystemConfig = Depends(get_cfg),
    user: User = Depends(require_editor),
):
    if not _entity_exists(db, entity_type, entity_id):
        raise HTTPException(404, "Item or location not found")
    limit = max(1, cfg["max_upload_mb"]) * 1024 * 1024
    chunks, size = [], 0
    while chunk := await file.read(1024 * 1024):
        size += len(chunk)
        if size > limit:
            raise HTTPException(413, f"File is larger than {cfg['max_upload_mb']} MB")
        chunks.append(chunk)
    try:
        att = store.store(db, entity_type, entity_id, file.filename or "file", file.content_type or "", b"".join(chunks), user, note)
    except store.AttachmentError as exc:
        raise HTTPException(400, str(exc))
    db.flush()
    record(db, entity_type, entity_id, "attachment", user=user, summary=f"Attached {att.filename}",
           data={"attachment_id": att.id, "filename": att.filename})
    db.commit()
    return store.attachment_dict(att, {user.id: user})


def _serve(att: Attachment, thumb: bool) -> FileResponse:
    path = store.path_for(att, thumb=thumb)
    if not path.exists():
        raise HTTPException(404, "File is missing on disk")
    media = "image/jpeg" if thumb else att.content_type
    inline = thumb or att.content_type in store.INLINE_TYPES
    disposition = "inline" if inline else "attachment"
    headers = {
        "Content-Disposition": f"{disposition}; filename*=UTF-8''{quote(att.filename)}",
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "private, max-age=86400",
        "Content-Security-Policy": "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox",
    }
    return FileResponse(path, media_type=media if inline else "application/octet-stream", headers=headers)


@router.get("/{attachment_id}/file")
def download(attachment_id: int, db: Session = Depends(get_db), _u: User = Depends(require_viewer)):
    att = db.get(Attachment, attachment_id)
    if att is None:
        raise HTTPException(404, "Attachment not found")
    return _serve(att, thumb=False)


@router.get("/{attachment_id}/thumb")
def thumb(attachment_id: int, db: Session = Depends(get_db), _u: User = Depends(require_viewer)):
    att = db.get(Attachment, attachment_id)
    if att is None or not att.has_thumb:
        raise HTTPException(404, "No thumbnail")
    return _serve(att, thumb=True)


@router.delete("/{attachment_id}")
def delete(attachment_id: int, db: Session = Depends(get_db), user: User = Depends(require_editor)):
    att = db.get(Attachment, attachment_id)
    if att is None:
        raise HTTPException(404, "Attachment not found")
    record(db, att.entity_type, att.entity_id, "attachment_removed", user=user, summary=f"Removed {att.filename}")
    store.remove(db, att)
    db.commit()
    return {"ok": True}
