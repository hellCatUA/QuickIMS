"""ESC/POS raster output for BIXOLON SRP printers: byte stream, options, preview and transports."""

from __future__ import annotations

import errno
import io
import os
import socket
import threading
import time

import pytest
from PIL import Image, ImageDraw

from app.labels import escpos, escpos_transport
from app.labels.context import sample_context
from app.labels.output import _gfa
from app.labels.presets import PRESETS
from app.labels.render import render_label

from .fake_printer import FakeSRP, fast  # noqa: F401 (fixture)

ITEM_32x20 = next(t for t in PRESETS["roll40"]["templates"] if t["name"] == "Item 32x20 - 40 mm roll")


def opts(**kw):
    return escpos.normalize_options(kw)


def gray_label(w: int, h: int, black: list[tuple[int, int, int, int]] | None = None) -> Image.Image:
    img = Image.new("L", (w, h), 255)
    draw = ImageDraw.Draw(img)
    for box in black or []:
        draw.rectangle(box, fill=0)
    return img


def rasters(job: bytes) -> list[Image.Image]:
    return [escpos.raster_image(op) for op in escpos.decode_job(job) if op[0] == "raster"]


def ink_columns(img: Image.Image) -> tuple[int, int] | None:
    """(first, last) column containing a printed dot (255 = printed in decoded rasters)."""
    box = img.getbbox()
    return (box[0], box[2] - 1) if box else None


# ---- options -----------------------------------------------------------------------------

def test_defaults_for_40mm_roll():
    d = escpos.defaults()
    assert d["paper_mm"] == 40 and d["head_dots"] == 576 and d["print_width_dots"] == 256
    assert d["offset_x_dots"] == 160 and d["align"] == "center" and d["rotate"] == 0 and d["auto_rotate"] is True
    assert d["cut"] == "partial" and d["cut_each"] is True and d["gap_mm"] == 3 and d["feed_mm"] == 1.0
    assert d["tear_feed_mm"] == 15 and d["offset_y_dots"] == 0 and d["top_margin_mm"] is None
    assert d["status_check"] is True and d["timeout"] == 15 and d["threshold"] == 128
    # without a kind the UI also gets every kind-specific default
    assert d["device"] == "/dev/usb/lp0" and d["sdk_url"] == "http://127.0.0.1:18080/WebPrintSDK/" and d["sdk_printer"] == ""


@pytest.mark.parametrize("paper,width,offset", [(40, 256, 160), (58, 384, 96), (62, 480, 48), (80, 576, 0), (83, 576, 0)])
def test_paper_width_table(paper, width, offset):
    # User's Manual V2.01 p.41: 40->32 mm, 58->48, 62->60, 80->72; 8 dots/mm
    d = escpos.defaults(paper)
    assert (d["print_width_dots"], d["offset_x_dots"]) == (width, offset)


def test_normalize_coerces_and_drops_unknown_keys():
    o = escpos.normalize_options({"paper_mm": "40", "offset_x_dots": "150", "auto_rotate": "false", "cut": "FULL",
                                  "feed_mm": "2.5", "media": "gap", "darkness": 20, "rotate": -90, "top_margin_mm": "14.6",
                                  "device": "/dev/usb/lp0"}, kind="escpos_tcp")
    assert o["offset_x_dots"] == 150 and o["auto_rotate"] is False and o["cut"] == "full" and o["feed_mm"] == 2.5
    assert o["rotate"] == 270 and o["top_margin_mm"] == 14.6
    assert "media" not in o and "darkness" not in o and "device" not in o  # ZPL / other-kind keys dropped
    assert escpos.normalize_options(o, kind="escpos_tcp") == o  # idempotent


@pytest.mark.parametrize("bad,message", [
    ({"paper_mm": 50}, "Paper width must be one of 40, 58, 62, 80, 83 mm"),
    ({"print_width_dots": 384}, "a 40 mm roll prints at most 32 mm (256 dots)"),  # wider than the paper
    ({"paper_mm": 58, "print_width_dots": 392}, "a 58 mm roll prints at most 48 mm (384 dots)"),
    ({"print_width_dots": 250}, "multiple of 8"),
    ({"head_dots": 648}, "Print line width must be between 8 and 640"),  # 80 mm max [UM p.41]
    ({"head_dots": 570}, "multiple of 8"),
    ({"offset_x_dots": 321}, "Horizontal offset must be between 0 and 320"),
    ({"offset_x_dots": -1}, "Horizontal offset must be between 0 and 320"),
    ({"rotate": 45}, "Rotate must be 0, 90, 180 or 270"),
    ({"cut": "half"}, "Cut must be one of: partial, full, none"),
    ({"align": "middle"}, "Label position must be one of"),
    ({"feed_mm": 51}, "Feed before cut must be between 0 and 50 mm"),
    ({"gap_mm": "x"}, "Gap between labels must be a number"),
    ({"threshold": 0}, "Black threshold must be between 1 and 255"),
    ({"timeout": 0}, "Timeout must be between 1 and 120 seconds"),
    ({"auto_rotate": "maybe"}, "must be on or off"),
    ({"offset_y_dots": 1.5}, "whole number"),
])
def test_normalize_rejects_bad_values(bad, message):
    with pytest.raises(escpos.OptionError) as exc:
        escpos.normalize_options(bad)
    assert message in str(exc.value)


