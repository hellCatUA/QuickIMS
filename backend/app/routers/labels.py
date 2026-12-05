from __future__ import annotations

import base64
import copy
import json
import logging
import secrets
from dataclasses import dataclass
from datetime import datetime
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import Response
from pydantic import BaseModel, Field
from sqlalchemy import select, update
from sqlalchemy.orm import Session

from ..db import get_db
from ..deps import get_cfg, require_admin, require_editor, require_viewer
from ..labels import escpos, escpos_transport
from ..labels.context import (
    PLACEHOLDERS,
    blank_context,
    choose_template,
    item_context,
    location_context,
    merge_sample,
    pick_template,
    sample_context,
)
from ..labels.output import check_port, send_raw, to_pdf, to_png, to_zpl
from ..labels.presets import PRESETS
from ..labels.render import LabelError, render_label, rotate, validate_template
from ..models import (
    Category,
    CodeReservation,
    Item,
    ItemType,
    LabelTemplate,
    Location,
    LocationType,
    Printer,
    Status,
    User,
)
from ..services.codes import generate_code, valid_prefix
from ..services.events import record
from ..services.refs import Refs
from ..services.sysconfig import SystemConfig
from ..services.templating import check as check_template

log = logging.getLogger("quickims.labels")
router = APIRouter(prefix="/api")
MAX_LABELS = 500
MAX_ESCPOS_LABELS = 1000  # ESC/POS copies are sent as separate images (no printer-side ^PQ)
SDK_MESSAGE = "This printer prints from the browser (BIXOLON Web Print SDK)"
# skip_errors: the X-Skipped header lists at most this many labels (proxies such as Nginx Proxy Manager
# allow 4-8 KB of headers); X-Skipped-Count has them all
MAX_SKIPPED_HEADER = 20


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


@router.get("/label-templates/presets")
def list_presets(db: Session = Depends(get_db), _u: User = Depends(require_viewer)):
    """Ready-made template sets, e.g. "roll40" for a 40 mm roll (32 mm printable)."""
    by_name = {t.name: t for t in db.scalars(select(LabelTemplate).order_by(LabelTemplate.id))}
    out = []
    for key, preset in PRESETS.items():
        templates = []
        for spec in preset["templates"]:
            t = by_name.get(spec["name"])
            templates.append({
                "name": spec["name"], "target": spec["target"], "width_mm": spec["width_mm"],
                "height_mm": spec["height_mm"], "default_for": spec["default_for"],
                "exists": t is not None, "id": t.id if t else None, "is_default": bool(t and t.is_default),
            })
        out.append({"key": key, "name": preset["name"], "description": preset["description"], "templates": templates})
    return out


class PresetIn(BaseModel):
    preset: str = Field(min_length=1, max_length=32)
    make_default: bool = False


@router.post("/label-templates/presets")
def add_presets(body: PresetIn, db: Session = Depends(get_db), _u: User = Depends(require_admin)):
    """Create the preset's templates that do not exist yet (matched by name), optionally make them
    the defaults for item / location / blank labels. Safe to call again."""
    preset = PRESETS.get(body.preset)
    if preset is None:
        raise HTTPException(404, f"Unknown template preset '{body.preset}'")
    by_name = {t.name: t for t in db.scalars(select(LabelTemplate).order_by(LabelTemplate.id))}
    created, existing, defaults, touched = [], [], [], []
    for spec in preset["templates"]:
        t = by_name.get(spec["name"])
        if t is None:
            t = LabelTemplate(name=spec["name"], target=spec["target"], width_mm=spec["width_mm"],
                              height_mm=spec["height_mm"], elements=copy.deepcopy(spec["elements"]), is_default=False)
            db.add(t)
            db.flush()
            created.append(spec["name"])
        else:
            existing.append(spec["name"])
        touched.append(t)
        target = spec["default_for"]
        if body.make_default and target and t.target == target:
            db.execute(update(LabelTemplate).where(LabelTemplate.id != t.id, LabelTemplate.target == target).values(is_default=False))
            t.is_default = True
            defaults.append(spec["name"])
    db.commit()
    return {"ok": True, "created": created, "existing": existing, "defaults": defaults,
            "templates": [template_dict(t) for t in touched]}


