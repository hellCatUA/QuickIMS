from __future__ import annotations

import logging
import secrets
from datetime import datetime
from typing import Any

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import Response
from pydantic import BaseModel, Field
from sqlalchemy import select, update
from sqlalchemy.orm import Session

from ..db import get_db
from ..deps import get_cfg, require_admin, require_editor, require_viewer
from ..labels.context import (
    PLACEHOLDERS,
    blank_context,
    item_context,
    location_context,
    pick_template,
    sample_context,
)
from ..labels.output import check_port, send_raw, to_pdf, to_png, to_zpl
from ..labels.render import LabelError, render_label, rotate, validate_template
from ..models import CodeReservation, Item, ItemType, LabelTemplate, Location, LocationType, Printer, User
from ..services.codes import generate_code, valid_prefix
from ..services.events import record
from ..services.refs import Refs
from ..services.sysconfig import SystemConfig

log = logging.getLogger("quickims.labels")
router = APIRouter(prefix="/api")
MAX_LABELS = 500


# ---- templates -------------------------------------------------------------------------

class TemplateIn(BaseModel):
    name: str = Field(min_length=1, max_length=150)
    target: str = Field(default="item", pattern="^(item|location|blank|any)$")
    width_mm: float = 50
    height_mm: float = 25
    elements: list[dict[str, Any]] = []
    is_default: bool = False


def template_dict(t: LabelTemplate) -> dict:
    return {
        "id": t.id, "name": t.name, "target": t.target, "width_mm": t.width_mm, "height_mm": t.height_mm,
        "elements": t.elements or [], "is_default": t.is_default,
    }


@router.get("/label-templates")
def list_templates(db: Session = Depends(get_db), _u: User = Depends(require_viewer)):
    return [template_dict(t) for t in db.scalars(select(LabelTemplate).order_by(LabelTemplate.name))]


@router.get("/label-templates/placeholders")
def placeholders(_u: User = Depends(require_viewer)):
    return PLACEHOLDERS


def _save_template(db: Session, t: LabelTemplate, body: TemplateIn) -> None:
    try:
        elements = validate_template(body.width_mm, body.height_mm, body.elements)
    except LabelError as exc:
        raise HTTPException(400, str(exc))
    t.name, t.target, t.width_mm, t.height_mm, t.elements, t.is_default = (
        body.name, body.target, body.width_mm, body.height_mm, elements, body.is_default,
    )
    if body.is_default:
        db.flush()
        db.execute(
            update(LabelTemplate).where(LabelTemplate.id != t.id, LabelTemplate.target == body.target).values(is_default=False)
        )


@router.post("/label-templates")
def create_template(body: TemplateIn, db: Session = Depends(get_db), _u: User = Depends(require_admin)):
    t = LabelTemplate()
    db.add(t)
    _save_template(db, t, body)
    db.commit()
    return template_dict(t)


@router.put("/label-templates/{template_id}")
def update_template(template_id: int, body: TemplateIn, db: Session = Depends(get_db), _u: User = Depends(require_admin)):
    t = db.get(LabelTemplate, template_id)
    if t is None:
        raise HTTPException(404, "Template not found")
    _save_template(db, t, body)
    db.commit()
    return template_dict(t)


@router.delete("/label-templates/{template_id}")
def delete_template(template_id: int, db: Session = Depends(get_db), _u: User = Depends(require_admin)):
    t = db.get(LabelTemplate, template_id)
    if t is None:
        raise HTTPException(404, "Template not found")
    db.execute(update(ItemType).where(ItemType.label_template_id == t.id).values(label_template_id=None))
    db.execute(update(LocationType).where(LocationType.label_template_id == t.id).values(label_template_id=None))
    db.execute(update(Printer).where(Printer.default_template_id == t.id).values(default_template_id=None))
    db.delete(t)
    db.commit()
    return {"ok": True}


# ---- rendering ---------------------------------------------------------------------------

class TargetIn(BaseModel):
    type: str = Field(pattern="^(item|location|blank)$")
    id: int | None = None
    code: str | None = None


class PreviewIn(BaseModel):
    template_id: int | None = None
    template: TemplateIn | None = None
    target: TargetIn | None = None
    dpi: int = Field(default=203, ge=100, le=600)