def test_kind_specific_options():
    usb = escpos.normalize_options({}, kind="escpos_usb")
    assert usb["device"] == "/dev/usb/lp0" and "sdk_url" not in usb
    assert escpos.normalize_options({"device": "/dev/lp1"}, kind="escpos_usb")["device"] == "/dev/lp1"
    for bad in ("/etc/passwd", "/dev/usb/lp0/../../sda", "/dev/sda", "/dev/usb/lp", "/dev/usb/lpx"):
        with pytest.raises(escpos.OptionError):
            escpos.normalize_options({"device": bad}, kind="escpos_usb")
    sdk = escpos.normalize_options({"sdk_url": "http://127.0.0.1:18080/WebPrintSDK", "sdk_printer": "Printer1"}, kind="escpos_sdk")
    assert sdk["sdk_url"] == "http://127.0.0.1:18080/WebPrintSDK/" and sdk["sdk_printer"] == "Printer1"
    with pytest.raises(escpos.OptionError):
        escpos.normalize_options({"sdk_url": "javascript:alert(1)"}, kind="escpos_sdk")
    with pytest.raises(escpos.OptionError):
        escpos.normalize_options({"sdk_printer": "a/b"}, kind="escpos_sdk")
    with pytest.raises(escpos.OptionError):
        escpos.check_dpi(300)


# ---- byte stream ---------------------------------------------------------------------------

def test_header_bytes_and_round_trip():
    img = gray_label(256, 160, [(0, 0, 7, 0)])
    job = escpos.build_job([img], opts())
    # ESC @, GS a 0, then GS v 0 m=0 with 72 bytes per row (576 dots) and 160 rows
    assert job[:5] == b"\x1b\x40\x1d\x61\x00"
    assert job[5:13] == b"\x1d\x76\x30\x00" + bytes([72, 0, 160, 0])
    assert len(job) == 5 + 8 + 72 * 160 + 4
    assert job[-4:] == b"\x1d\x56\x41\x10"  # GS V 65 n, n = 1 mm = 16 x 0.0625 mm
    ops = escpos.decode_job(job)
    assert [op[0] for op in ops] == ["init", "asb", "raster", "cut"]
    assert ops[2][1:3] == (72, 160) and ops[3] == ("cut", "partial", 16)


def test_polarity_msb_left_and_window_placement():
    # one black pixel in the label's top-left corner, one in its top-right corner
    img = gray_label(256, 4, [(0, 0, 0, 0), (255, 0, 255, 0)])
    job = escpos.build_job([img], opts(offset_x_dots=160))
    data = escpos.decode_job(job)[2][3]
    row = data[:72]
    # dot 160 = byte 20, MSB (0x80) = leftmost dot, 1 = printed; dot 415 = byte 51, LSB
    assert row[20] == 0x80 and row[51] == 0x01
    assert sum(1 for b in row if b) == 2 and not any(data[72:])


@pytest.mark.parametrize("offset", [0, 3, 160, 317, 320])
def test_bits_outside_the_window_are_always_zero(offset):
    solid = gray_label(256, 40, [(0, 0, 255, 39)])  # completely black label, as wide as the window
    img = rasters(escpos.build_job([solid], opts(offset_x_dots=offset)))[0]
    assert img.size == (576, 40)
    assert ink_columns(img) == (offset, offset + 255)  # nothing outside [offset, offset + 256)
    if offset:
        assert img.crop((0, 0, offset, 40)).getbbox() is None
    if offset < 320:
        assert img.crop((offset + 256, 0, 576, 40)).getbbox() is None


@pytest.mark.parametrize("align,cols", [("center", (160 + 78, 160 + 177)), ("left", (160, 259)), ("right", (316, 415))])
def test_align_inside_window(align, cols):
    img = gray_label(100, 10, [(0, 0, 99, 9)])
    assert ink_columns(rasters(escpos.build_job([img], opts(align=align)))[0]) == cols


def test_threshold_no_dithering():
    img = Image.new("L", (256, 8), 255)
    for x in range(256):
        for y in range(8):
            img.putpixel((x, y), x)  # gradient 0..255
    out = rasters(escpos.build_job([img], opts(threshold=128)))[0]
    window = out.crop((160, 0, 416, 8))
    for y in range(8):
        printed = [window.getpixel((x, y)) == 255 for x in range(256)]
        assert printed == [x < 128 for x in range(256)]  # a clean edge, no dither pattern


