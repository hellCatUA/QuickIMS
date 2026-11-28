"""ESC/POS raster output for BIXOLON SRP receipt/linerless printers (SRP-S300 on a 40 mm roll).

Pure functions only (no I/O); sending lives in ``escpos_transport.py``.

Sources - official BIXOLON manuals, printed page numbers:
  [CMD] "Thermal POS Printer Command Manual" Ver. 1.02 - lists the SRP-S300 under 203 dpi (p.4).
  [UM]  "SRP-S300 User's Manual" Ver. 2.01.

Bytes we send and where they are documented:
  ESC @        1B 40          initialize: clears the print buffer and all settings, which also resets
                              GS L (left margin, p.101) and GS W (print area, p.103)          [CMD p.31]
  GS a 0       1D 61 00       Automatic Status Back off, so no status bytes interleave   [CMD p.105-106]
  GS v 0       1D 76 30 00 xL xH yL yH d1..dk   raster bit image, m=0 normal 203x203 dpi;
                              x = bytes per row 1..128, y = dot rows 1..4095, k = x*y. Only valid
                              with an empty print buffer at the start of a line, otherwise the image
                              data would be "treated as normal data" (garbage text) - hence ESC @
                              first and nothing else in the buffer                      [CMD p.115-116]
  GS V 65 n    1D 56 41 n     feed to (cutting position + n x vertical motion unit), PARTIAL cut
                              ("one point left uncut")                                      [CMD p.102]
  BS V 66 n    08 56 42 n     feed to (cutting position + n x vertical motion unit), FULL cut
                              (BIXOLON-specific command)                                [CMD p.120-121]
  ESC J n      1B 4A n        print and feed n x vertical motion unit                       [CMD p.35]
Vertical motion unit at 203 dpi: 0.0625 mm (1/406 inch), max 255 = 15.937 mm per command
[CMD p.35, also ESC 3 p.28]; at 180 dpi 0.0705 mm (1/360 inch). We never cut right after the image
with an immediate cut (GS V 0/1, ESC i, ESC m): the last printed rows would still be in front of the
blade. GS V 65 / BS V 66 first feed the last printed row to the cutter.

Geometry: 203 dpi = 8 dots/mm; printing width per paper width 80->72 mm, 62->60, 58->48, 40->32,
83->80 or 72 mm [UM p.41]. The print line is 576 dots (GS W default "when 80 mm width of paper
used", [CMD p.103]). A 40 mm roll is held by two partitions [UM p.27]; where it sits across the
head is not documented, so ``offset_x_dots`` (left edge of the printable window in the print line)
is calibrated with the alignment print.

Every raster row is sent ``head_dots`` wide. Bit 1 = printed dot, 0 = not printed (stated for
ESC * [CMD p.24]; GS v 0 uses the same data format), MSB = leftmost dot (ESC/POS convention). Every
bit outside the printable window is 0, so the head never heats the bare platen roller beside the
paper.
"""

from __future__ import annotations

import io
import ipaddress
import math
import re
from typing import Any
from urllib.parse import urlsplit

from PIL import Image, ImageDraw

from .render import LabelError, _font, rotate

KINDS = ("escpos_tcp", "escpos_usb", "escpos_sdk")

INIT = b"\x1b\x40"  # ESC @ [CMD p.31]
ASB_OFF = b"\x1d\x61\x00"  # GS a 0 [CMD p.105]
RASTER = b"\x1d\x76\x30\x00"  # GS v 0, m=0 (normal) [CMD p.115]
PARTIAL_CUT = b"\x1d\x56\x41"  # GS V 65 n [CMD p.102]
FULL_CUT = b"\x08\x56\x42"  # BS V 66 n [CMD p.120-121]
FEED = b"\x1b\x4a"  # ESC J n [CMD p.35]
MAX_RASTER_BYTES = 128  # GS v 0: 1 <= x <= 128 [CMD p.115]
MAX_RASTER_ROWS = 4095  # GS v 0: 1 <= y <= 4095 [CMD p.115]
MAX_FEED_UNITS = 255  # ESC J / GS V / BS V: 0 <= n <= 255

# Nominal paper width -> default and maximum printing width in mm [UM p.41]. 83 mm paper may print
# 80 mm, but the SRP-S300's print line is 576 dots (72 mm), which caps it anyway.
PAPER_PRINT_MM = {40: 32.0, 58: 48.0, 62: 60.0, 80: 72.0, 83: 72.0}
PAPER_MAX_PRINT_MM = {40: 32.0, 58: 48.0, 62: 60.0, 80: 72.0, 83: 80.0}
# Actual roll width [UM p.41]: 39.5 / 57.5 / 61.5 / 79.5 +-0.5 mm, 82.5 +1/-0.5 mm (preview only).
PAPER_ACTUAL_MM = {40: 39.5, 58: 57.5, 62: 61.5, 80: 79.5, 83: 82.5}
PAPERS = tuple(PAPER_PRINT_MM)
DPIS = (180, 203)
# Print line width "when 80 mm width of paper used": 576 dots at 203 dpi, 512 at 180 dpi [CMD p.103].
HEAD_DOTS = {203: 576, 180: 512}