@router.post("/labels/preview")
def preview(body: PreviewIn, db: Session = Depends(get_db), cfg: SystemConfig = Depends(get_cfg), _u: User = Depends(require_viewer)):
    refs = Refs(db)
    if body.template is not None:
        tpl = body.template
        width, height, elements, target = tpl.width_mm, tpl.height_mm, tpl.elements, tpl.target
    else:
        t = db.get(LabelTemplate, body.template_id) if body.template_id else None
        if t is None:
            raise HTTPException(404, "Template not found")
        width, height, elements, target = t.width_mm, t.height_mm, t.elements, t.target
    ctx = None
    if body.target and body.target.id:
        jobs = _jobs(db, refs, cfg, [body.target], None)
        ctx = jobs[0][1] if jobs else None
    if ctx is None:
        ctx = sample_context("item" if target == "any" else target, cfg["org_name"])
    try:
        validate_template(width, height, elements)
        img = render_label(width, height, elements, ctx, body.dpi)
    except LabelError as exc:
        raise HTTPException(400, str(exc))
    return Response(to_png(img), media_type="image/png", headers={"Cache-Control": "no-store"})


def _jobs(db: Session, refs: Refs, cfg: SystemConfig, targets: list[TargetIn], template_id: int | None) -> list[tuple[LabelTemplate, dict, Any]]:
    jobs = []
    for t in targets:
        if t.type == "item":
            obj = db.get(Item, t.id) if t.id else db.scalar(select(Item).where(Item.code == (t.code or "").upper()))
            if obj is None:
                raise HTTPException(404, f"Item {t.id or t.code} not found")
            tpl = pick_template(db, refs, "item", obj, template_id)
            ctx = item_context(db, refs, obj, cfg["org_name"])
        elif t.type == "location":
            obj = db.get(Location, t.id) if t.id else db.scalar(select(Location).where(Location.code == (t.code or "").upper()))
            if obj is None:
                raise HTTPException(404, f"Location {t.id or t.code} not found")
            tpl = pick_template(db, refs, "location", obj, template_id)
            ctx = location_context(refs, obj, cfg["org_name"])
        else:
            obj = None
            tpl = pick_template(db, refs, "blank", None, template_id)
            ctx = blank_context((t.code or "").upper(), cfg["org_name"])
        if tpl is None:
            raise HTTPException(400, "No label template - create one in Settings -> Labels")
        jobs.append((tpl, ctx, obj))
    return jobs


def _render(jobs, dpi: int, degrees: int = 0):
    try:
        return [rotate(render_label(t.width_mm, t.height_mm, t.elements or [], ctx, dpi), degrees) for t, ctx, _ in jobs]
    except LabelError as exc:
        raise HTTPException(400, str(exc))


class RenderIn(BaseModel):
    targets: list[TargetIn] = Field(min_length=1, max_length=MAX_LABELS)
    template_id: int | None = None
    format: str = Field(default="pdf", pattern="^(pdf|png|zpl)$")
    dpi: int = Field(default=203, ge=100, le=600)
    copies: int = Field(default=1, ge=1, le=100)


@router.post("/labels/render")
def render_file(body: RenderIn, db: Session = Depends(get_db), cfg: SystemConfig = Depends(get_cfg), _u: User = Depends(require_viewer)):
    refs = Refs(db)
    jobs = _jobs(db, refs, cfg, body.targets, body.template_id)
    images = _render(jobs, body.dpi)
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    if body.format == "png":
        return Response(to_png(images[0]), media_type="image/png")
    if body.format == "zpl":
        return Response(to_zpl(images, copies=body.copies), media_type="text/plain",
                        headers={"Content-Disposition": f'attachment; filename="labels-{stamp}.zpl"'})
    pages = [img for img in images for _ in range(body.copies)]
    return Response(to_pdf(pages, body.dpi), media_type="application/pdf",
                    headers={"Content-Disposition": f'inline; filename="labels-{stamp}.pdf"'})


class PrintIn(BaseModel):
    printer_id: int
    targets: list[TargetIn] = Field(min_length=1, max_length=MAX_LABELS)
    template_id: int | None = None
    copies: int = Field(default=1, ge=1, le=100)