def test_rotation_and_auto_rotate():
    wide = gray_label(400, 200, [(0, 0, 9, 9)])  # 50x25 mm, mark in the top-left corner
    out = rasters(escpos.build_job([wide], opts()))[0]  # auto-rotate: 90 deg clockwise
    assert out.size == (576, 400)
    win = out.crop((160, 0, 416, 400))
    # 200 dots wide, centered: x 28..227; the top-left mark ends up top-right
    assert win.getbbox() == (218, 0, 228, 10)
    with pytest.raises(escpos.LabelTooWide) as exc:
        escpos.build_job([wide], opts(auto_rotate=False))
    assert str(exc.value) == ("This label is 50.0 mm wide (400 dots) but the printer prints 32.0 mm (256 dots) on a 40 mm "
                              "roll. Turn on 'Rotate labels that are too wide', set Rotate to 90°, or use a 32 mm template.")
    turned = rasters(escpos.build_job([wide], opts(auto_rotate=False, rotate=270)))[0].crop((160, 0, 416, 400))
    assert turned.getbbox() == (28, 390, 38, 400)  # counter-clockwise: top-left goes bottom-left
    upside = rasters(escpos.build_job([gray_label(256, 20, [(0, 0, 9, 9)])], opts(rotate=180)))[0]
    assert upside.crop((160, 0, 416, 20)).getbbox() == (246, 10, 256, 20)
    square = gray_label(400, 400)
    with pytest.raises(escpos.LabelTooWide) as exc:
        escpos.build_job([square], opts())
    assert "Use a template that is at most 32 mm wide." in str(exc.value)
    with pytest.raises(escpos.LabelTooWide) as exc:
        escpos.build_job([gray_label(640, 100)], opts(paper_mm=80, print_width_dots=576, offset_x_dots=0, auto_rotate=False))
    assert "on an 80 mm roll" in str(exc.value)


# Item 32x40 - 40 mm roll: 256 x 320 dots, fits the 256-dot window as designed. Rotate 90/270 turn it sideways
# (320 wide); auto-rotate then turns it back upright, never a second quarter turn the same way (180 deg).
@pytest.mark.parametrize("rotate,auto,want", [
    (0, True, 0), (90, True, 0), (180, True, 180), (270, True, 0),
    (0, False, 0), (90, False, None), (180, False, 180), (270, False, None),
])
def test_tall_label_with_rotate(rotate, auto, want):
    tall = gray_label(256, 320, [(0, 0, 9, 9)])  # mark in the top-left corner
    o = opts(rotate=rotate, auto_rotate=auto)
    assert escpos.orientation(256, 320, o) == want
    if want is None:
        with pytest.raises(escpos.LabelTooWide) as exc:
            escpos.build_job([tall], o)
        assert str(exc.value) == (
            "This label is 40.0 mm wide (320 dots) but the printer prints 32.0 mm (256 dots) on a 40 mm roll. "
            f"The printer's Rotate setting ({rotate}°) turns it sideways: turn on 'Rotate labels that are too wide' "
            "(it then prints upright) or set Rotate to 0°.")
        return
    out = rasters(escpos.build_job([tall], o))[0]
    assert out.size == (576, 320)
    assert out.crop((160, 0, 416, 320)).getbbox() == {0: (0, 0, 10, 10), 180: (246, 310, 256, 320)}[want]
    img = render_label(32, 40, next(t for t in PRESETS["roll40"]["templates"] if t["name"] == "Item 32x40 - 40 mm roll")["elements"],
                       sample_context("item", "Example"), 203, threshold=None)
    assert escpos.layout_info(img, o)["rotation"] == want


# A wide label (50x25 mm, 400 x 200 dots) keeps the turn it always had: 90 deg clockwise from Rotate 0, 270 from 180.
@pytest.mark.parametrize("rotate,auto,want", [
    (0, True, 90), (90, True, 90), (180, True, 270), (270, True, 270),
    (0, False, None), (90, False, 90), (180, False, None), (270, False, 270),
])
def test_wide_label_with_rotate(rotate, auto, want):
    o = opts(rotate=rotate, auto_rotate=auto)
    assert escpos.orientation(400, 200, o) == want
    if want is None:
        with pytest.raises(escpos.LabelTooWide) as exc:
            escpos.build_job([gray_label(400, 200)], o)
        assert str(exc.value).endswith("Turn on 'Rotate labels that are too wide', set Rotate to 90°, or use a 32 mm template.")
    # too wide both ways: only a narrower template helps, whatever Rotate says
    assert escpos.orientation(400, 400, o) is None
    assert escpos.too_wide_advice(400, 400, o).endswith("Use a template that is at most 32 mm wide.")


def test_too_wide_advice_never_suggests_what_is_already_set():
    turned = opts(rotate=90, auto_rotate=False)
    msg = escpos.too_wide_advice(256, 320, turned)
    assert "set Rotate to 90°" not in msg and "32 mm template" not in msg
    msg = escpos.too_wide_advice(400, 200, opts(rotate=180, auto_rotate=False))
    assert "set Rotate to 90°" in msg and "32 mm template" in msg


def test_calibrated_flag():
    assert escpos.defaults()["calibrated"] is False
    assert escpos.normalize_options({"calibrated": True})["calibrated"] is True
    assert escpos.normalize_options({"calibrated": "false"})["calibrated"] is False
    with pytest.raises(escpos.OptionError):
        escpos.normalize_options({"calibrated": "maybe"})


