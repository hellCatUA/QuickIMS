"""Render label templates to 1-bit images at the printer's resolution.

Template format (all positions/sizes in millimeters, text sizes in points)::

    {"width_mm": 50, "height_mm": 25, "elements": [
      {"type": "qr", "x": 1.5, "y": 1.5, "size": 22, "data": "{{code}}", "ecc": "M", "quiet": 1},
      {"type": "text", "x": 25, "y": 2, "w": 24, "h": 10, "text": "{{name}}", "size": 9,
       "bold": true, "align": "left", "valign": "top", "max_lines": 2, "font": "sans",
       "shrink": true, "min_size": 6},
      {"type": "code128", "x": 25, "y": 18, "w": 24, "h": 5, "data": "{{code}}"},
      {"type": "line", "x": 25, "y": 13, "w": 24, "h": 0, "thickness": 0.3},
      {"type": "rect", "x": 0.5, "y": 0.5, "w": 49, "h": 24, "thickness": 0.3, "fill": false}
    ]}

Everything is drawn by us (text included), so any language/font works on any printer that
accepts a bitmap - no dependency on printer-resident fonts.

``render_label(..., layout=[])`` also reports, per element, where it is and how it came out (the label
editor's layout check, POST /api/labels/layout): its box in mm, the final font size, lines, whether text
shrank or was cut, the module size of codes, warnings and the error that kept it from being drawn. The
drawing is the same with or without it.
"""

from __future__ import annotations

import os
from functools import lru_cache
from pathlib import Path
from typing import Any

import barcode
import segno
from PIL import Image, ImageDraw, ImageFont

from ..services.templating import render

ELEMENT_TYPES = ("qr", "text", "code128", "line", "rect")

_FONT_CANDIDATES = {
    "sans": ["DejaVuSans.ttf", "LiberationSans-Regular.ttf"],
    "sans-bold": ["DejaVuSans-Bold.ttf", "LiberationSans-Bold.ttf"],
    "condensed": ["DejaVuSansCondensed.ttf", "DejaVuSans.ttf", "LiberationSansNarrow-Regular.ttf"],
    "condensed-bold": ["DejaVuSansCondensed-Bold.ttf", "DejaVuSans-Bold.ttf"],
    "mono": ["DejaVuSansMono.ttf", "LiberationMono-Regular.ttf"],
    "mono-bold": ["DejaVuSansMono-Bold.ttf", "LiberationMono-Bold.ttf"],
}
_FONT_DIRS = [
    os.environ.get("FONT_DIR", ""),
    "/usr/share/fonts/truetype/dejavu",
    "/usr/share/fonts/dejavu",
    "/usr/share/fonts/truetype/liberation",
    "/usr/share/fonts/TTF",
]


class LabelError(ValueError):
    pass


@lru_cache(maxsize=16)
def _font_path(name: str) -> str | None:
    for fname in _FONT_CANDIDATES.get(name, _FONT_CANDIDATES["sans"]):
        for d in _FONT_DIRS:
            if d and (Path(d) / fname).exists():
                return str(Path(d) / fname)
    return None


@lru_cache(maxsize=256)
def _font(name: str, px: int) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    path = _font_path(name)
    if path:
        return ImageFont.truetype(path, px)
    return ImageFont.load_default(size=px)


def mm2px(mm: Any, dpi: int) -> int:
    try:
        return int(round(float(mm) * dpi / 25.4))
    except (TypeError, ValueError):
        return 0


def _num(el: dict, key: str, default: float = 0.0) -> float:
    try:
        return float(el.get(key, default))
    except (TypeError, ValueError):
        return default