DEVICE_PATTERNS = (re.compile(r"^/dev/usb/lp[0-9]+$"), re.compile(r"^/dev/lp[0-9]+$"))
DEFAULT_DEVICE = "/dev/usb/lp0"
DEFAULT_SDK_URL = "http://127.0.0.1:18080/WebPrintSDK/"
KIND_OPTIONS = {"escpos_tcp": (), "escpos_usb": ("device",), "escpos_sdk": ("sdk_url", "sdk_printer")}

ALIGNS = ("center", "left", "right")
CUTS = ("partial", "full", "none")
ROTATIONS = (0, 90, 180, 270)


class OptionError(ValueError):
    """An ESC/POS printer setting is invalid; the message is shown to the user."""


class LabelTooWide(LabelError):
    pass


def is_escpos(kind: str | None) -> bool:
    return kind in KINDS


def valid_device_path(path: str) -> bool:
    """Only printer device files may be written (tests monkeypatch this)."""
    return any(p.match(path or "") for p in DEVICE_PATTERNS)


def dots_per_mm(dpi: int) -> float:
    # 203 dpi is exactly 8 dots/mm for BIXOLON [UM p.41]; 180 dpi = 1/180 inch per dot [CMD p.103].
    return 8.0 if int(dpi) == 203 else int(dpi) / 25.4


def feed_units_per_mm(dpi: int) -> float:
    # vertical motion unit: 0.0625 mm at 203 dpi, 0.0705 mm (1/360 inch) at 180 dpi [CMD p.35]
    return 16.0 if int(dpi) == 203 else 360 / 25.4


def _floor8(v: float) -> int:
    return int(math.floor(v / 8 + 1e-9)) * 8


def default_head_dots(dpi: int) -> int:
    return HEAD_DOTS.get(int(dpi), 576)


def max_head_dots(dpi: int) -> int:
    return min(MAX_RASTER_BYTES * 8, _floor8(max(PAPER_MAX_PRINT_MM.values()) * dots_per_mm(dpi)))


def default_print_width(paper_mm: int, dpi: int, head_dots: int) -> int:
    return max(8, min(head_dots, _floor8(PAPER_PRINT_MM[paper_mm] * dots_per_mm(dpi))))


def max_print_width(paper_mm: int, dpi: int, head_dots: int) -> int:
    return max(8, min(head_dots, _floor8(PAPER_MAX_PRINT_MM[paper_mm] * dots_per_mm(dpi))))


# ---- options -----------------------------------------------------------------------------

LABELS = {
    "paper_mm": "Paper width",
    "print_width_dots": "Printable width",
    "head_dots": "Print line width",
    "offset_x_dots": "Horizontal offset",
    "align": "Label position",
    "rotate": "Rotate",
    "auto_rotate": "Rotate labels that are too wide",
    "cut": "Cut",
    "cut_each": "Cut after each label",
    "gap_mm": "Gap between labels",
    "feed_mm": "Feed before cut",
    "tear_feed_mm": "Tear-off feed",
    "offset_y_dots": "Blank rows before each label",
    "top_margin_mm": "Measured top margin",
    "status_check": "Check the printer status before printing",
    "timeout": "Timeout",
    "threshold": "Black threshold",
    "device": "Device",
    "sdk_url": "Web Print SDK address",
    "sdk_printer": "Printer name in the Web Print SDK",
    "calibrated": "Calibrated",
}


def _missing(v: Any) -> bool:
    return v is None or (isinstance(v, str) and v.strip() == "")


def _number(src: dict, key: str, default: float) -> float:
    v = src.get(key)
    if _missing(v):
        return float(default)
    if isinstance(v, bool):
        raise OptionError(f"{LABELS[key]} must be a number")
    try:
        f = float(v)
    except (TypeError, ValueError):
        raise OptionError(f"{LABELS[key]} must be a number") from None
    if not math.isfinite(f):
        raise OptionError(f"{LABELS[key]} must be a number")
    return f


def _int(src: dict, key: str, default: int, lo: int, hi: int, unit: str = "") -> int:
    f = _number(src, key, default)
    if not f.is_integer():
        raise OptionError(f"{LABELS[key]} must be a whole number")
    i = int(f)
    if not lo <= i <= hi:
        raise OptionError(f"{LABELS[key]} must be between {lo} and {hi}{unit}")
    return i


def _float(src: dict, key: str, default: float, lo: float, hi: float, unit: str = " mm") -> float:
    f = _number(src, key, default)
    if not lo <= f <= hi:
        raise OptionError(f"{LABELS[key]} must be between {lo:g} and {hi:g}{unit}")
    return round(f, 2)