def test_copies_and_cut_modes():
    a, b = gray_label(256, 16, [(0, 0, 3, 3)]), gray_label(256, 24, [(10, 0, 13, 3)])
    ops = escpos.decode_job(escpos.build_job([a, b], opts(), copies=2))
    assert [op[0] for op in ops] == ["init", "asb"] + ["raster", "cut"] * 4
    assert [op[2] for op in ops if op[0] == "raster"] == [16, 16, 24, 24]  # label1 x2, label2 x2
    full = escpos.decode_job(escpos.build_job([a], opts(cut="full", feed_mm=0)))
    assert full[-1] == ("cut", "full", 0)
    assert escpos.build_job([a], opts(cut="full", feed_mm=0))[-4:] == b"\x08\x56\x42\x00"  # BS V 66 0
    none = escpos.decode_job(escpos.build_job([a, a], opts(cut="none", feed_mm=1, tear_feed_mm=15)))
    assert [op for op in none if op[0] == "feed"] == [("feed", 16), ("feed", 255), ("feed", 1)]  # 1 mm; 16 mm on the last


def test_one_strip_with_gaps():
    a = gray_label(256, 16, [(0, 0, 255, 15)])
    ops = escpos.decode_job(escpos.build_job([a], opts(cut_each=False, gap_mm=3), copies=3))
    assert [op[0] for op in ops] == ["init", "asb", "raster", "raster", "raster", "cut"]
    rows = [op[2] for op in ops if op[0] == "raster"]
    assert rows == [16 + 24, 16 + 24, 16]  # 3 mm gap = 24 rows after all but the last label
    strip = escpos.raster_image(ops[2])
    gap = strip.crop((0, 16, 576, 40))
    dashed = [y for y in range(24) if gap.crop((0, y, 576, y + 1)).getbbox()]
    assert dashed == [12]  # one thin dashed line in the middle of the gap
    assert ink_columns(gap) == (160, 407)  # dashes 8 on / 8 off, inside the window only


def test_feed_split_over_255():
    a = gray_label(256, 8)
    ops = escpos.decode_job(escpos.build_job([a], opts(feed_mm=20)))
    # 20 mm = 320 units: ESC J 255, then GS V 65 with the remaining 65
    assert ops[-2:] == [("feed", 255), ("cut", "partial", 65)]
    ops = escpos.decode_job(escpos.build_job([a], opts(feed_mm=40, cut="full")))
    assert ops[-3:] == [("feed", 255), ("feed", 255), ("cut", "full", 130)]


def test_tall_label_is_split_into_4095_row_blocks():
    tall = gray_label(256, 4800, [(0, 4799, 255, 4799)])
    ops = escpos.decode_job(escpos.build_job([tall], opts()))
    assert [(op[0], op[2]) for op in ops if op[0] == "raster"] == [("raster", 4095), ("raster", 705)]
    last = escpos.raster_image([op for op in ops if op[0] == "raster"][1])
    assert last.crop((0, 704, 576, 705)).getbbox() == (160, 0, 416, 1)


def test_offset_y_rows():
    img = gray_label(256, 8, [(0, 0, 255, 0)])
    out = rasters(escpos.build_job([img], opts(offset_y_dots=5)))[0]
    assert out.height == 13 and out.getbbox()[1] == 5


def test_feed_cut_and_calibration_jobs():
    assert escpos.feed_cut_job(opts()) == b"\x1b\x40\x1d\x61\x00\x1d\x56\x41\x10"
    assert escpos.decode_job(escpos.feed_cut_job(opts(cut="none", feed_mm=1, tear_feed_mm=15))) == [
        ("init",), ("asb", 0), ("feed", 255), ("feed", 1)]
    o = opts(offset_x_dots=150, rotate=90, align="right", offset_y_dots=40)  # ignored by the alignment print
    cal = rasters(escpos.calibration_job(o))[0]
    assert cal.width == 576 and 180 <= cal.height <= 200  # about 24 mm
    assert cal.getbbox() == (150, 0, 406, cal.height)  # exactly the window, first row printed
    assert cal.crop((150, 0, 406, 1)).getbbox() == (0, 0, 256, 1)  # the top frame line is the first row
    img = escpos.calibration_image(o)
    assert img.width == 256


def test_decode_rejects_garbage():
    with pytest.raises(ValueError):
        escpos.decode_job(b"\x1b\x40^XA")
    with pytest.raises(ValueError):
        escpos.decode_job(b"\x1d\x76\x30\x00\x01\x00\x05\x00\xff")  # truncated raster


