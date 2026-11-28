"""Label output formats: PNG, PDF (one label per page) and ZPL II (bitmap via ^GFA).

BIXOLON label printers emulate ZPL II as "BPL-Z" (XD3-40, XD5-40, XL5-40, XT5-40, SLP-DX220
per BIXOLON's spec pages) and their LAN/Wi-Fi models accept raw jobs on TCP port 9100.
We send each label as one bitmap, so text in any language prints correctly without
printer-resident fonts.
"""

from __future__ import annotations

import io
import socket

from PIL import Image, ImageChops

from .render import to_mono


def to_png(img: Image.Image) -> bytes:
    buf = io.BytesIO()
    img.save(buf, "PNG", optimize=True)
    return buf.getvalue()


def to_pdf(images: list[Image.Image], dpi: int) -> bytes:
    if not images:
        raise ValueError("Nothing to print")
    pages = [im.convert("L") for im in images]
    buf = io.BytesIO()
    pages[0].save(buf, "PDF", resolution=float(dpi), save_all=True, append_images=pages[1:])
    return buf.getvalue()


def _gfa(img: Image.Image) -> tuple[int, int, str]:
    # Threshold, never dither (convert("1") would speckle anti-aliased text edges).
    mono = to_mono(img)
    # In PIL mode "1" a set bit is white; ZPL wants set bits = black.
    inverted = ImageChops.invert(mono)
    data = inverted.tobytes()  # rows are padded to whole bytes
    bytes_per_row = (mono.width + 7) // 8
    return len(data), bytes_per_row, data.hex().upper()


def to_zpl(images: list[Image.Image], *, copies: int = 1, options: dict | None = None) -> bytes:
    opts = options or {}
    out: list[str] = []
    for img in images:
        total, per_row, hexdata = _gfa(img)
        parts = ["^XA", f"^PW{img.width}", f"^LL{img.height}", "^LH0,0"]
        media = opts.get("media")
        if media == "gap":
            parts.append("^MNY")
        elif media == "mark":
            parts.append("^MNM")
        elif media == "continuous":
            parts.append("^MNN")
        if opts.get("print_mode") == "direct":
            parts.append("^MTD")
        elif opts.get("print_mode") == "transfer":
            parts.append("^MTT")
        if opts.get("speed"):
            parts.append(f"^PR{int(opts['speed'])}")
        if opts.get("darkness") not in (None, ""):
            parts.append(f"~SD{max(0, min(30, int(opts['darkness']))):02d}")
        ox = int(opts.get("offset_x_dots") or 0)
        oy = int(opts.get("offset_y_dots") or 0)
        parts.append(f"^FO{max(0, ox)},{max(0, oy)}^GFA,{total},{total},{per_row},{hexdata}^FS")
        parts.append(f"^PQ{max(1, min(999, int(copies)))}")
        parts.append("^XZ")
        out.append("\n".join(parts))
    return ("\n".join(out) + "\n").encode("ascii")


def send_raw(host: str, port: int, payload: bytes, timeout: float = 8.0) -> None:
    with socket.create_connection((host, int(port)), timeout=timeout) as sock:
        sock.sendall(payload)
        try:
            sock.shutdown(socket.SHUT_WR)
        except OSError:
            pass


def check_port(host: str, port: int, timeout: float = 3.0) -> bool:
    try:
        with socket.create_connection((host, int(port)), timeout=timeout):
            return True
    except OSError:
        return False