def _check_contents(elements: list[dict], stored: list | None) -> None:
    """The text of text elements and the content of codes must be valid templates (400 "Element 3 (text):
    unknown filter “upr”"). Content that is already stored is not checked again: before v2 a "|" that
    is not a filter printed as typed, and such a template must still save."""
    known = {el.get(k) for el in stored or [] if isinstance(el, dict) for k in ("text", "data")
             if isinstance(el.get(k), str)}
    for n, el in enumerate(elements, start=1):
        key = {"text": "text", "qr": "data", "code128": "data"}.get(el.get("type"))
        value = el.get(key) if key else None
        if not isinstance(value, str) or value in known:
            continue
        problems = check_template(value)
        if problems:
            message = problems[0]
            cut = message.rfind(" in {{")
            message = message[:cut] if cut > 0 else message
            raise HTTPException(400, f"Element {n} ({el['type']}): {message[:1].lower()}{message[1:]}")


def _save_template(db: Session, t: LabelTemplate, body: TemplateIn) -> None:
    try:
        elements = validate_template(body.width_mm, body.height_mm, body.elements)
    except LabelError as exc:
        raise HTTPException(400, str(exc))
    _check_contents(elements, t.elements if t.id is not None else None)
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
    # the status and category links have no database foreign key (migration 0002): cleared here
    db.execute(update(Status).where(Status.label_template_id == t.id).values(label_template_id=None))
    db.execute(update(Category).where(Category.label_template_id == t.id).values(label_template_id=None))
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
    # values over the sample context (the editor's "Sample data"; ignored with a target): top-level keys
    # replace, f, ident, ident_new, category, type, status, location and item merge one level; at most 100
    # keys, values cut to 200 characters
    sample: dict[str, Any] | None = None


class _TargetError(Exception):
    """A label that cannot be made: its target is not found or no template prints it."""

    def __init__(self, status: int, message: str, obj: Any = None):
        super().__init__(message)
        self.status, self.message, self.obj = status, message, obj


def _target(db: Session, refs: Refs, cfg: SystemConfig, t: TargetIn) -> tuple[Any, dict]:
    """(the item or location, or None for a blank label; its context)."""
    if t.type == "item":
        obj = db.get(Item, t.id) if t.id else db.scalar(select(Item).where(Item.code == (t.code or "").upper()))
        if obj is None:
            raise _TargetError(404, f"Item {t.id or t.code} not found")
        return obj, item_context(db, refs, obj, cfg["org_name"])
    if t.type == "location":
        obj = db.get(Location, t.id) if t.id else db.scalar(select(Location).where(Location.code == (t.code or "").upper()))
        if obj is None:
            raise _TargetError(404, f"Location {t.id or t.code} not found")
        return obj, location_context(refs, obj, cfg["org_name"])
    return None, blank_context((t.code or "").upper(), cfg["org_name"])


def _preview_parts(db: Session, refs: Refs, cfg: SystemConfig, body: PreviewIn) -> tuple[float, float, Any, dict]:
    """(width_mm, height_mm, elements, context) of a preview: the unsaved template or the saved one, the
    target's context or the sample context with the body's sample values."""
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
        try:
            ctx = _target(db, refs, cfg, body.target)[1]
        except _TargetError as exc:
            raise HTTPException(exc.status, exc.message)
    if ctx is None:
        ctx = merge_sample(sample_context("item" if target == "any" else target, cfg["org_name"]), body.sample)
    return width, height, elements, ctx


@router.post("/labels/preview")
def preview(body: PreviewIn, db: Session = Depends(get_db), cfg: SystemConfig = Depends(get_cfg), _u: User = Depends(require_viewer)):
    width, height, elements, ctx = _preview_parts(db, Refs(db), cfg, body)
    try:
        validate_template(width, height, elements)
        img = render_label(width, height, elements, ctx, body.dpi)
    except LabelError as exc:
        raise HTTPException(400, str(exc))
    return Response(to_png(img), media_type="image/png", headers={"Cache-Control": "no-store"})


@router.post("/labels/layout")
def layout(body: PreviewIn, db: Session = Depends(get_db), cfg: SystemConfig = Depends(get_cfg),
           _u: User = Depends(require_viewer)):
    """The preview image and, per element, where it is and how it came out (the label editor's checks):
    {"png": data URL, "dpi", "width_mm", "height_mm", "template_id", "elements": [{"index", "type",
    "box": [x, y, w, h] in mm, ..., "warnings": [...], "error": null}]}. An element that cannot be drawn
    reports its error; the check never fails because of one."""
    width, height, elements, ctx = _preview_parts(db, Refs(db), cfg, body)
    boxes: list[dict] = []
    try:
        clean = validate_template(width, height, elements)
        img = render_label(width, height, clean, ctx, body.dpi, layout=boxes)
    except LabelError as exc:
        raise HTTPException(400, str(exc))
    return {"png": "data:image/png;base64," + base64.b64encode(to_png(img)).decode("ascii"), "dpi": body.dpi,
            "width_mm": width, "height_mm": height, "template_id": body.template_id, "elements": boxes}