def test_preview_png_shows_print_line():
    img = gray_label(256, 80, [(0, 0, 255, 79)])
    png = escpos.preview_png([img], opts(top_margin_mm=5), copies=2)
    pv = Image.open(io.BytesIO(png)).convert("RGB")
    assert pv.width == 576
    assert pv.height >= 2 * 80 + 40 + 8
    y = 40 + 10  # inside the first label (after the 5 mm top margin)
    assert pv.getpixel((300, y)) == escpos.INK_RGB
    assert pv.getpixel((140, y)) == escpos.PAPER_RGB  # paper beside the window (39.5 mm strip)
    assert pv.getpixel((10, y)) == escpos.PLATEN_RGB  # no paper here
    assert pv.getpixel((159, y)) == escpos.WINDOW_RGB and pv.getpixel((416, y)) == escpos.WINDOW_RGB


def test_real_template_round_trip_is_scannable():
    zxing = pytest.importorskip("zxingcpp")
    ctx = sample_context("item", "Example")
    img = render_label(ITEM_32x20["width_mm"], ITEM_32x20["height_mm"], ITEM_32x20["elements"], ctx, 203, threshold=None)
    assert img.size == (256, 160)
    out = rasters(escpos.build_job([img], opts()))[0]
    assert ink_columns(out)[0] >= 160 and ink_columns(out)[1] <= 415
    paper = Image.eval(out.convert("L"), lambda v: 255 - v)  # printed = black
    assert ctx["code"] in {r.text for r in zxing.read_barcodes(paper)}


def test_zpl_uses_threshold_not_dither():
    img = Image.new("L", (64, 4), 255)
    for x in range(64):
        for y in range(4):
            img.putpixel((x, y), x * 4)
    total, per_row, hexdata = _gfa(img)
    raw = bytes.fromhex(hexdata)
    bits = "".join(f"{b:08b}" for b in raw[:per_row])
    assert bits == "".join("1" if x * 4 < 140 else "0" for x in range(64))  # 1 = black, clean edge


def test_no_dot_outside_the_window_for_any_settings():
    """Seeded sweep over paper, print line, window, offset, align, rotation, auto-rotate, cut mode,
    strips, feeds and copies with all-black labels of random sizes: every printed dot stays inside
    [offset, offset + width) (anything else would print beside the roll onto the platen roller),
    each piece ends with the configured cut, and no feed or cut n exceeds 255."""
    import random

    rnd = random.Random(20261128)
    jobs = 0
    for _ in range(160):
        dpi = rnd.choice([203, 203, 180])
        paper = rnd.choice(escpos.PAPERS)
        head = rnd.choice([escpos.default_head_dots(dpi), rnd.randrange(64, escpos.max_head_dots(dpi) + 1, 8)])
        pw = rnd.randrange(8, escpos.max_print_width(paper, dpi, head) + 1, 8)
        off = rnd.randint(0, head - pw)
        o = escpos.normalize_options({
            "paper_mm": paper, "head_dots": head, "print_width_dots": pw, "offset_x_dots": off,
            "align": rnd.choice(escpos.ALIGNS), "rotate": rnd.choice(escpos.ROTATIONS),
            "auto_rotate": rnd.random() < 0.7, "cut": rnd.choice(escpos.CUTS), "cut_each": rnd.random() < 0.6,
            "gap_mm": rnd.choice([0, 1, 3]), "feed_mm": rnd.choice([0, 1, 2.5, 20]),
            "tear_feed_mm": rnd.choice([0, 15]), "offset_y_dots": rnd.choice([0, 7])}, dpi=dpi)
        labels = [Image.new("L", (rnd.randint(1, 600), rnd.randint(1, 120)), 0) for _ in range(rnd.randint(1, 2))]
        copies = rnd.randint(1, 3)
        try:
            ops = escpos.decode_job(escpos.build_job(labels, o, copies=copies, dpi=dpi))
        except escpos.LabelTooWide:
            continue
        jobs += 1
        assert ops[:2] == [("init",), ("asb", 0)]
        for op in ops:
            if op[0] == "raster":
                assert op[1] == head // 8
                box = escpos.raster_image(op).getbbox()
                assert box is None or (box[0] >= off and box[2] <= off + pw), (box, o)
            elif op[0] in ("cut", "feed"):
                assert op[-1] <= 255
        cuts = [op for op in ops if op[0] == "cut"]
        if o["cut"] == "none":
            assert not cuts and ops[-1][0] in ("feed", "raster")
        else:
            assert {c[1] for c in cuts} == {o["cut"]} and ops[-1][0] == "cut"
            assert len(cuts) == (len(labels) * copies if o["cut_each"] else 1)
        cal = escpos.raster_image(next(op for op in escpos.decode_job(escpos.calibration_job(o, dpi=dpi)) if op[0] == "raster"))
        assert cal.getbbox()[0] == off and cal.getbbox()[2] == off + pw and cal.getbbox()[1] == 0
    assert jobs >= 50  # enough combinations actually printed


# ---- TCP transport (fake printer in tests/fake_printer.py) ----------------------------------

JOB = b"\x1b\x40\x1d\x61\x00" + b"\x1d\x76\x30\x00\x48\x00\x02\x00" + bytes(144) + b"\x1d\x56\x41\x10"
QUERIES = b"\x10\x04\x02\x10\x04\x03\x10\x04\x04"