def _bool(src: dict, key: str, default: bool) -> bool:
    v = src.get(key)
    if _missing(v):
        return default
    if isinstance(v, bool):
        return v
    if isinstance(v, (int, float)) and v in (0, 1):
        return bool(v)
    s = str(v).strip().lower()
    if s in ("true", "1", "yes", "on"):
        return True
    if s in ("false", "0", "no", "off"):
        return False
    raise OptionError(f"{LABELS[key]} must be on or off")


def _choice(src: dict, key: str, default: str, choices: tuple[str, ...]) -> str:
    v = src.get(key)
    if _missing(v):
        return default
    s = str(v).strip().lower()
    if s not in choices:
        raise OptionError(f"{LABELS[key]} must be one of: {', '.join(choices)}")
    return s


def check_dpi(dpi: Any) -> int:
    try:
        d = int(dpi)
    except (TypeError, ValueError):
        d = 0
    if d not in DPIS:
        raise OptionError("ESC/POS printers print at 180 or 203 dpi (the SRP-S300 uses 203 dpi)")
    return d


def normalize_options(opts: dict | None, *, kind: str | None = None, dpi: int = 203) -> dict:
    """Validate ESC/POS printer options and fill in defaults. Idempotent.

    Unknown keys (e.g. ZPL-only media/darkness/speed/print_mode) are dropped. Kind-specific keys
    (``device`` for escpos_usb, ``sdk_url``/``sdk_printer`` for escpos_sdk) are validated and kept
    only when ``kind`` names that kind. Raises OptionError with a message meant for the user.
    """
    src = dict(opts or {})
    dpi = check_dpi(dpi)
    dpmm = dots_per_mm(dpi)
    out: dict[str, Any] = {}

    paper = src.get("paper_mm")
    if _missing(paper):
        paper = 40
    try:
        paper_f = float(paper)
    except (TypeError, ValueError):
        paper_f = -1.0
    if isinstance(paper, bool) or paper_f not in PAPER_PRINT_MM:
        raise OptionError(f"Paper width must be one of {', '.join(str(p) for p in PAPERS)} mm")
    paper = int(paper_f)
    out["paper_mm"] = paper

    # GS v 0 itself allows 1024 dots [CMD p.115], but the widest printing width BIXOLON gives for
    # this printer is 80 mm (83 mm paper) [UM p.41]; a longer "print line" makes no sense and, if the
    # firmware wrapped long rows (undocumented), could move dots off the paper.
    head = _int(src, "head_dots", default_head_dots(dpi), 8, max_head_dots(dpi), " dots")
    if head % 8:
        raise OptionError("Print line width must be a multiple of 8 dots")
    out["head_dots"] = head

    # Never wider than the printing width BIXOLON gives for this paper [UM p.41]: anything wider
    # would print beside the roll, straight onto the platen roller.
    top = max_print_width(paper, dpi, head)
    pw = _number(src, "print_width_dots", default_print_width(paper, dpi, head))
    if not pw.is_integer() or int(pw) % 8:
        raise OptionError("Printable width must be a multiple of 8 dots")
    pw = int(pw)
    if pw < 8 or pw > top:
        raise OptionError(
            f"Printable width must be between 8 and {top} dots: {_a(paper)} {paper} mm roll prints at most "
            f"{top / dpmm:g} mm ({top} dots)"
        )
    out["print_width_dots"] = pw
    out["offset_x_dots"] = _int(src, "offset_x_dots", (head - pw) // 2, 0, head - pw,
                                f" dots for a {pw}-dot window in a {head}-dot print line")
    out["align"] = _choice(src, "align", "center", ALIGNS)
    rot = _number(src, "rotate", 0)
    if not rot.is_integer() or int(rot) % 90:
        raise OptionError("Rotate must be 0, 90, 180 or 270 degrees")
    out["rotate"] = int(rot) % 360
    out["auto_rotate"] = _bool(src, "auto_rotate", True)
    out["cut"] = _choice(src, "cut", "partial", CUTS)
    out["cut_each"] = _bool(src, "cut_each", True)
    out["gap_mm"] = _float(src, "gap_mm", 3.0, 0, 50)
    out["feed_mm"] = _float(src, "feed_mm", 1.0, 0, 50)
    out["tear_feed_mm"] = _float(src, "tear_feed_mm", 15.0, 0, 100)
    out["offset_y_dots"] = _int(src, "offset_y_dots", 0, 0, 800, " dots")
    out["top_margin_mm"] = None if _missing(src.get("top_margin_mm")) else _float(src, "top_margin_mm", 0, 0, 50)
    out["status_check"] = _bool(src, "status_check", True)
    out["timeout"] = _float(src, "timeout", 15.0, 1, 120, " seconds")
    out["threshold"] = _int(src, "threshold", 128, 1, 255)
    # Set by the calibration wizard once the offset was measured; the settings form clears it when the
    # printable window moves (paper width, print line). Only shown in the UI ("not calibrated").
    out["calibrated"] = _bool(src, "calibrated", False)

    if kind is not None and kind not in KINDS:
        raise OptionError(f"Not an ESC/POS printer kind: {kind}")
    out.update(_kind_options(src, KIND_OPTIONS[kind] if kind else ()))
    return out