@dataclass
class Job:
    """One label to print: its template, context and item or location (None for blank labels), the
    target as asked and why the template was chosen (labels/context.py REASONS)."""

    template: LabelTemplate
    ctx: dict
    obj: Any
    target: TargetIn | None = None
    reason: str | None = None
    index: int = 0  # of its target in the request

    def __iter__(self):  # unpacks as (template, ctx, obj)
        return iter((self.template, self.ctx, self.obj))


def _skip_entry(target: TargetIn | None, obj: Any, error: str, index: int) -> dict:
    """{"type", "id", "code", "error"} of a label left out (with "_i", its place in the request, until
    _settled() sorts the list)."""
    if obj is not None:
        out = {"type": "item" if isinstance(obj, Item) else "location", "id": obj.id, "code": obj.code}
    elif target is None:
        out = {"type": "blank", "id": None, "code": None}
    else:
        out = {"type": target.type, "id": target.id, "code": (target.code or "").upper() or None}
    return {**out, "error": error, "_i": index}


def _settled(skipped: list | None) -> list | None:
    """The labels left out, in the order of the request's targets."""
    if skipped:
        skipped.sort(key=lambda s: s.get("_i", 0))
        for entry in skipped:
            entry.pop("_i", None)
    return skipped


def _jobs(db: Session, refs: Refs, cfg: SystemConfig, targets: list[TargetIn], template_id: int | None, *,
          fallback_id: int | None = None, printer_default_id: int | None = None,
          skipped: list | None = None) -> list[Job]:
    """The labels for these targets, each with its template (choose_template: the explicit template, the
    item's status and category templates, ``fallback_id`` = this device's default, ``printer_default_id``
    = the printer's default on direct prints, the type's, the default, the first).

    skipped: a list -> a target that is not found or has no template is reported there and left out,
    instead of failing the request."""
    jobs = []
    for index, t in enumerate(targets):
        try:
            obj, ctx = _target(db, refs, cfg, t)
            tpl, reason = choose_template(db, refs, t.type, obj, template_id, fallback_id=fallback_id,
                                          printer_default_id=printer_default_id)
            if tpl is None:
                raise _TargetError(400, "No label template - create one in Settings -> Labels", obj)
        except _TargetError as exc:
            if skipped is None:
                raise HTTPException(exc.status, exc.message)
            skipped.append(_skip_entry(t, exc.obj, exc.message, index))
            continue
        jobs.append(Job(tpl, ctx, obj, t, reason, index))
    return jobs


def _render_some(jobs, dpi: int, degrees: int = 0, *, gray: bool = False, skipped: list | None = None,
                 fit: dict | None = None) -> tuple[list, list]:
    """(images, the jobs they belong to). gray=True: anti-aliased, unrotated images for ESC/POS
    (escpos.build_job rotates and applies the printer's own black threshold without dithering).

    skipped: a list -> a label that fails to render, or (with ``fit``, the printer's ESC/POS options) does
    not fit the print width, is reported there and left out; without it the first failure is a 400."""
    images, kept = [], []
    for job in jobs:
        tpl, ctx, obj = job
        try:
            if gray:
                img = render_label(tpl.width_mm, tpl.height_mm, tpl.elements or [], ctx, dpi, threshold=None)
                if fit is not None and skipped is not None and escpos.orientation(img.width, img.height, fit) is None:
                    raise LabelError(escpos.too_wide_advice(img.width, img.height, fit, dpi))
            else:
                img = rotate(render_label(tpl.width_mm, tpl.height_mm, tpl.elements or [], ctx, dpi), degrees)
        except LabelError as exc:
            if skipped is None:
                raise HTTPException(400, str(exc))
            skipped.append(_skip_entry(getattr(job, "target", None), obj, str(exc), getattr(job, "index", 0)))
            continue
        images.append(img)
        kept.append(job)
    _settled(skipped)
    return images, kept


def _render(jobs, dpi: int, degrees: int = 0, *, gray: bool = False):
    return _render_some(jobs, dpi, degrees, gray=gray)[0]


def _printer_images(printer: Printer, jobs, skipped: list | None = None) -> tuple[list, list]:
    if escpos.is_escpos(printer.kind):
        fit = _escpos_opts(printer) if skipped is not None else None
        return _render_some(jobs, printer.dpi or 203, gray=True, skipped=skipped, fit=fit)
    return _render_some(jobs, printer.dpi or 203, int((printer.options or {}).get("rotate", 0)), skipped=skipped)


def _nothing_printed(skipped: list | None) -> HTTPException:
    """Every label failed (skip_errors): 400 with the first error."""
    return HTTPException(400, skipped[0]["error"] if skipped else "Nothing to print")