def _send_to_printer(printer: Printer, images, copies: int) -> None:
    if printer.kind != "zpl_tcp":
        raise HTTPException(400, "This printer prints through the browser - download the PDF instead")
    if not printer.host:
        raise HTTPException(400, f"Printer '{printer.name}' has no address")
    payload = to_zpl(images, copies=copies, options=printer.options or {})
    try:
        send_raw(printer.host, printer.port or 9100, payload, timeout=float((printer.options or {}).get("timeout", 8)))
    except OSError as exc:
        log.warning("Printing to %s:%s failed: %s", printer.host, printer.port, exc)
        raise HTTPException(502, f"Could not reach printer {printer.name} at {printer.host}:{printer.port} ({exc})")


@router.post("/labels/print")
def print_labels(body: PrintIn, db: Session = Depends(get_db), cfg: SystemConfig = Depends(get_cfg), user: User = Depends(require_editor)):
    refs = Refs(db)
    printer = db.get(Printer, body.printer_id)
    if printer is None or not printer.is_active:
        raise HTTPException(404, "Printer not found")
    jobs = _jobs(db, refs, cfg, body.targets, body.template_id or printer.default_template_id)
    images = _render(jobs, printer.dpi or 203, int((printer.options or {}).get("rotate", 0)))
    _send_to_printer(printer, images, body.copies)
    for tpl, _, obj in jobs:
        if obj is not None:
            kind = "item" if isinstance(obj, Item) else "location"
            record(db, kind, obj.id, "printed", user=user, summary=f"Label '{tpl.name}' on {printer.name}",
                   data={"template_id": tpl.id, "printer_id": printer.id, "copies": body.copies})
    db.commit()
    return {"ok": True, "labels": len(images) * body.copies}


class BlankIn(BaseModel):
    count: int = Field(ge=1, le=MAX_LABELS)
    prefix: str | None = None
    item_type_id: int | None = None
    location_type_id: int | None = None
    template_id: int | None = None
    printer_id: int | None = None
    format: str = Field(default="pdf", pattern="^(pdf|zpl)$")
    dpi: int = Field(default=203, ge=100, le=600)


@router.post("/labels/blank")
def blank_labels(body: BlankIn, db: Session = Depends(get_db), cfg: SystemConfig = Depends(get_cfg), user: User = Depends(require_editor)):
    """Reserve new codes and print them on labels to stick on things later."""
    refs = Refs(db)
    prefix, mode, length = "", "random", 7
    if body.item_type_id and body.item_type_id in refs.types:
        t = refs.types[body.item_type_id]
        prefix, mode, length = t.code_prefix, t.code_mode, t.code_length
    elif body.location_type_id and body.location_type_id in refs.location_types:
        lt = refs.location_types[body.location_type_id]
        prefix, mode, length = lt.code_prefix, lt.code_mode, lt.code_length
    if body.prefix is not None:
        prefix = body.prefix.strip().upper()
        if not valid_prefix(prefix):
            raise HTTPException(400, "Prefix may use A-Z, 0-9 and . _ - (max 16)")
    batch = datetime.now().strftime("%Y%m%d-%H%M%S-") + secrets.token_hex(2)
    codes = []
    for _ in range(body.count):
        code = generate_code(db, prefix, mode, length)
        db.add(CodeReservation(code=code, batch=batch))
        db.flush()
        codes.append(code)
    jobs = _jobs(db, refs, cfg, [TargetIn(type="blank", code=c) for c in codes], body.template_id)
    if body.printer_id:
        printer = db.get(Printer, body.printer_id)
        if printer is None:
            raise HTTPException(404, "Printer not found")
        images = _render(jobs, printer.dpi or 203, int((printer.options or {}).get("rotate", 0)))
        _send_to_printer(printer, images, 1)
        db.commit()
        return {"ok": True, "batch": batch, "codes": codes}
    images = _render(jobs, body.dpi)
    db.commit()
    if body.format == "zpl":
        return Response(to_zpl(images), media_type="text/plain", headers={"X-Batch": batch})
    return Response(to_pdf(images, body.dpi), media_type="application/pdf",
                    headers={"Content-Disposition": f'inline; filename="blank-labels-{batch}.pdf"', "X-Batch": batch})