def test_tcp_status_ok_then_job(fast):
    p = FakeSRP()
    try:
        r = escpos_transport.send_tcp("127.0.0.1", p.port, JOB)
        p.wait()
        assert p.received == [QUERIES + JOB]
        assert r["status"]["cover_open"] is False and r["status"]["paper_end"] is False and r["status"]["raw"] == "12 12 12"
    finally:
        p.close()


@pytest.mark.parametrize("status,message", [
    ((0x16, 0x12, 0x12), escpos_transport.COVER_OPEN),
    ((0x32, 0x12, 0x72), escpos_transport.PAPER_END),
    ((0x12, 0x12, 0x72), escpos_transport.PAPER_END),
    ((0x52, 0x1A, 0x12), escpos_transport.CUTTER_ERROR),
    ((0x52, 0x12, 0x12), escpos_transport.GENERAL_ERROR),
])
def test_tcp_refuses_to_print_when_not_ready(fast, status, message):
    p = FakeSRP(status=status)
    try:
        with pytest.raises(escpos_transport.PrinterStatusError) as exc:
            escpos_transport.send_tcp("127.0.0.1", p.port, JOB)
        assert exc.value.message == message
        p.wait()
        assert p.received == [QUERIES]  # nothing of the job was sent
    finally:
        p.close()


def test_tcp_silent_printer_prints_anyway(fast):
    p = FakeSRP(silent=True)
    try:
        t0 = time.monotonic()
        r = escpos_transport.send_tcp("127.0.0.1", p.port, JOB)
        assert r["status"] is None and time.monotonic() - t0 < 3
        p.wait()
        assert p.received == [b"\x10\x04\x02" + JOB]  # one unanswered query, then the job
    finally:
        p.close()


def test_tcp_status_check_off(fast):
    p = FakeSRP(status=(0x16, 0x12, 0x12))
    try:
        assert escpos_transport.send_tcp("127.0.0.1", p.port, JOB, status_check=False) == {"status": None}
        p.wait()
        assert p.received == [JOB]
    finally:
        p.close()


def test_tcp_drains_replies_before_closing(fast):
    p = FakeSRP(late_reply=b"\x12" * 8)
    try:
        escpos_transport.send_tcp("127.0.0.1", p.port, JOB)
        p.wait()
        assert p.clean_close == [True]  # we read everything, so close() sent FIN, not RST
    finally:
        p.close()


def test_tcp_connect_retries_while_refused(fast):
    probe = socket.socket()
    probe.bind(("127.0.0.1", 0))
    port = probe.getsockname()[1]
    probe.close()  # nothing listens: connection refused
    started: list[FakeSRP] = []
    sleeps: list[float] = []

    def fake_sleep(d):
        sleeps.append(d)
        if len(sleeps) == 2:  # the printer becomes free before the third try
            started.append(FakeSRP(port=port))

    try:
        escpos_transport.send_tcp("127.0.0.1", port, JOB, sleep=fake_sleep)
        assert sleeps == [1.0, 2.0]
        started[0].wait()
        assert started[0].received == [QUERIES + JOB]
    finally:
        for p in started:
            p.close()
    with pytest.raises(escpos_transport.PrinterTransportError) as exc:
        escpos_transport.send_tcp("127.0.0.1", port, JOB, sleep=lambda d: None)
    assert "Could not connect" in exc.value.message and "refused" in exc.value.message


def test_tcp_printer_closing_early_is_an_error_without_retry(fast):
    p = FakeSRP(close_after=2000)
    try:
        with pytest.raises(escpos_transport.PrinterTransportError) as exc:
            escpos_transport.send_tcp("127.0.0.1", p.port, JOB[:5] + bytes(8_000_000), status_check=False,
                                      sleep=lambda d: pytest.fail("must not retry after the job started"))
        assert "after the job had started" in exc.value.message
    finally:
        p.close()


def label_job(copies: int = 1) -> bytes:
    """A real one-label job (Item 32x20 - 40 mm roll): about 11.5 KB, small enough for our own send buffer."""
    img = render_label(ITEM_32x20["width_mm"], ITEM_32x20["height_mm"], ITEM_32x20["elements"],
                       sample_context("item", "Example"), 203, threshold=None)
    return escpos.build_job([img], opts(), copies=copies)


def test_tcp_reset_mid_job_is_an_error(fast):
    # The whole job is in our send buffer when sendall() returns; the printer hangs up a moment later,
    # as it does on a real network. That used to be reported as printed.
    job = label_job()
    assert 10_000 < len(job) < 20_000
    for status_check in (True, False):
        p = FakeSRP(close_after=3000, reset_delay=0.3)
        try:
            with pytest.raises(escpos_transport.PrinterTransportError) as exc:
                escpos_transport.send_tcp("127.0.0.1", p.port, job, status_check=status_check,
                                          sleep=lambda d: pytest.fail("must not retry after the job started"))
            msg = exc.value.message
            assert "closed the connection before the whole job arrived" in msg or "after the job had started" in msg, msg
            assert "check what was printed" in msg
        finally:
            p.close()