def _skipped_headers(skipped: list) -> dict:
    entries = [{"id": s["id"], "code": (s["code"] or "")[:64] or None} for s in skipped[:MAX_SKIPPED_HEADER]]
    return {"X-Skipped-Count": str(len(skipped)),
            "X-Skipped": json.dumps(entries, ensure_ascii=True, separators=(",", ":"))}


def _prints_directly(p: Printer | None) -> bool:
    """A printer that QuickIMS sends labels to (its default template counts), not a PDF in the browser."""
    return p is not None and p.is_active and (p.kind == "zpl_tcp" or escpos.is_escpos(p.kind))


class RenderIn(BaseModel):
    targets: list[TargetIn] = Field(min_length=1, max_length=MAX_LABELS)
    template_id: int | None = None
    format: str = Field(default="pdf", pattern="^(pdf|png|zpl)$")
    dpi: int = Field(default=203, ge=100, le=600)
    copies: int = Field(default=1, ge=1, le=100)
    # v2: the printer the labels are for (only its default template counts, when it prints directly; the
    # format and dpi stay as asked), this device's default template, and skipping labels that fail
    printer_id: int | None = None
    fallback_template_id: int | None = None
    skip_errors: bool = False


@router.post("/labels/render")
def render_file(body: RenderIn, db: Session = Depends(get_db), cfg: SystemConfig = Depends(get_cfg), _u: User = Depends(require_viewer)):
    """PDF, ZPL or a PNG of the first label. Answers X-Template-Id and X-Template-Reason (chosen, status,
    category, device, printer, type, default or first) for the first label; with skip_errors also
    X-Skipped-Count and X-Skipped ([{"id", "code"}], at most 20)."""
    refs = Refs(db)
    printer = db.get(Printer, body.printer_id) if body.printer_id else None
    skipped = [] if body.skip_errors else None
    jobs = _jobs(db, refs, cfg, body.targets, body.template_id, fallback_id=body.fallback_template_id,
                 printer_default_id=printer.default_template_id if _prints_directly(printer) else None,
                 skipped=skipped)
    images, jobs = _render_some(jobs, body.dpi, skipped=skipped)
    if not images:
        raise _nothing_printed(skipped)
    headers = {"X-Template-Id": str(jobs[0].template.id), "X-Template-Reason": jobs[0].reason or ""}
    if skipped is not None:
        headers.update(_skipped_headers(skipped))
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    if body.format == "png":
        return Response(to_png(images[0]), media_type="image/png", headers=headers)
    if body.format == "zpl":
        return Response(to_zpl(images, copies=body.copies), media_type="text/plain",
                        headers={"Content-Disposition": f'attachment; filename="labels-{stamp}.zpl"', **headers})
    pages = [img for img in images for _ in range(body.copies)]
    return Response(to_pdf(pages, body.dpi), media_type="application/pdf",
                    headers={"Content-Disposition": f'inline; filename="labels-{stamp}.pdf"', **headers})


class PrintIn(BaseModel):
    printer_id: int
    targets: list[TargetIn] = Field(min_length=1, max_length=MAX_LABELS)
    template_id: int | None = None
    copies: int = Field(default=1, ge=1, le=100)
    # v2: this device's default template (it ranks below status and category templates) and batch prints
    # that leave out the labels they cannot print ("skipped") instead of failing
    fallback_template_id: int | None = None
    skip_errors: bool = False


def _print_jobs(db: Session, refs: Refs, cfg: SystemConfig, body: PrintIn, printer: Printer,
                skipped: list | None) -> list[Job]:
    return _jobs(db, refs, cfg, body.targets, body.template_id, fallback_id=body.fallback_template_id,
                 printer_default_id=printer.default_template_id, skipped=skipped)


def _escpos_opts(printer: Printer) -> dict:
    try:
        return escpos.normalize_options(printer.options, kind=printer.kind, dpi=printer.dpi or 203)
    except escpos.OptionError as exc:
        raise HTTPException(400, f"Printer settings: {exc}")


def _escpos_bytes(printer: Printer, images, copies: int, opts: dict) -> bytes:
    if len(images) * copies > MAX_ESCPOS_LABELS:
        raise HTTPException(400, f"Too many labels in one job (at most {MAX_ESCPOS_LABELS}) - print fewer at a time")
    try:
        return escpos.build_job(images, opts, copies=copies, dpi=printer.dpi or 203)
    except LabelError as exc:  # LabelTooWide explains how to make the label fit
        raise HTTPException(400, str(exc))