# ---- printers ----------------------------------------------------------------------------

class PrinterIn(BaseModel):
    name: str = Field(min_length=1, max_length=150)
    kind: str = Field(default="zpl_tcp", pattern="^(zpl_tcp|browser)$")
    host: str = Field(default="", max_length=255)
    port: int = Field(default=9100, ge=1, le=65535)
    dpi: int = Field(default=203, ge=100, le=600)
    options: dict[str, Any] = {}
    default_template_id: int | None = None
    is_default: bool = False
    is_active: bool = True


def printer_dict(p: Printer) -> dict:
    return {
        "id": p.id, "name": p.name, "kind": p.kind, "host": p.host, "port": p.port, "dpi": p.dpi,
        "options": p.options or {}, "default_template_id": p.default_template_id, "is_default": p.is_default,
        "is_active": p.is_active,
    }


@router.get("/printers")
def list_printers(db: Session = Depends(get_db), _u: User = Depends(require_viewer)):
    return [printer_dict(p) for p in db.scalars(select(Printer).order_by(Printer.name))]


def _save_printer(db: Session, p: Printer, body: PrinterIn) -> None:
    host = body.host.strip()
    if body.kind == "zpl_tcp" and not host:
        raise HTTPException(400, "Enter the printer's IP address or host name")
    if any(ch in host for ch in "/ \\@?#"):
        raise HTTPException(400, "Enter only the host name or IP (no http://, no port)")
    for k, v in body.model_dump().items():
        setattr(p, k, v)
    p.host = host
    if body.is_default:
        db.flush()
        db.execute(update(Printer).where(Printer.id != p.id).values(is_default=False))


@router.post("/printers")
def create_printer(body: PrinterIn, db: Session = Depends(get_db), _u: User = Depends(require_admin)):
    p = Printer()
    db.add(p)
    _save_printer(db, p, body)
    db.commit()
    return printer_dict(p)


@router.put("/printers/{printer_id}")
def update_printer(printer_id: int, body: PrinterIn, db: Session = Depends(get_db), _u: User = Depends(require_admin)):
    p = db.get(Printer, printer_id)
    if p is None:
        raise HTTPException(404, "Printer not found")
    _save_printer(db, p, body)
    db.commit()
    return printer_dict(p)


@router.delete("/printers/{printer_id}")
def delete_printer(printer_id: int, db: Session = Depends(get_db), _u: User = Depends(require_admin)):
    p = db.get(Printer, printer_id)
    if p is None:
        raise HTTPException(404, "Printer not found")
    db.delete(p)
    db.commit()
    return {"ok": True}


@router.post("/printers/{printer_id}/check")
def check_printer(printer_id: int, db: Session = Depends(get_db), _u: User = Depends(require_editor)):
    p = db.get(Printer, printer_id)
    if p is None:
        raise HTTPException(404, "Printer not found")
    if p.kind != "zpl_tcp":
        return {"ok": True, "message": "Browser printing - nothing to check on the server"}
    ok = check_port(p.host, p.port)
    return {"ok": ok, "message": f"{p.host}:{p.port} is reachable" if ok else f"Cannot connect to {p.host}:{p.port}"}


@router.post("/printers/{printer_id}/test")
def test_printer(printer_id: int, db: Session = Depends(get_db), cfg: SystemConfig = Depends(get_cfg), _u: User = Depends(require_editor)):
    refs = Refs(db)
    p = db.get(Printer, printer_id)
    if p is None:
        raise HTTPException(404, "Printer not found")
    tpl = db.get(LabelTemplate, p.default_template_id) if p.default_template_id else pick_template(db, refs, "item", None, None)
    if tpl is None:
        raise HTTPException(400, "Create a label template first")
    ctx = sample_context("item" if tpl.target in ("item", "any") else tpl.target, cfg["org_name"])
    images = [rotate(render_label(tpl.width_mm, tpl.height_mm, tpl.elements or [], ctx, p.dpi or 203), int((p.options or {}).get("rotate", 0)))]
    _send_to_printer(p, images, 1)
    return {"ok": True}