def test_tcp_printer_that_stops_reading_times_out(fast):
    job = label_job()
    p = FakeSRP(stall_after=0)  # accepts, never reads: e.g. out of paper with a full buffer
    try:
        t0 = time.monotonic()
        with pytest.raises(escpos_transport.PrinterTransportError) as exc:
            escpos_transport.send_tcp("127.0.0.1", p.port, job, timeout=1, status_check=False)
        assert time.monotonic() - t0 < 5
        assert "stopped taking data" in exc.value.message and f"of {len(job)} bytes" in exc.value.message
    finally:
        p.close()


def test_tcp_reset_after_the_whole_job_arrived_is_fine(fast):
    # a printer that hangs up with a reset when we close: every byte was acknowledged, so the job arrived
    p = FakeSRP(reset_at_end=True)
    try:
        assert escpos_transport.send_tcp("127.0.0.1", p.port, JOB)["status"]["raw"] == "12 12 12"
        p.wait()
        assert p.received == [QUERIES + JOB]
    finally:
        p.close()


def test_tcp_without_the_send_queue_count_keeps_working(fast, monkeypatch):
    monkeypatch.setattr(escpos_transport, "_OUTQ", None)  # e.g. not Linux: no delivery check, as before
    p = FakeSRP()
    try:
        escpos_transport.send_tcp("127.0.0.1", p.port, JOB)
        p.wait()
        assert p.received == [QUERIES + JOB]
    finally:
        p.close()


def test_connect_errors_say_what_to_check(monkeypatch):
    calls = []

    def no_answer(*a, **k):
        calls.append(a)
        raise TimeoutError("timed out")

    monkeypatch.setattr(escpos_transport.socket, "create_connection", no_answer)
    with pytest.raises(escpos_transport.PrinterTransportError) as exc:
        escpos_transport.send_tcp("192.168.1.50", 9100, JOB, sleep=lambda d: None)
    assert len(calls) == 3  # a printer busy with another computer may not answer at first
    msg = exc.value.message
    assert msg.startswith("Could not connect to the printer at 192.168.1.50:9100 (no answer). Is the printer switched on")
    assert "network (Ethernet or Wi-Fi) card" in msg and "address" in msg and "Print its network settings" in msg
    r = escpos_transport.check_tcp("192.168.1.50", 9100, sleep=lambda d: None)
    assert r["message"].startswith("Cannot connect to 192.168.1.50:9100 (no answer). Is the printer switched on")

    calls.clear()

    def unreachable(*a, **k):
        calls.append(a)
        raise OSError(errno.EHOSTUNREACH, "No route to host")

    monkeypatch.setattr(escpos_transport.socket, "create_connection", unreachable)
    with pytest.raises(escpos_transport.PrinterTransportError) as exc:
        escpos_transport.send_tcp("192.168.1.50", 9100, JOB, sleep=lambda d: pytest.fail("no retry: nothing is there"))
    assert len(calls) == 1
    assert exc.value.message.startswith("Could not connect to the printer at 192.168.1.50:9100 (No route to host). "
                                        "Is the printer switched on")

    def refused(*a, **k):
        raise ConnectionRefusedError(errno.ECONNREFUSED, "Connection refused")

    monkeypatch.setattr(escpos_transport.socket, "create_connection", refused)
    r = escpos_transport.check_tcp("192.168.1.50", 9100, sleep=lambda d: None)
    assert r["message"] == ("Cannot connect to 192.168.1.50:9100 (connection refused - is another computer printing, "
                            "or is it the wrong port or address?)")


def test_tcp_check_reports_model_firmware_and_status(fast):
    p = FakeSRP()
    try:
        r = escpos_transport.check_tcp("127.0.0.1", p.port)
        assert r["ok"] and r["reachable"] and r["model"] == "SRP-S300" and r["firmware"] == "V01.02"
        assert r["message"] == f"SRP-S300 at 127.0.0.1:{p.port} is ready, firmware V01.02"
        p.wait()
        assert p.received == [QUERIES + b"\x1d\x49\x43\x1d\x49\x41"]  # GS I 67 (model), GS I 65 (firmware)
    finally:
        p.close()
    p = FakeSRP(status=(0x16, 0x12, 0x12))
    try:
        r = escpos_transport.check_tcp("127.0.0.1", p.port)
        assert not r["ok"] and r["reachable"] and r["message"] == escpos_transport.COVER_OPEN and r["status"]["cover_open"]
    finally:
        p.close()
    p = FakeSRP(silent=True)
    try:
        r = escpos_transport.check_tcp("127.0.0.1", p.port)
        assert r["ok"] and r["status"] is None and "status is unknown" in r["message"]
    finally:
        p.close()
    r = escpos_transport.check_tcp("127.0.0.1", 1, sleep=lambda d: None)
    assert r == {"ok": False, "reachable": False, "status": None, "model": None, "firmware": None,
                 "message": r["message"]} and r["message"].startswith("Cannot connect to 127.0.0.1:1")