def _deliver(printer: Printer, payload: bytes, opts: dict) -> dict:
    """Send ESC/POS bytes from the server (escpos_tcp / escpos_usb). Returns {"status": ...}."""
    if printer.kind == "escpos_sdk":
        raise HTTPException(400, SDK_MESSAGE)
    try:
        if printer.kind == "escpos_tcp":
            if not printer.host:
                raise HTTPException(400, f"Printer '{printer.name}' has no address")
            return escpos_transport.send_tcp(printer.host, printer.port or 9100, payload, timeout=opts["timeout"],
                                             status_check=opts["status_check"])
        escpos_transport.send_usb(opts["device"], payload, timeout=opts["timeout"])
        return {"status": None}
    except escpos_transport.PrinterStatusError as exc:
        raise HTTPException(409, {"message": exc.message, "status": exc.status})
    except escpos_transport.PrinterTransportError as exc:
        log.warning("Printing to %s failed: %s", printer.name, exc.message)
        raise HTTPException(502, exc.message)


def _bytes_response(payload: bytes, name: str, headers: dict | None = None) -> Response:
    return Response(payload, media_type="application/octet-stream",
                    headers={"Content-Disposition": f'attachment; filename="{name}.bin"', **(headers or {})})


def _send_to_printer(printer: Printer, images, copies: int) -> None:
    """Print from the server. ESC/POS printers get images from _printer_images (gray, unrotated)."""
    if escpos.is_escpos(printer.kind):
        if printer.kind == "escpos_sdk":
            raise HTTPException(400, SDK_MESSAGE)
        opts = _escpos_opts(printer)
        _deliver(printer, _escpos_bytes(printer, images, copies, opts), opts)
        return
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


def _record_printed(db: Session, jobs, printer: Printer, user: User, copies: int, suffix: str = "") -> None:
    for tpl, _, obj in jobs:
        if obj is not None:
            kind = "item" if isinstance(obj, Item) else "location"
            record(db, kind, obj.id, "printed", user=user, summary=f"Label '{tpl.name}' on {printer.name}{suffix}",
                   data={"template_id": tpl.id, "printer_id": printer.id, "copies": copies})


@router.post("/labels/print")
def print_labels(body: PrintIn, db: Session = Depends(get_db), cfg: SystemConfig = Depends(get_cfg), user: User = Depends(require_editor)):
    refs = Refs(db)
    printer = db.get(Printer, body.printer_id)
    if printer is None or not printer.is_active:
        raise HTTPException(404, "Printer not found")
    skipped = [] if body.skip_errors else None
    jobs = _print_jobs(db, refs, cfg, body, printer, skipped)
    images, jobs = _printer_images(printer, jobs, skipped)
    if not images:
        raise _nothing_printed(skipped)
    _send_to_printer(printer, images, body.copies)
    _record_printed(db, jobs, printer, user, body.copies)
    db.commit()
    out = {"ok": True, "labels": len(images) * body.copies}
    if skipped is not None:
        out["skipped"] = skipped
    return out


@router.post("/labels/escpos")
def escpos_job(body: PrintIn, db: Session = Depends(get_db), cfg: SystemConfig = Depends(get_cfg), _u: User = Depends(require_editor)):
    """The ESC/POS bytes for these labels; the browser sends them (BIXOLON Web Print SDK) and then
    reports the finished print with POST /api/labels/printed (nothing is recorded here)."""
    refs = Refs(db)
    printer = db.get(Printer, body.printer_id)
    if printer is None or not printer.is_active:
        raise HTTPException(404, "Printer not found")
    if not escpos.is_escpos(printer.kind):
        raise HTTPException(400, "This printer does not use ESC/POS")
    skipped = [] if body.skip_errors else None
    jobs = _print_jobs(db, refs, cfg, body, printer, skipped)
    images, jobs = _printer_images(printer, jobs, skipped)
    if not images:
        raise _nothing_printed(skipped)
    payload = _escpos_bytes(printer, images, body.copies, _escpos_opts(printer))
    headers = {"X-Labels": str(len(images) * body.copies)}
    if skipped is not None:  # the browser then reports /labels/printed with the printed labels only
        headers.update(_skipped_headers(skipped))
    return _bytes_response(payload, f"labels-{datetime.now().strftime('%Y%m%d-%H%M%S')}", headers)


@router.post("/labels/printed")
def labels_printed(body: PrintIn, db: Session = Depends(get_db), cfg: SystemConfig = Depends(get_cfg), user: User = Depends(require_editor)):
    """The browser printed these labels through BIXOLON Web Print SDK (the SDK answered "success"):
    record them in the item / location history, as /labels/print does for server printers."""
    printer = db.get(Printer, body.printer_id)
    if printer is None or not printer.is_active:
        raise HTTPException(404, "Printer not found")
    if printer.kind != "escpos_sdk":
        raise HTTPException(400, "Only printers that print from the browser (BIXOLON Web Print SDK) report prints here")
    skipped = [] if body.skip_errors else None
    jobs = _print_jobs(db, Refs(db), cfg, body, printer, skipped)
    _settled(skipped)
    if not jobs:
        raise _nothing_printed(skipped)
    _record_printed(db, jobs, printer, user, body.copies, " via this computer")
    db.commit()
    out = {"ok": True, "labels": len(jobs) * body.copies}
    if skipped is not None:
        out["skipped"] = skipped
    return out