def _draw_qr(img: Image.Image, el: dict, ctx: dict, dpi: int, info: dict | None = None) -> None:
    info = {} if info is None else info
    data = render(el.get("data") or "{{code}}", ctx)
    info.update(data=data, module_dots=None)
    if not data:
        return
    ecc = str(el.get("ecc") or "M").upper()
    if ecc not in ("L", "M", "Q", "H"):
        ecc = "M"
    try:
        qr = segno.make_qr(data, error=ecc, boost_error=False)
    except ValueError as exc:  # segno.DataOverflowError: more than any QR code version holds
        raise LabelError(f"QR code cannot hold {len(data)} characters - make the content shorter") from exc
    matrix = qr.matrix
    n = len(matrix)
    quiet = max(0, int(_num(el, "quiet", 1)))
    total = n + 2 * quiet
    size_px = mm2px(el.get("size", 20), dpi)
    module = size_px // total
    info["module_dots"] = module
    if module < 1:
        raise LabelError(f"QR code too small for {len(data)} characters - make it bigger")
    actual = module * total
    ox = mm2px(el.get("x", 0), dpi) + (size_px - actual) // 2 + quiet * module
    oy = mm2px(el.get("y", 0), dpi) + (size_px - actual) // 2 + quiet * module
    draw = ImageDraw.Draw(img)
    for r, row in enumerate(matrix):
        c = 0
        while c < n:
            if row[c]:
                start = c
                while c < n and row[c]:
                    c += 1
                draw.rectangle(
                    [ox + start * module, oy + r * module, ox + c * module - 1, oy + (r + 1) * module - 1], fill=0
                )
            else:
                c += 1


def _draw_code128(img: Image.Image, el: dict, ctx: dict, dpi: int, info: dict | None = None) -> None:
    info = {} if info is None else info
    data = render(el.get("data") or "{{code}}", ctx)
    info.update(data=data, module_dots=None)
    if not data:
        return
    try:
        modules = barcode.get_barcode_class("code128")(data).build()[0]
    except Exception as exc:  # python-barcode raises various errors for bad input
        raise LabelError(f"Cannot encode '{data}' as Code 128: {exc}") from exc
    x, y = mm2px(el.get("x", 0), dpi), mm2px(el.get("y", 0), dpi)
    w, h = mm2px(el.get("w", 30), dpi), mm2px(el.get("h", 8), dpi)
    module = w // len(modules)
    info["module_dots"] = module
    if module < 1:
        raise LabelError(f"Code 128 for '{data}' needs at least {len(modules) * 25.4 / dpi:.1f} mm width at {dpi} dpi")
    ox = x + (w - module * len(modules)) // 2
    draw = ImageDraw.Draw(img)
    i = 0
    while i < len(modules):
        if modules[i] == "1":
            start = i
            while i < len(modules) and modules[i] == "1":
                i += 1
            draw.rectangle([ox + start * module, y, ox + i * module - 1, y + h - 1], fill=0)
        else:
            i += 1


def _wrap(text: str, font, width: int) -> list[str]:
    lines: list[str] = []
    for para in text.split("\n"):
        words = para.split(" ")
        cur = ""
        for word in words:
            trial = f"{cur} {word}" if cur else word
            if font.getlength(trial) <= width:
                cur = trial
                continue
            if cur:
                lines.append(cur)
                cur = ""
            # break words that are longer than the line
            while font.getlength(word) > width and len(word) > 1:
                cut = len(word)
                while cut > 1 and font.getlength(word[:cut]) > width:
                    cut -= 1
                lines.append(word[:cut])
                word = word[cut:]
            cur = word
        lines.append(cur)
    return lines


def _ellipsize(line: str, font, width: int) -> str:
    if font.getlength(line + "…") <= width:
        return line + "…"
    while line and font.getlength(line + "…") > width:
        line = line[:-1]
    return line + "…"


