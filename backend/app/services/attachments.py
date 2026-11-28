"""Photos and documents attached to items and locations, stored under DATA_DIR/attachments.

Photos are re-encoded: orientation is fixed, very large images are downscaled and metadata
(including GPS position from phone cameras) is dropped. A small JPEG thumbnail is created.
"""

from __future__ import annotations

import io
import logging
import os
import uuid
from pathlib import Path

from PIL import Image, ImageOps, UnidentifiedImageError
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..models import Attachment, User

log = logging.getLogger("quickims.attachments")
_ROOT: Path | None = None
MAX_IMAGE_SIDE = 2560
THUMB_SIDE = 360
INLINE_TYPES = {"image/jpeg", "image/png", "image/webp", "image/gif", "application/pdf"}
_EXT = {"image/jpeg": ".jpg", "image/png": ".png", "application/pdf": ".pdf"}


class AttachmentError(ValueError):
    pass


def init_storage(root: Path) -> None:
    global _ROOT
    _ROOT = root
    root.mkdir(parents=True, exist_ok=True)


def root() -> Path:
    if _ROOT is None:
        raise RuntimeError("Attachment storage not initialised")
    return _ROOT


def path_for(att: Attachment, thumb: bool = False) -> Path:
    name = att.storage_name + (".thumb.jpg" if thumb else "")
    return root() / name[:2] / name


def attachment_dict(att: Attachment, users: dict[int, User] | None = None) -> dict:
    u = (users or {}).get(att.created_by_id)
    return {
        "id": att.id,
        "entity_type": att.entity_type,
        "entity_id": att.entity_id,
        "filename": att.filename,
        "content_type": att.content_type,
        "size": att.size,
        "has_thumb": att.has_thumb,
        "is_image": att.content_type.startswith("image/"),
        "note": att.note,
        "created_by": (u.display_name or u.username) if u else None,
        "created_at": att.created_at.isoformat(),
        "url": f"/api/attachments/{att.id}/file",
        "thumb_url": f"/api/attachments/{att.id}/thumb" if att.has_thumb else None,
    }


def _clean_filename(name: str) -> str:
    base = os.path.basename(name or "file").replace("\x00", "").strip() or "file"
    return base[:200]


def store(
    db: Session, entity_type: str, entity_id: int, filename: str, content_type: str, data: bytes, user: User | None, note: str = ""
) -> Attachment:
    if not data:
        raise AttachmentError("The file is empty")
    content_type = (content_type or "application/octet-stream").split(";")[0].strip().lower()
    storage_name = uuid.uuid4().hex
    has_thumb = False
    thumb_bytes = None
    if content_type.startswith("image/") and content_type not in ("image/svg+xml",):
        try:
            img = Image.open(io.BytesIO(data))
            img.load()
            img = ImageOps.exif_transpose(img)
            if max(img.size) > MAX_IMAGE_SIDE:
                img.thumbnail((MAX_IMAGE_SIDE, MAX_IMAGE_SIDE))
            has_alpha = img.mode in ("RGBA", "LA", "P") and "transparency" in img.info or img.mode in ("RGBA", "LA")
            out = io.BytesIO()
            if has_alpha:
                img.save(out, "PNG", optimize=True)
                content_type = "image/png"
            else:
                img.convert("RGB").save(out, "JPEG", quality=85, optimize=True)
                content_type = "image/jpeg"
            data = out.getvalue()
            thumb = img.convert("RGB")
            thumb.thumbnail((THUMB_SIDE, THUMB_SIDE))
            tb = io.BytesIO()
            thumb.save(tb, "JPEG", quality=80)
            thumb_bytes = tb.getvalue()
            has_thumb = True
            stem, _ = os.path.splitext(_clean_filename(filename))
            filename = stem + _EXT[content_type]
        except (UnidentifiedImageError, OSError, Image.DecompressionBombError) as exc:
            log.info("Stored %s without image processing: %s", filename, exc)
    att = Attachment(
        entity_type=entity_type,
        entity_id=entity_id,
        filename=_clean_filename(filename),
        content_type=content_type,
        size=len(data),
        storage_name=storage_name,
        has_thumb=has_thumb,
        note=note or "",
        created_by_id=user.id if user else None,
    )
    target = path_for(att)
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(data)
    if thumb_bytes:
        path_for(att, thumb=True).write_bytes(thumb_bytes)
    db.add(att)
    return att


def remove(db: Session, att: Attachment) -> None:
    for thumb in (False, True):
        try:
            path_for(att, thumb).unlink(missing_ok=True)
        except OSError as exc:  # pragma: no cover
            log.warning("Could not delete %s: %s", path_for(att, thumb), exc)
    db.delete(att)


def list_for(db: Session, entity_type: str, entity_id: int) -> list[Attachment]:
    return list(
        db.scalars(
            select(Attachment)
            .where(Attachment.entity_type == entity_type, Attachment.entity_id == entity_id)
            .order_by(Attachment.created_at.desc())
        )
    )


def delete_entity_attachments(db: Session, entity_type: str, entity_id: int) -> None:
    for att in list_for(db, entity_type, entity_id):
        remove(db, att)