class BlankIn(BaseModel):
    count: int = Field(ge=1, le=MAX_LABELS)
    prefix: str | None = None
    item_type_id: int | None = None
    location_type_id: int | None = None
    template_id: int | None = None
    printer_id: int | None = None
    format: str = Field(default="pdf", pattern="^(pdf|zpl|escpos)$")
    dpi: int = Field(default=203, ge=100, le=600)


@router.post("/labels/blank")
def blank_labels(body: BlankIn, db: Session = Depends(get_db), cfg: SystemConfig = Depends(get_cfg), user: User = Depends(require_editor)):
    """Reserve new codes and print them on labels to stick on things later.

    With an ESC/POS printer and format "escpos" the job's bytes are returned (with X-Batch) for the
    browser to send; with a server-side printer (zpl_tcp, escpos_tcp, escpos_usb) the server prints."""
    if body.format == "escpos" and not body.printer_id:
        raise HTTPException(400, "Choose an ESC/POS printer for format 'escpos'")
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
        if body.format == "escpos":  # bytes for the browser to send (BIXOLON Web Print SDK)
            if not escpos.is_escpos(printer.kind):
                raise HTTPException(400, "This printer does not use ESC/POS")
            images, _ = _printer_images(printer, jobs)
            payload = _escpos_bytes(printer, images, 1, _escpos_opts(printer))
            db.commit()
            return _bytes_response(payload, f"blank-labels-{batch}", {"X-Batch": batch, "X-Labels": str(len(images))})
        images, _ = _printer_images(printer, jobs)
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
    kind: str = Field(default="zpl_tcp", pattern="^(zpl_tcp|browser|escpos_tcp|escpos_usb|escpos_sdk)$")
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


@router.get("/printers/escpos-defaults")
def escpos_defaults(paper_mm: int = 40, dpi: int = 203, kind: str | None = None, _u: User = Depends(require_viewer)):
    """Default ESC/POS options for a roll width (the settings form uses these), plus the
    paper width table [SRP-S300 User's Manual V2.01 p.41]."""
    try:
        opts = escpos.defaults(paper_mm, dpi, kind or None)
    except escpos.OptionError as exc:
        raise HTTPException(400, str(exc))
    return {"options": opts, "papers": escpos.paper_table(dpi), "dots_per_mm": escpos.dots_per_mm(dpi),
            "dpi": dpi, "kinds": list(escpos.KINDS)}


def _save_printer(db: Session, p: Printer, body: PrinterIn) -> None:
    host = body.host.strip()
    if body.kind in ("zpl_tcp", "escpos_tcp") and not host:
        raise HTTPException(400, "Enter the printer's IP address or host name")
    if any(ch in host for ch in "/ \\@?#"):
        raise HTTPException(400, "Enter only the host name or IP (no http://, no port)")
    data = body.model_dump()
    if escpos.is_escpos(body.kind):
        # one place validates ESC/POS settings: escpos.normalize_options (also used for printing)
        try:
            data["dpi"] = escpos.check_dpi(body.dpi)
            data["options"] = escpos.normalize_options(body.options, kind=body.kind, dpi=data["dpi"])
        except escpos.OptionError as exc:
            raise HTTPException(400, str(exc))
        if body.kind == "escpos_sdk" and not data["options"]["sdk_printer"]:
            raise HTTPException(400, "Enter the printer's name as it is set up in the BIXOLON Web Print SDK")
    for k, v in data.items():
        setattr(p, k, v)
    p.host = host
    if body.is_default:
        db.flush()
        db.execute(update(Printer).where(Printer.id != p.id).values(is_default=False))


def sdk_origins(db: Session) -> tuple[str, ...]:
    """Origins of the BIXOLON Web Print SDK services that pages must reach (CSP connect-src):
    only those of active escpos_sdk printers, e.g. http://127.0.0.1:18080."""
    found = set()
    for p in db.scalars(select(Printer).where(Printer.kind == "escpos_sdk", Printer.is_active.is_(True))):
        origin = escpos.sdk_origin((p.options or {}).get("sdk_url"))
        if origin:
            found.add(origin)
    return tuple(sorted(found))