def test_status_byte_validation_and_mapping():
    assert escpos_transport.valid_status_byte(0x12) and escpos_transport.valid_status_byte(0x7E)
    assert not escpos_transport.valid_status_byte(0x10) and not escpos_transport.valid_status_byte(0x0F)
    st = escpos_transport.parse_status({2: 0x12})
    assert st["cutter_error"] is None and st["paper_end"] is False and escpos_transport.status_problem(st) is None


# ---- USB device file ----------------------------------------------------------------------

@pytest.fixture
def any_device(monkeypatch):
    monkeypatch.setattr(escpos, "valid_device_path", lambda path: True)


def test_usb_writes_job_to_device_file(tmp_path, any_device):
    dev = tmp_path / "lp0"
    dev.write_bytes(b"")
    escpos_transport.send_usb(str(dev), JOB)
    assert dev.read_bytes() == JOB
    assert escpos_transport.check_usb(str(dev)) == {"ok": True, "message": f"{dev} is present and writable"}


def test_usb_fifo_slow_reader_and_stalled_printer(tmp_path, any_device):
    fifo = tmp_path / "lp1"
    os.mkfifo(fifo)
    got = bytearray()

    def reader():
        with open(fifo, "rb") as f:
            while chunk := f.read(1000):
                got.extend(chunk)
                time.sleep(0.001)

    t = threading.Thread(target=reader, daemon=True)
    t.start()
    time.sleep(0.1)
    payload = bytes(range(256)) * 1000
    escpos_transport.send_usb(str(fifo), payload, timeout=5)
    t.join(5)
    assert bytes(got) == payload
    # nobody reads: the "printer" stops taking data (paper out) -> timeout, never hangs
    stalled = tmp_path / "lp2"
    os.mkfifo(stalled)
    fd = os.open(stalled, os.O_RDONLY | os.O_NONBLOCK)
    try:
        t0 = time.monotonic()
        with pytest.raises(escpos_transport.PrinterTransportError) as exc:
            escpos_transport.send_usb(str(stalled), bytes(1_000_000), timeout=0.5)
        assert time.monotonic() - t0 < 3
        assert "stopped taking data" in exc.value.message
    finally:
        os.close(fd)


def test_usb_errors(tmp_path, any_device, monkeypatch):
    missing = str(tmp_path / "lp9")
    with pytest.raises(escpos_transport.PrinterTransportError) as exc:
        escpos_transport.send_usb(missing, JOB)
    assert exc.value.message == (f"No printer at {missing} - is it plugged in and switched on, and passed into the "
                                 "container (USB_PRINTER in docker-compose.yml, see docs/printing.md)?")
    assert escpos_transport.check_usb(missing)["ok"] is False
    dev = tmp_path / "lp0"
    dev.write_bytes(b"")

    def deny(*a, **k):
        raise PermissionError(errno.EACCES, "Permission denied")

    monkeypatch.setattr(escpos_transport.os, "open", deny)
    with pytest.raises(escpos_transport.PrinterTransportError) as exc:
        escpos_transport.send_usb(str(dev), JOB)
    assert "No permission" in exc.value.message and "EXTRA_GIDS" in exc.value.message

    def busy(*a, **k):
        raise OSError(errno.EBUSY, "Device or resource busy")

    monkeypatch.setattr(escpos_transport.os, "open", busy)
    assert "busy" in escpos_transport.check_usb(str(dev))["message"]
    def cgroup(*a, **k):  # a device node the container's device rules do not allow
        raise PermissionError(errno.EPERM, "Operation not permitted")

    monkeypatch.setattr(escpos_transport.os, "open", cgroup)
    assert "device_cgroup_rules" in escpos_transport.check_usb(str(dev))["message"]

    def no_printer(*a, **k):  # USB_PRINTER made the node, the printer is off or unplugged
        raise OSError(errno.ENODEV, "No such device")

    monkeypatch.setattr(escpos_transport.os, "open", no_printer)
    assert escpos_transport.check_usb(str(dev))["message"] == (
        f"No printer is connected at {dev} - is it switched on and plugged into the QuickIMS server?")
    with pytest.raises(escpos_transport.PrinterTransportError) as exc:
        escpos_transport.send_usb(str(dev), JOB)
    assert exc.value.message.startswith(f"No printer is connected at {dev}")
    monkeypatch.setattr(escpos_transport.os, "access", lambda p, m: False)
    assert "No permission" in escpos_transport.check_usb(str(dev))["message"]


def test_usb_only_printer_device_paths():
    with pytest.raises(escpos_transport.PrinterTransportError):
        escpos_transport.send_usb("/etc/passwd", JOB)
    assert escpos_transport.check_usb("/tmp/x")["ok"] is False
    assert escpos.valid_device_path("/dev/usb/lp0") and escpos.valid_device_path("/dev/lp12")
    assert not escpos.valid_device_path("/dev/usb/lp0/../sda") and not escpos.valid_device_path("/dev/ttyUSB0")