def _draw_text(img: Image.Image, el: dict, ctx: dict, dpi: int, info: dict | None = None) -> None:
    info = {} if info is None else info
    text = render(str(el.get("text") or ""), ctx)
    info.update(text=text, font_pt=_num(el, "size", 8), lines=0, shrunk=False, cut=False)
    if not text:
        return
    x, y = mm2px(el.get("x", 0), dpi), mm2px(el.get("y", 0), dpi)
    w = mm2px(el.get("w", 0), dpi) or (img.width - x)
    h = mm2px(el.get("h", 0), dpi) or (img.height - y)
    family = str(el.get("font") or "sans")
    if family not in ("sans", "condensed", "mono"):
        family = "sans"
    if el.get("bold"):
        family += "-bold"
    px = max(4, int(round(_num(el, "size", 8) * dpi / 72)))
    # "min_size" (pt): shrink long text no further than this, then cut it with "…" (default 4 pt)
    min_px = max(4, int(round(max(1.0, _num(el, "min_size", 4)) * dpi / 72)))
    max_lines_cfg = int(_num(el, "max_lines", 0))
    shrink = el.get("shrink", True)
    start_px = px
    while True:
        font = _font(family, px)
        ascent, descent = font.getmetrics()
        line_h = ascent + descent
        lines = _wrap(text, font, w)
        max_lines = max(1, min(max_lines_cfg or 99, h // max(1, line_h)))
        if len(lines) <= max_lines or not shrink or px <= min_px:
            break
        px -= 1
    cut = len(lines) > max_lines
    if cut:
        lines = lines[:max_lines]
        lines[-1] = _ellipsize(lines[-1], font, w)
    info.update(lines=len(lines), shrunk=px < start_px, cut=cut)
    if px < start_px:
        info["font_pt"] = round(px * 72 / dpi, 1)
    block_h = len(lines) * line_h
    valign = el.get("valign", "top")
    top = y + (h - block_h) // 2 if valign == "middle" else (y + h - block_h if valign == "bottom" else y)
    align = el.get("align", "left")
    draw = ImageDraw.Draw(img)
    for i, line in enumerate(lines):
        lw = font.getlength(line)
        lx = x + (w - lw) / 2 if align == "center" else (x + w - lw if align == "right" else x)
        draw.text((lx, top + i * line_h), line, font=font, fill=0)


def _draw_line(img: Image.Image, el: dict, dpi: int) -> None:
    x, y = mm2px(el.get("x", 0), dpi), mm2px(el.get("y", 0), dpi)
    w, h = mm2px(el.get("w", 0), dpi), mm2px(el.get("h", 0), dpi)
    t = max(1, mm2px(el.get("thickness", 0.3), dpi))
    draw = ImageDraw.Draw(img)
    if h == 0:
        draw.rectangle([x, y, x + max(w, 1) - 1, y + t - 1], fill=0)
    elif w == 0:
        draw.rectangle([x, y, x + t - 1, y + h - 1], fill=0)
    else:
        draw.line([x, y, x + w, y + h], fill=0, width=t)


def _draw_rect(img: Image.Image, el: dict, dpi: int) -> None:
    x, y = mm2px(el.get("x", 0), dpi), mm2px(el.get("y", 0), dpi)
    w, h = mm2px(el.get("w", 10), dpi), mm2px(el.get("h", 10), dpi)
    t = max(1, mm2px(el.get("thickness", 0.3), dpi))
    draw = ImageDraw.Draw(img)
    if el.get("fill"):
        draw.rectangle([x, y, x + w - 1, y + h - 1], fill=0)
    else:
        draw.rectangle([x, y, x + w - 1, y + h - 1], outline=0, width=t)


def validate_template(width_mm: Any, height_mm: Any, elements: Any) -> list[dict]:
    try:
        w, h = float(width_mm), float(height_mm)
    except (TypeError, ValueError):
        raise LabelError("Label width and height must be numbers")
    if not (5 <= w <= 300 and 5 <= h <= 600):
        raise LabelError("Label size must be between 5 and 300 mm wide, 5 and 600 mm high")
    if not isinstance(elements, list):
        raise LabelError("Elements must be a list")
    clean = []
    for el in elements:
        if not isinstance(el, dict) or el.get("type") not in ELEMENT_TYPES:
            raise LabelError(f"Unknown label element: {el!r:.60}")
        clean.append(el)
    return clean


DEFAULT_THRESHOLD = 140


def to_mono(img: Image.Image, threshold: int = DEFAULT_THRESHOLD) -> Image.Image:
    """1-bit image by a fixed threshold, never dithered: pixels darker than ``threshold`` turn black.

    ``Image.convert("1")`` would Floyd-Steinberg-dither the anti-aliased edges of text into
    speckles; a plain threshold keeps text and codes crisp on thermal printers.
    """
    if img.mode == "1":
        return img
    if "A" in img.getbands():  # flatten transparency onto white paper
        flat = Image.new("RGBA", img.size, (255, 255, 255, 255))
        flat.alpha_composite(img.convert("RGBA"))
        img = flat
    return img.convert("L").point(lambda v: 0 if v < threshold else 255, mode="1")


def element_box(el: dict, width_mm: float, height_mm: float) -> list[float]:
    """[x, y, w, h] in mm of an element's area: text its box (to the label's edges when w or h is 0), a
    QR code its size square, Code 128, lines and boxes their geometry (with the renderer's defaults)."""
    kind = el.get("type")
    x, y = _num(el, "x"), _num(el, "y")
    if kind == "qr":
        w = h = _num(el, "size", 20)
    elif kind == "text":
        w = _num(el, "w") or (float(width_mm) - x)
        h = _num(el, "h") or (float(height_mm) - y)
    elif kind == "code128":
        w, h = _num(el, "w", 30), _num(el, "h", 8)
    elif kind == "rect":
        w, h = _num(el, "w", 10), _num(el, "h", 10)
    else:
        w, h = _num(el, "w"), _num(el, "h")
    return [round(v, 3) for v in (x, y, w, h)]


def _outside(box: list[float], width_mm: float, height_mm: float) -> str | None:
    x, y, w, h = box
    past = [("left", -x), ("top", -y), ("right", x + w - float(width_mm)), ("bottom", y + h - float(height_mm))]
    parts = [f"{round(v, 2):g} mm past the {side} edge" for side, v in past if round(v, 2) > 0]
    return "Outside the label - " + ", ".join(parts) if parts else None


def _layout_entry(index: int, el: dict, info: dict, error: str | None, width_mm: float, height_mm: float) -> dict:
    kind = el.get("type")
    box = element_box(el, width_mm, height_mm)
    warnings: list[str] = []
    if kind == "text" and error is None:
        if info.get("shrunk"):
            warnings.append(f"Text shrunk to {info['font_pt']:g} pt")
        if info.get("cut"):
            warnings.append("Text is cut off")
    if kind == "code128" and error is None and info.get("module_dots") == 1:
        warnings.append("Bars are 1 dot wide and may not scan - make it wider or use a QR code")
    if kind == "qr" and error is None and info.get("module_dots") == 1:
        warnings.append("QR code modules are 1 dot wide and may not scan - make it bigger")
    outside = _outside(box, width_mm, height_mm)
    if outside:
        warnings.append(outside)
    return {"index": index, "type": kind, "box": box, **info, "warnings": warnings, "error": error}


def render_label(width_mm: float, height_mm: float, elements: list[dict], ctx: dict, dpi: int = 203,
                 *, threshold: int | None = DEFAULT_THRESHOLD, layout: list | None = None) -> Image.Image:
    """Draw a label. Returns a 1-bit image, or the anti-aliased grayscale ("L") drawing when
    ``threshold`` is None (the ESC/POS output applies the printer's own threshold later).

    ``layout``: a list that receives one entry per element (see _layout_entry); an element that cannot be
    drawn is then reported with its error instead of failing the whole label."""
    W, H = mm2px(width_mm, dpi), mm2px(height_mm, dpi)
    if W <= 0 or H <= 0:
        raise LabelError("Invalid label size")
    img = Image.new("L", (W, H), 255)
    for index, el in enumerate(elements):
        kind = el.get("type")
        info: dict = {}
        error = None
        try:
            if kind == "qr":
                _draw_qr(img, el, ctx, dpi, info)
            elif kind == "text":
                _draw_text(img, el, ctx, dpi, info)
            elif kind == "code128":
                _draw_code128(img, el, ctx, dpi, info)
            elif kind == "line":
                _draw_line(img, el, dpi)
            elif kind == "rect":
                _draw_rect(img, el, dpi)
        except LabelError as exc:
            if layout is None:
                raise
            error = str(exc)
        if layout is not None:
            layout.append(_layout_entry(index, el, info, error, width_mm, height_mm))
    if threshold is None:
        return img
    return to_mono(img, threshold)


def rotate(img: Image.Image, degrees: int) -> Image.Image:
    degrees = int(degrees or 0) % 360
    if degrees == 0:
        return img
    return img.rotate(-degrees, expand=True)