def _refresh_sdk_origins(request: Request, db: Session) -> None:
    request.app.state.connect_origins = sdk_origins(db)


@router.post("/printers")
def create_printer(body: PrinterIn, request: Request, db: Session = Depends(get_db), _u: User = Depends(require_admin)):
    p = Printer()
    db.add(p)
    _save_printer(db, p, body)
    db.commit()
    _refresh_sdk_origins(request, db)
    return printer_dict(p)


@router.put("/printers/{printer_id}")
def update_printer(printer_id: int, body: PrinterIn, request: Request, db: Session = Depends(get_db),
                   _u: User = Depends(require_admin)):
    p = db.get(Printer, printer_id)
    if p is None:
        raise HTTPException(404, "Printer not found")
    _save_printer(db, p, body)
    db.commit()
    _refresh_sdk_origins(request, db)
    return printer_dict(p)


@router.delete("/printers/{printer_id}")
def delete_printer(printer_id: int, request: Request, db: Session = Depends(get_db), _u: User = Depends(require_admin)):
    p = db.get(Printer, printer_id)
    if p is None:
        raise HTTPException(404, "Printer not found")
    db.delete(p)
    db.commit()
    _refresh_sdk_origins(request, db)
    return {"ok": True}


def _printer_or_404(db: Session, printer_id: int) -> Printer:
    p = db.get(Printer, printer_id)
    if p is None:
        raise HTTPException(404, "Printer not found")
    return p


@router.post("/printers/{printer_id}/check")
def check_printer(printer_id: int, db: Session = Depends(get_db), _u: User = Depends(require_editor)):
    p = _printer_or_404(db, printer_id)
    if p.kind == "escpos_tcp":
        opts = _escpos_opts(p)
        return escpos_transport.check_tcp(p.host, p.port or 9100, timeout=opts["timeout"])
    if p.kind == "escpos_usb":
        opts = _escpos_opts(p)
        r = escpos_transport.check_usb(opts["device"])
        return {**r, "reachable": r["ok"], "status": None, "model": None, "firmware": None}
    if p.kind == "escpos_sdk":
        return {"ok": True, "message": "Checked on this computer", "browser": True}
    if p.kind != "zpl_tcp":
        return {"ok": True, "message": "Browser printing - nothing to check on the server"}
    ok = check_port(p.host, p.port)
    return {"ok": ok, "message": f"{p.host}:{p.port} is reachable" if ok else f"Cannot connect to {p.host}:{p.port}"}


def _sample(db: Session, cfg: SystemConfig, template_id: int | None) -> tuple[LabelTemplate, dict]:
    tpl = db.get(LabelTemplate, template_id) if template_id else None
    if tpl is None:
        tpl = pick_template(db, Refs(db), "item", None, None)
    if tpl is None:
        raise HTTPException(400, "Create a label template first")
    return tpl, sample_context("item" if tpl.target in ("item", "any") else tpl.target, cfg["org_name"])


def _escpos_result(p: Printer, payload: bytes, opts: dict, as_bytes: bool, name: str):
    """?bytes=1 returns the job for the browser to send; otherwise the server sends it."""
    if as_bytes:
        return _bytes_response(payload, name)
    status = _deliver(p, payload, opts).get("status")
    return {"ok": True, "status": status}


def _require_escpos(p: Printer, what: str) -> None:
    if not escpos.is_escpos(p.kind):
        raise HTTPException(400, f"{what} is only for BIXOLON SRP (ESC/POS) printers")


@router.post("/printers/{printer_id}/test")
def test_printer(printer_id: int, as_bytes: bool = Query(False, alias="bytes"), db: Session = Depends(get_db),
                 cfg: SystemConfig = Depends(get_cfg), _u: User = Depends(require_editor)):
    """Print a sample of the printer's default template (or the default item template)."""
    p = _printer_or_404(db, printer_id)
    tpl, ctx = _sample(db, cfg, p.default_template_id)
    if escpos.is_escpos(p.kind):
        if p.kind == "escpos_sdk" and not as_bytes:
            raise HTTPException(400, SDK_MESSAGE)
        opts = _escpos_opts(p)
        images = _render([Job(tpl, ctx, None)], p.dpi or 203, gray=True)
        return _escpos_result(p, _escpos_bytes(p, images, 1, opts), opts, as_bytes, "test-label")
    if as_bytes:
        raise HTTPException(400, "Only BIXOLON SRP (ESC/POS) printers return the print data")
    images = _render([Job(tpl, ctx, None)], p.dpi or 203, int((p.options or {}).get("rotate", 0)))
    _send_to_printer(p, images, 1)
    return {"ok": True}