def _kind_options(src: dict, keys: tuple[str, ...]) -> dict:
    out: dict[str, Any] = {}
    if "device" in keys:
        dev = str(src.get("device") or DEFAULT_DEVICE).strip()
        if not valid_device_path(dev):
            raise OptionError("Device must be a printer device such as /dev/usb/lp0 (or /dev/lp0)")
        out["device"] = dev
    if "sdk_url" in keys:
        url = str(src.get("sdk_url") or DEFAULT_SDK_URL).strip()
        parts = _sdk_parts(url)
        if parts is None:
            raise OptionError("Web Print SDK address must look like http://127.0.0.1:18080/WebPrintSDK/")
        if not _loopback(parts[1]):
            raise OptionError(SDK_LOOPBACK_MESSAGE)
        if not url.endswith("/"):
            url += "/"
        out["sdk_url"] = url
    if "sdk_printer" in keys:
        name = str(src.get("sdk_printer") or "").strip()
        if len(name) > 64 or any(ch in name for ch in "/\\?#%") or any(ord(ch) < 32 for ch in name):
            raise OptionError("Printer name in the Web Print SDK: up to 64 characters, no / \\ ? # %")
        out["sdk_printer"] = name
    return out


# BIXOLON Web Print SDK is a service on the computer that prints, at http(s)://127.0.0.1:18080/WebPrintSDK/;
# the page's CSP connect-src gets the origin of each SDK printer, so only this computer's own addresses.
SDK_HOSTS = ("127.0.0.1", "localhost", "::1")
SDK_LOOPBACK_MESSAGE = ("Web Print SDK runs on the computer that prints: use 127.0.0.1 (or localhost) in its address, "
                        "for example http://127.0.0.1:18080/WebPrintSDK/")


def _sdk_parts(url: str) -> tuple[str, str, int | None] | None:
    """(scheme, host, port) of an http(s) address without user, query or fragment; None if unusable."""
    if len(url) > 255 or any(ch.isspace() or ord(ch) < 32 for ch in url):
        return None
    try:
        u = urlsplit(url)
        port = u.port  # ValueError above 65535 or when not a number
    except ValueError:
        return None
    host = u.hostname
    if u.scheme not in ("http", "https") or not host or u.username is not None or u.password is not None:
        return None
    if u.query or u.fragment or "?" in url or "#" in url or port == 0:
        return None
    if not re.fullmatch(r"[a-z0-9.\-]+|[0-9a-f:.]+", host) or (":" in host and "[" not in u.netloc):
        return None
    if ":" in host:
        try:
            ipaddress.IPv6Address(host)
        except ValueError:
            return None
    return u.scheme, host, port


def _loopback(host: str) -> bool:
    return host in SDK_HOSTS


def sdk_origin(url: str | None) -> str | None:
    """scheme://host[:port] of a Web Print SDK address on this computer, for the page's CSP
    connect-src; None for anything else (the CSP never names another host)."""
    parts = _sdk_parts(str(url or DEFAULT_SDK_URL).strip())
    if parts is None or not _loopback(parts[1]):
        return None
    scheme, host, port = parts
    host = f"[{host}]" if ":" in host else host
    return f"{scheme}://{host}" + (f":{port}" if port is not None else "")


def defaults(paper_mm: int = 40, dpi: int = 203, kind: str | None = None) -> dict:
    """Defaults for a paper width; without a kind, also every kind-specific key (for the UI)."""
    out = normalize_options({"paper_mm": paper_mm}, kind=kind, dpi=dpi)
    if kind is None:
        out.update(_kind_options({}, ("device", "sdk_url", "sdk_printer")))
    return out