@router.post("/printers/{printer_id}/calibrate")
def calibrate_printer(printer_id: int, as_bytes: bool = Query(False, alias="bytes"), db: Session = Depends(get_db),
                      _u: User = Depends(require_editor)):
    """Alignment print: a frame exactly on the printable window, with mm ticks and the settings."""
    p = _printer_or_404(db, printer_id)
    _require_escpos(p, "The alignment print")
    if p.kind == "escpos_sdk" and not as_bytes:
        raise HTTPException(400, SDK_MESSAGE)
    opts = _escpos_opts(p)
    return _escpos_result(p, escpos.calibration_job(opts, dpi=p.dpi or 203), opts, as_bytes, "alignment")


@router.post("/printers/{printer_id}/feed-cut")
def feed_cut_printer(printer_id: int, as_bytes: bool = Query(False, alias="bytes"), db: Session = Depends(get_db),
                     _u: User = Depends(require_editor)):
    """Feed the paper to the cutter and cut; nothing is printed."""
    p = _printer_or_404(db, printer_id)
    _require_escpos(p, "Feed & cut")
    if p.kind == "escpos_sdk" and not as_bytes:
        raise HTTPException(400, SDK_MESSAGE)
    opts = _escpos_opts(p)
    return _escpos_result(p, escpos.feed_cut_job(opts, dpi=p.dpi or 203), opts, as_bytes, "feed-cut")


class RollPreviewIn(BaseModel):
    template_id: int | None = None
    calibrate: bool = False
    options: dict[str, Any] | None = None  # unsaved settings to show instead of the saved ones
    dpi: int | None = None
    kind: str | None = None  # only for /printers/preview (a printer that is not saved yet)
    copies: int = Field(default=1, ge=1, le=10)


def _roll_preview(db: Session, cfg: SystemConfig, options: dict | None, dpi: int, template_id: int | None,
                  calibrate: bool, copies: int) -> Response:
    try:
        dpi = escpos.check_dpi(dpi)
        opts = escpos.normalize_options(options, dpi=dpi)
    except escpos.OptionError as exc:
        raise HTTPException(400, str(exc))
    headers = {"Cache-Control": "no-store", "X-Head-Dots": str(opts["head_dots"]),
               "X-Offset-X-Dots": str(opts["offset_x_dots"]), "X-Print-Width-Dots": str(opts["print_width_dots"])}
    if calibrate:
        return Response(escpos.calibration_preview_png(opts, dpi=dpi), media_type="image/png", headers=headers)
    tpl, ctx = _sample(db, cfg, template_id)
    try:
        img = render_label(tpl.width_mm, tpl.height_mm, tpl.elements or [], ctx, dpi, threshold=None)
        info = escpos.layout_info(img, opts, dpi=dpi)
        png = escpos.preview_png([img], opts, copies=copies, dpi=dpi)
    except LabelError as exc:
        raise HTTPException(400, str(exc))
    headers.update({
        "X-Template-Id": str(tpl.id),
        "X-Label-Width-Mm": f"{info['width_mm']:g}",
        "X-Label-Height-Mm": f"{info['height_mm']:g}",
        "X-Label-Rotation": str(info["rotation"]),
        "X-Piece-Length-Mm": f"{info['piece_mm']:g}",
        "X-Top-Margin-Mm": "" if info["top_margin_mm"] is None else f"{info['top_margin_mm']:g}",
    })
    return Response(png, media_type="image/png", headers=headers)


@router.post("/printers/preview")
def roll_preview_unsaved(body: RollPreviewIn, db: Session = Depends(get_db), cfg: SystemConfig = Depends(get_cfg),
                         _u: User = Depends(require_viewer)):
    """Preview on the roll for settings that are not saved yet (new printer form)."""
    if not escpos.is_escpos(body.kind or "escpos_tcp"):
        raise HTTPException(400, "Preview on the roll is only for BIXOLON SRP (ESC/POS) printers")
    return _roll_preview(db, cfg, body.options or {}, body.dpi or 203, body.template_id, body.calibrate, body.copies)


@router.post("/printers/{printer_id}/preview")
def roll_preview(printer_id: int, body: RollPreviewIn, db: Session = Depends(get_db), cfg: SystemConfig = Depends(get_cfg),
                 _u: User = Depends(require_viewer)):
    """PNG of what the head prints across the whole print line: paper strip shaded, printable
    window outlined, cuts marked. 1 pixel = 1 dot. Options in the body override the saved ones."""
    p = _printer_or_404(db, printer_id)
    _require_escpos(p, "Preview on the roll")
    options = p.options if body.options is None else body.options
    return _roll_preview(db, cfg, options, body.dpi or p.dpi or 203, body.template_id or p.default_template_id,
                         body.calibrate, body.copies)