def paper_table(dpi: int = 203) -> list[dict]:
    dpmm = dots_per_mm(dpi)
    head = default_head_dots(dpi)
    out = []
    for paper in PAPERS:
        pw = default_print_width(paper, dpi, head)
        top = max_print_width(paper, dpi, head)
        out.append({"paper_mm": paper, "print_width_dots": pw, "print_mm": round(pw / dpmm, 2),
                    "max_print_width_dots": top, "offset_x_dots": (head - pw) // 2})
    return out


# ---- images ------------------------------------------------------------------------------

def _gray(img: Image.Image) -> Image.Image:
    if img.mode == "L":
        return img
    if "A" in img.getbands():
        flat = Image.new("RGBA", img.size, (255, 255, 255, 255))
        flat.alpha_composite(img.convert("RGBA"))
        return flat.convert("L")
    return img.convert("L")


def _a(n: int) -> str:
    return "an" if str(n)[0] == "8" or n in (11, 18) else "a"


def tilt(deg: int) -> int:
    """How far a rotation is from upright: 0, 90 or 180 degrees."""
    deg %= 360
    return min(deg, 360 - deg)


def orientation(width: int, height: int, opts: dict) -> int | None:
    """Total clockwise rotation (degrees) a label of this size gets, or None when it is too wide.

    Rotate first. If the label is then wider than the printable width but fits turned and
    "Rotate labels that are too wide" is on, it gets a quarter turn more: of the two quarter turns
    the one that ends closer to upright, clockwise on a tie. So Rotate 0 or 180 turns a wide label
    90 deg clockwise, and Rotate 90 or 270 prints a label that fits as designed upright (0 deg),
    never upside down. frontend/src/lib/rollfit.js mirrors this rule.
    """
    deg = opts["rotate"] % 360
    pw = opts["print_width_dots"]
    w, h = (height, width) if deg % 180 else (width, height)
    if w <= pw:
        return deg
    if opts["auto_rotate"] and h <= pw:
        cw, ccw = (deg + 90) % 360, (deg + 270) % 360
        return cw if tilt(cw) <= tilt(ccw) else ccw
    return None


def too_wide_advice(width: int, height: int, opts: dict, dpi: int = 203) -> str:
    """Why a label of this size (as designed) does not fit, and what helps (see orientation())."""
    dpmm = dots_per_mm(dpi)
    pw, paper, deg = opts["print_width_dots"], opts["paper_mm"], opts["rotate"] % 360
    shown = height if deg % 180 else width  # its width after Rotate
    msg = (f"This label is {shown / dpmm:.1f} mm wide ({shown} dots) but the printer prints "
           f"{pw / dpmm:.1f} mm ({pw} dots) on {_a(paper)} {paper} mm roll.")
    if width <= pw:  # fits as designed: the printer's Rotate (90 or 270, auto-rotate off) turns it sideways
        return msg + (f" The printer's Rotate setting ({deg}°) turns it sideways: turn on '{LABELS['auto_rotate']}' "
                      "(it then prints upright) or set Rotate to 0°.")
    if height <= pw:  # fits turned
        tips = [] if opts["auto_rotate"] else [f"turn on '{LABELS['auto_rotate']}'"]
        if deg % 180 == 0:
            tips.append("set Rotate to 90°")
        tips.append(f"use a {pw / dpmm:g} mm template")
        text = tips[0] if len(tips) == 1 else ", ".join(tips[:-1]) + ", or " + tips[-1]
        return msg + " " + text[0].upper() + text[1:] + "."
    return msg + f" Use a template that is at most {pw / dpmm:g} mm wide."


def orient(img: Image.Image, opts: dict, dpi: int = 203) -> tuple[Image.Image, int]:
    """Turn the label as orientation() decides. Returns (image, total rotation in degrees).
    Raises LabelTooWide with advice for the user."""
    deg = orientation(img.width, img.height, opts)
    if deg is None:
        raise LabelTooWide(too_wide_advice(img.width, img.height, opts, dpi))
    return rotate(img, deg), deg


def _ink(gray: Image.Image, threshold: int) -> Image.Image:
    """Mode "1" image where a SET bit (255) means "print this dot": no dithering, plain threshold.

    PIL packs 255 as bit 1 and the leftmost pixel into the MSB, which is exactly the GS v 0 data
    format (1 = printed). This is the inverse of PIL's own convention (set bit = white)."""
    return gray.point(lambda v: 255 if v < threshold else 0, mode="1")


def label_line(img: Image.Image, opts: dict, dpi: int = 203) -> Image.Image:
    """One label as print-line rows: ``head_dots`` wide, label inside the printable window."""
    oriented, _ = orient(_gray(img), opts, dpi)
    ink = _ink(oriented, opts["threshold"])
    pw, head = opts["print_width_dots"], opts["head_dots"]
    oy = opts["offset_y_dots"]
    window = Image.new("1", (pw, ink.height + oy), 0)
    x = {"left": 0, "center": (pw - ink.width) // 2, "right": pw - ink.width}[opts["align"]]
    window.paste(ink, (x, oy))
    # The window image is exactly print_width_dots wide, so nothing can land outside it.
    line = Image.new("1", (head, window.height), 0)
    line.paste(window, (opts["offset_x_dots"], 0))
    return line


def gap_rows(opts: dict, dpi: int = 203) -> Image.Image | None:
    """Blank gap between labels on one strip, with a thin dashed line (cut with scissors)."""
    rows = int(round(opts["gap_mm"] * dots_per_mm(dpi)))
    if rows <= 0:
        return None
    pw, head = opts["print_width_dots"], opts["head_dots"]
    window = Image.new("1", (pw, rows), 0)
    if rows >= 3:
        draw = ImageDraw.Draw(window)
        y = rows // 2
        for x in range(0, pw, 16):
            draw.line([(x, y), (min(pw - 1, x + 7), y)], fill=255)
    line = Image.new("1", (head, rows), 0)
    line.paste(window, (opts["offset_x_dots"], 0))
    return line


def _stack(a: Image.Image, b: Image.Image | None) -> Image.Image:
    if b is None:
        return a
    out = Image.new("1", (a.width, a.height + b.height), 0)
    out.paste(a, (0, 0))
    out.paste(b, (0, a.height))
    return out


def raster(line: Image.Image) -> bytes:
    """GS v 0 blocks for a mode "1" image (255 = printed dot); split above 4095 rows [CMD p.115]."""
    if line.mode != "1" or line.width % 8 or line.width // 8 > MAX_RASTER_BYTES or line.height < 1:
        raise ValueError("raster lines must be mode 1, 8..1024 dots wide (a multiple of 8) and at least 1 row")
    xb = line.width // 8
    data = line.tobytes()
    out = bytearray()
    for top in range(0, line.height, MAX_RASTER_ROWS):
        rows = min(MAX_RASTER_ROWS, line.height - top)
        out += RASTER + bytes([xb & 0xFF, xb >> 8, rows & 0xFF, rows >> 8])
        out += data[top * xb:(top + rows) * xb]
    return bytes(out)


def _feeds(units: int) -> bytes:
    out = bytearray()
    while units > 0:
        n = min(units, MAX_FEED_UNITS)
        out += FEED + bytes([n])
        units -= n
    return bytes(out)


def _units(mm: float, dpi: int) -> int:
    return int(round(mm * feed_units_per_mm(dpi)))


def cut_bytes(opts: dict, dpi: int = 203, *, last: bool = True) -> bytes:
    """End of a piece: feed_mm, then the cut (or, with cut "none", the tear-off feed after the last)."""
    units = _units(opts["feed_mm"], dpi)
    if opts["cut"] == "none":
        if last:
            units += _units(opts["tear_feed_mm"], dpi)
        return _feeds(units)
    out = bytearray()
    while units > MAX_FEED_UNITS:  # longer extra feed: ESC J first, the rest is the cut's own n
        out += FEED + bytes([MAX_FEED_UNITS])
        units -= MAX_FEED_UNITS
    out += (PARTIAL_CUT if opts["cut"] == "partial" else FULL_CUT) + bytes([units])
    return bytes(out)


def build_job(images: list[Image.Image], options: dict, *, copies: int = 1, dpi: int = 203) -> bytes:
    """The complete ESC/POS byte stream for these labels (copies: each label repeated in place)."""
    if not images:
        raise LabelError("Nothing to print")
    opts = normalize_options(options, dpi=dpi)
    copies = max(1, int(copies))
    lines = [label_line(img, opts, dpi) for img in images]
    gap = None if opts["cut_each"] else gap_rows(opts, dpi)
    alone = [raster(line) for line in lines]  # label followed by its cut
    joined: dict[int, bytes] = {}  # label followed by the gap (one strip)
    out = bytearray(INIT + ASB_OFF)
    total = len(lines) * copies
    n = 0
    for i, line in enumerate(lines):
        for _ in range(copies):
            n += 1
            last = n == total
            if opts["cut_each"] or last:
                out += alone[i] + cut_bytes(opts, dpi, last=last)
            else:
                if i not in joined:
                    joined[i] = raster(_stack(line, gap))
                out += joined[i]
    return bytes(out)


def feed_cut_job(options: dict, *, dpi: int = 203) -> bytes:
    """Feed the paper to the cutter and cut (cut "none": feed past the tear bar). Nothing is printed."""
    opts = normalize_options(options, dpi=dpi)
    return INIT + ASB_OFF + cut_bytes(opts, dpi, last=True)


def _text(draw: ImageDraw.ImageDraw, xy: tuple[float, float], text: str, font, anchor: str = "la") -> None:
    draw.text(xy, text, font=font, fill=0, anchor=anchor)


def calibration_image(options: dict, *, dpi: int = 203) -> Image.Image:
    """Alignment print, exactly as wide as the printable window (never wider), about 24 mm high.

    2-dot frame on the window edges (the top edge is the very first printed row, for measuring the
    blank at the top), 1 mm ticks along the top and bottom (5 mm ticks longer, numbered from the
    window's left edge), a dashed centre line and the current settings as text.
    """
    opts = normalize_options(options, dpi=dpi)
    dpmm = dots_per_mm(dpi)
    pw = opts["print_width_dots"]
    h = int(round(24 * dpmm))
    img = Image.new("L", (pw, h), 255)
    draw = ImageDraw.Draw(img)
    draw.rectangle([0, 0, pw - 1, h - 1], outline=0, width=2)
    num_font = _font("sans", max(8, int(round(6 * dpi / 72))))
    short, tall = int(round(1.5 * dpmm)), int(round(3 * dpmm))
    width_mm = int(pw / dpmm + 1e-9)
    for mm in range(0, width_mm + 1):
        x = min(pw - 2, int(round(mm * dpmm)))
        length = tall if mm % 5 == 0 else short
        thick = 2 if mm % 5 == 0 else 1
        draw.rectangle([x, 2, x + thick - 1, 2 + length], fill=0)
        draw.rectangle([x, h - 3 - length, x + thick - 1, h - 3], fill=0)
        if mm % 5 == 0:
            label = str(mm)
            tw = draw.textlength(label, font=num_font)
            tx = min(max(3, x - tw / 2), pw - 3 - tw)
            _text(draw, (tx, 2 + tall + 2), label, num_font)
            _text(draw, (tx, h - 3 - tall - 2), label, num_font, anchor="lb")
    cx = pw // 2 - 1  # centre of the window: 2-dot tick at the top and bottom edge ...
    draw.rectangle([cx, 2, cx + 1, 2 + tall], fill=0)
    draw.rectangle([cx, h - 3 - tall, cx + 1, h - 3], fill=0)
    num_h = int(round(6 * dpi / 72 * 1.2))
    lines = [
        ("QuickIMS alignment", True),
        (f"offset {opts['offset_x_dots']} dots ({opts['offset_x_dots'] / dpmm:.1f} mm)", False),
        (f"width {pw} dots ({pw / dpmm:.1f} mm)", False),
        (f"paper {opts['paper_mm']} mm", False),
    ]
    size = 7
    while True:
        fonts = [_font("sans-bold" if bold else "sans", int(round(size * dpi / 72))) for _, bold in lines]
        widest = max(draw.textlength(t, font=f) for (t, _), f in zip(lines, fonts))
        if widest <= pw - 8 or size <= 4:
            break
        size -= 0.5
    line_h = int(round(size * dpi / 72 * 1.18))
    block = line_h * len(lines)
    top = (h - block) // 2 + 2
    for i, ((t, _), f) in enumerate(zip(lines, fonts)):
        tw = draw.textlength(t, font=f)
        _text(draw, (pw / 2 - tw / 2, top + i * line_h), t, f)
    # ... and a centre line between the scale numbers and the text
    upper = (2 + tall + 2 + num_h + 2, top - 4)
    lower = (top + block + 2, h - 3 - tall - 2 - num_h - 2)
    for y0, y1 in (upper, lower):
        if y1 > y0:
            draw.rectangle([cx, y0, cx + 1, y1], fill=0)
    return img


def calibration_job(options: dict, *, dpi: int = 203) -> bytes:
    """Alignment print: window-wide, never rotated, first printed row at the top of the piece."""
    opts = normalize_options(options, dpi=dpi)
    flat = {**opts, "rotate": 0, "auto_rotate": False, "align": "left", "offset_y_dots": 0}
    return build_job([calibration_image(opts, dpi=dpi)], flat, dpi=dpi)


# ---- decoding and preview -----------------------------------------------------------------

def decode_job(data: bytes) -> list[tuple]:
    """Parse the bytes we generate back into operations (tests, preview, debugging).

    ('init',) ('asb', n) ('raster', width_bytes, rows, data) ('cut', 'partial'|'full', n)
    ('feed', n) ('status', n) ('id', n). Anything else raises ValueError.
    """
    ops: list[tuple] = []
    i, n = 0, len(data)

    def need(k: int) -> None:
        if i + k > n:
            raise ValueError(f"truncated command at byte {i}")

    while i < n:
        b = data[i]
        if data.startswith(INIT, i):
            ops.append(("init",))
            i += 2
        elif data.startswith(b"\x1d\x61", i):
            need(3)
            ops.append(("asb", data[i + 2]))
            i += 3
        elif data.startswith(b"\x1d\x76\x30", i):
            need(8)
            m, xb, rows = data[i + 3], data[i + 4] | data[i + 5] << 8, data[i + 6] | data[i + 7] << 8
            if m not in (0, 48):
                raise ValueError(f"unsupported raster mode {m} at byte {i}")
            k = xb * rows
            need(8 + k)
            ops.append(("raster", xb, rows, bytes(data[i + 8:i + 8 + k])))
            i += 8 + k
        elif data.startswith(PARTIAL_CUT, i):
            need(4)
            ops.append(("cut", "partial", data[i + 3]))
            i += 4
        elif data.startswith(FULL_CUT, i):
            need(4)
            ops.append(("cut", "full", data[i + 3]))
            i += 4
        elif data.startswith(FEED, i):
            need(3)
            ops.append(("feed", data[i + 2]))
            i += 3
        elif data.startswith(b"\x10\x04", i):
            need(3)
            ops.append(("status", data[i + 2]))
            i += 3
        elif data.startswith(b"\x1d\x49", i):
            need(3)
            ops.append(("id", data[i + 2]))
            i += 3
        else:
            raise ValueError(f"unknown byte 0x{b:02X} at {i}")
    return ops


def raster_image(op: tuple) -> Image.Image:
    """A decoded ('raster', ...) op as a mode "1" image where 255 = printed dot."""
    _, xb, rows, data = op
    return Image.frombytes("1", (xb * 8, rows), data)


PAPER_RGB = (255, 252, 240)
PLATEN_RGB = (196, 200, 206)
INK_RGB = (20, 20, 20)
WINDOW_RGB = (37, 99, 235)
CUT_RGB = (220, 38, 38)
TEAR_RGB = (234, 140, 0)


def render_ops(ops: list[tuple], options: dict, *, dpi: int = 203) -> Image.Image:
    """What the head prints across the whole print line, top of the strip first: the expected
    paper strip shaded, the printable window outlined in blue (just outside it), cuts in red
    (solid = full, dashed = partial), the end of a tear-off feed in orange. 1 pixel = 1 dot."""
    opts = normalize_options(options, dpi=dpi)
    dpmm = dots_per_mm(dpi)
    rows_per_unit = dpmm / feed_units_per_mm(dpi)
    top_blank = int(round((opts["top_margin_mm"] or 0) * dpmm))
    blocks: list[tuple[str, Any]] = [("blank", top_blank)]
    width = opts["head_dots"]
    for op in ops:
        if op[0] == "raster":
            img = raster_image(op)
            width = max(width, img.width)
            blocks.append(("ink", img))
        elif op[0] == "feed":
            blocks.append(("blank", int(round(op[1] * rows_per_unit))))
        elif op[0] == "cut":
            blocks.append(("blank", int(round(op[2] * rows_per_unit))))
            blocks.append(("cut", op[1]))
            blocks.append(("blank", top_blank))
    if blocks and blocks[-1][0] == "blank" and len(blocks) > 1 and blocks[-2][0] == "cut":
        blocks.pop()  # nothing follows the last cut
    if ops and ops[-1][0] == "feed" and opts["cut"] == "none":
        blocks.append(("tear", None))
    height = max(1, sum(b[1] if b[0] == "blank" else (b[1].height if b[0] == "ink" else 0) for b in blocks))
    canvas = Image.new("RGB", (width, height + 2), PLATEN_RGB)
    draw = ImageDraw.Draw(canvas)
    pw, off = opts["print_width_dots"], opts["offset_x_dots"]
    paper_w = int(round(PAPER_ACTUAL_MM[opts["paper_mm"]] * dpmm))
    left = int(round(off + pw / 2 - paper_w / 2))
    draw.rectangle([left, 0, left + paper_w - 1, canvas.height - 1], fill=PAPER_RGB)
    draw.line([(off - 1, 0), (off - 1, canvas.height - 1)], fill=WINDOW_RGB)
    draw.line([(off + pw, 0), (off + pw, canvas.height - 1)], fill=WINDOW_RGB)
    y = 0
    for kind, val in blocks:
        if kind == "blank":
            y += val
        elif kind == "ink":
            canvas.paste(INK_RGB, (0, y, val.width, y + val.height), mask=val)
            y += val.height
        elif kind == "cut":
            if val == "full":
                draw.line([(left, y), (left + paper_w - 1, y)], fill=CUT_RGB, width=2)
            else:
                for x in range(left, left + paper_w, 12):
                    draw.line([(x, y), (min(left + paper_w - 1, x + 7), y)], fill=CUT_RGB, width=2)
        elif kind == "tear":
            for x in range(left, left + paper_w, 6):
                draw.line([(x, y), (min(left + paper_w - 1, x + 2), y)], fill=TEAR_RGB, width=2)
    return canvas


def _png(img: Image.Image) -> bytes:
    buf = io.BytesIO()
    img.save(buf, "PNG", optimize=True)
    return buf.getvalue()


def preview_png(images: list[Image.Image], options: dict, *, copies: int = 1, dpi: int = 203) -> bytes:
    """PNG of what these labels look like on the roll (see render_ops)."""
    return _png(render_ops(decode_job(build_job(images, options, copies=copies, dpi=dpi)), options, dpi=dpi))


def calibration_preview_png(options: dict, *, dpi: int = 203) -> bytes:
    return _png(render_ops(decode_job(calibration_job(options, dpi=dpi)), options, dpi=dpi))


def layout_info(img: Image.Image, options: dict, *, dpi: int = 203) -> dict:
    """Size of one label as printed and the estimated piece length (top blank + label + feed)."""
    opts = normalize_options(options, dpi=dpi)
    dpmm = dots_per_mm(dpi)
    oriented, deg = orient(_gray(img), opts, dpi)
    rows = oriented.height + opts["offset_y_dots"]
    top = opts["top_margin_mm"]
    return {
        "width_mm": round(oriented.width / dpmm, 2),
        "height_mm": round(rows / dpmm, 2),
        "rotation": deg,
        "top_margin_mm": top,
        "piece_mm": round((top or 0) + rows / dpmm + opts["feed_mm"], 1),
    }
