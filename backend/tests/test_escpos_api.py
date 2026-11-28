"""API for BIXOLON SRP (ESC/POS) printers: CRUD, printing, browser bytes, preview, presets."""

from __future__ import annotations

import io

import pytest
from PIL import Image

from app.labels import escpos, escpos_transport

from .fake_printer import FakeSRP, fast  # noqa: F401 (fixture)

QUERIES = b"\x10\x04\x02\x10\x04\x03\x10\x04\x04"


def new_printer(admin, kind="escpos_tcp", port=9100, **options):
    body = {"name": "BIXOLON SRP-S300", "kind": kind, "host": "127.0.0.1" if kind == "escpos_tcp" else "",
            "port": port, "dpi": 203, "options": {"paper_mm": 40, **options}}
    r = admin.post("/api/printers", json=body)
    assert r.status_code == 200, r.text
    return r.json()


def job_ops(data: bytes) -> list[tuple]:
    return escpos.decode_job(data)


def raster_imgs(data: bytes) -> list[Image.Image]:
    return [escpos.raster_image(op) for op in job_ops(data) if op[0] == "raster"]


def the_job(printer: FakeSRP) -> bytes:
    printer.wait()
    data = printer.received[-1]
    assert data.startswith(QUERIES)
    return data[len(QUERIES):]


@pytest.fixture
def srp():
    p = FakeSRP()
    yield p
    p.close()


@pytest.fixture
def item(admin, ref):
    loc = admin.post("/api/locations", json={"name": "Shelf Q", "location_type_id": ref["ltype"]["Shelf"]["id"]}).json()
    return admin.post("/api/items", json={"item_type_id": ref["type"]["Device"]["id"], "location_id": loc["id"],
                                          "attributes": {"manufacturer": "Ubiquiti", "model": "U6-Lite", "serial": "SN1"}}).json()


def test_printer_crud_validation(admin):
    def create(**body):
        base = {"name": "SRP", "kind": "escpos_tcp", "host": "127.0.0.1", "dpi": 203, "options": {}}
        return admin.post("/api/printers", json={**base, **body})

    assert create(host="").json()["detail"] == "Enter the printer's IP address or host name"
    r = create(options={"paper_mm": 40, "print_width_dots": 384})
    assert r.status_code == 400 and "a 40 mm roll prints at most 32 mm (256 dots)" in r.json()["detail"]
    assert create(dpi=300).json()["detail"] == "ESC/POS printers print at 180 or 203 dpi (the SRP-S300 uses 203 dpi)"
    assert create(options={"offset_x_dots": 999}).status_code == 400
    assert create(kind="escpos_sdk", host="").json()["detail"] == \
        "Enter the printer's name as it is set up in the BIXOLON Web Print SDK"
    assert create(kind="escpos_usb", host="", options={"device": "/etc/passwd"}).status_code == 400
    assert create(kind="nope").status_code == 422

    p = create(options={"paper_mm": "40", "offset_x_dots": 150, "media": "gap", "darkness": 12}).json()
    assert p["kind"] == "escpos_tcp" and p["options"]["offset_x_dots"] == 150
    assert p["options"]["print_width_dots"] == 256 and "media" not in p["options"] and "darkness" not in p["options"]
    r = admin.put(f"/api/printers/{p['id']}", json={"name": "SRP", "kind": "escpos_tcp", "host": "127.0.0.1",
                                                     "dpi": 203, "options": {"paper_mm": 58}})
    assert r.json()["options"]["print_width_dots"] == 384 and r.json()["options"]["offset_x_dots"] == 96
    usb = create(kind="escpos_usb", host="").json()
    assert usb["options"]["device"] == "/dev/usb/lp0" and "sdk_url" not in usb["options"]
    sdk = create(kind="escpos_sdk", host="", options={"sdk_printer": "Printer1"}).json()
    assert sdk["options"]["sdk_url"] == "http://127.0.0.1:18080/WebPrintSDK/" and sdk["options"]["sdk_printer"] == "Printer1"
    # ZPL printers keep their options as they were
    zpl = create(kind="zpl_tcp", dpi=300, options={"media": "gap", "darkness": 12}).json()
    assert zpl["options"] == {"media": "gap", "darkness": 12} and zpl["dpi"] == 300
    kinds = {p["kind"] for p in admin.get("/api/bootstrap").json()["printers"]}
    assert {"escpos_tcp", "escpos_usb", "escpos_sdk", "zpl_tcp"} <= kinds


def test_escpos_defaults_endpoint(admin):
    r = admin.get("/api/printers/escpos-defaults").json()
    assert r["options"] == escpos.defaults(40) and r["dots_per_mm"] == 8.0 and r["kinds"] == list(escpos.KINDS)
    assert [p["paper_mm"] for p in r["papers"]] == [40, 58, 62, 80, 83]
    assert r["papers"][0] == {"paper_mm": 40, "print_width_dots": 256, "print_mm": 32.0, "max_print_width_dots": 256,
                              "offset_x_dots": 160}
    r58 = admin.get("/api/printers/escpos-defaults", params={"paper_mm": 58, "kind": "escpos_usb"}).json()
    assert r58["options"]["print_width_dots"] == 384 and r58["options"]["device"] == "/dev/usb/lp0"
    assert "sdk_url" not in r58["options"]
    assert admin.get("/api/printers/escpos-defaults", params={"paper_mm": 50}).status_code == 400


def test_tcp_check_test_calibrate_feed_cut(admin, srp, fast):
    p = new_printer(admin, port=srp.port)
    r = admin.post(f"/api/printers/{p['id']}/check").json()
    assert r["ok"] and r["reachable"] and r["model"] == "SRP-S300" and r["firmware"] == "V01.02"
    assert r["status"]["cover_open"] is False and r["status"]["paper_end"] is False
    srp.wait()

    srp.done.clear()
    r = admin.post(f"/api/printers/{p['id']}/test")
    assert r.status_code == 200 and r.json()["ok"] is True
    ops = job_ops(the_job(srp))
    assert [op[0] for op in ops] == ["init", "asb", "raster", "cut"]
    assert ops[2][1] == 72 and ops[2][2] == 400  # default 50x25 item template, turned to 25x50 mm
    assert ops[3] == ("cut", "partial", 16)

    srp.done.clear()
    assert admin.post(f"/api/printers/{p['id']}/calibrate").json()["ok"] is True
    cal = raster_imgs(the_job(srp))[0]
    assert cal.getbbox() == (160, 0, 416, cal.height)  # exactly the 32 mm window

    srp.done.clear()
    assert admin.post(f"/api/printers/{p['id']}/feed-cut").json()["ok"] is True
    assert job_ops(the_job(srp)) == [("init",), ("asb", 0), ("cut", "partial", 16)]

    n = len(srp.received)
    for action in ("test", "calibrate", "feed-cut"):
        r = admin.post(f"/api/printers/{p['id']}/{action}?bytes=1")
        assert r.status_code == 200 and r.headers["content-type"] == "application/octet-stream"
        assert job_ops(r.content)[0] == ("init",)
    assert len(srp.received) == n  # ?bytes=1 never contacts the printer


def test_print_labels_and_status_refusal(admin, item, fast):
    try:
        import zxingcpp as zxing
    except ImportError:  # optional test dependency: only the barcode check needs it
        zxing = None
    ok = FakeSRP()
    try:
        p = new_printer(admin, port=ok.port)
        r = admin.post("/api/labels/print", json={"printer_id": p["id"], "copies": 2, "targets": [{"type": "item", "id": item["id"]}]})
        assert r.status_code == 200 and r.json()["labels"] == 2
        imgs = raster_imgs(the_job(ok))
        assert [im.size for im in imgs] == [(576, 400), (576, 400)]
        for im in imgs:
            assert im.crop((0, 0, 160, 400)).getbbox() is None and im.crop((416, 0, 576, 400)).getbbox() is None
        if zxing is not None:
            paper = Image.eval(imgs[0].convert("L"), lambda v: 255 - v)
            assert item["code"] in {x.text for x in zxing.read_barcodes(paper)}
        hist = admin.get("/api/history", params={"entity_type": "item", "entity_id": item["id"]}).json()
        assert hist[0]["action"] == "printed" and "via this computer" not in hist[0]["summary"]
    finally:
        ok.close()

    cover = FakeSRP(status=(0x16, 0x12, 0x12))
    try:
        admin.put(f"/api/printers/{p['id']}", json={**p, "port": cover.port})
        r = admin.post("/api/labels/print", json={"printer_id": p["id"], "targets": [{"type": "item", "id": item["id"]}]})
        assert r.status_code == 409
        assert r.json()["detail"]["message"] == "The printer cover is open. Close it and try again."
        assert r.json()["detail"]["status"]["cover_open"] is True
        cover.wait()
        assert cover.received == [QUERIES]  # nothing printed
    finally:
        cover.close()

    silent = FakeSRP(silent=True)
    try:
        admin.put(f"/api/printers/{p['id']}", json={**p, "port": silent.port})
        r = admin.post("/api/labels/print", json={"printer_id": p["id"], "targets": [{"type": "item", "id": item["id"]}]})
        assert r.status_code == 200  # no status reply = status unknown, print anyway
        silent.wait()
        assert job_ops(silent.received[0][3:])[2][0] == "raster"
    finally:
        silent.close()


def test_unreachable_printer(admin, monkeypatch, fast):
    monkeypatch.setattr(escpos_transport, "RETRY_DELAYS", (0.01, 0.01))
    p = new_printer(admin, port=1)
    r = admin.post("/api/printers/{}/check".format(p["id"])).json()
    assert r["ok"] is False and r["reachable"] is False and r["message"].startswith("Cannot connect to 127.0.0.1:1")
    r = admin.post("/api/labels/blank", json={"count": 1, "printer_id": p["id"]})
    assert r.status_code == 502 and r.json()["detail"].startswith("Could not connect to the printer at 127.0.0.1:1")


def test_too_wide_label(admin, srp, fast):
    p = new_printer(admin, port=srp.port, auto_rotate=False)
    r = admin.post(f"/api/printers/{p['id']}/test")
    assert r.status_code == 400
    assert r.json()["detail"] == ("This label is 50.0 mm wide (400 dots) but the printer prints 32.0 mm (256 dots) on a "
                                  "40 mm roll. Turn on 'Rotate labels that are too wide', set Rotate to 90°, or use a "
                                  "32 mm template.")
    assert srp.received == []


def test_browser_sdk_printer_gets_bytes(admin, item):
    p = new_printer(admin, kind="escpos_sdk", sdk_printer="Printer1")
    sdk = "This printer prints from the browser (BIXOLON Web Print SDK)"
    body = {"printer_id": p["id"], "targets": [{"type": "item", "id": item["id"]}], "copies": 3}
    assert admin.post("/api/labels/print", json=body).json()["detail"] == sdk
    def printed():
        hist = admin.get("/api/history", params={"entity_type": "item", "entity_id": item["id"]}).json()
        return [h["summary"] for h in hist if h["action"] == "printed"]

    r = admin.post("/api/labels/escpos", json=body)
    assert r.status_code == 200 and r.headers["content-type"] == "application/octet-stream"
    assert r.headers["x-labels"] == "3"
    assert [op[0] for op in job_ops(r.content)] == ["init", "asb"] + ["raster", "cut"] * 3
    assert printed() == []  # the browser has not sent anything yet: nothing is recorded
    r = admin.post("/api/labels/printed", json=body)  # the Web Print SDK answered "success"
    assert r.status_code == 200 and r.json() == {"ok": True, "labels": 3}
    assert len(printed()) == 1 and printed()[0].endswith("on BIXOLON SRP-S300 via this computer")
    tcp = new_printer(admin, port=1)
    assert admin.post("/api/labels/printed", json={**body, "printer_id": tcp["id"]}).status_code == 400
    off = new_printer(admin, kind="escpos_sdk", sdk_printer="Printer2")
    admin.put(f"/api/printers/{off['id']}", json={**off, "is_active": False})
    assert admin.post("/api/labels/printed", json={**body, "printer_id": off["id"]}).status_code == 404
    assert len(printed()) == 1

    r = admin.post("/api/labels/blank", json={"count": 2, "printer_id": p["id"], "format": "escpos"})
    assert r.status_code == 200 and r.headers["x-batch"] and r.headers["x-labels"] == "2"
    assert sum(1 for op in job_ops(r.content) if op[0] == "raster") == 2
    assert admin.post("/api/labels/blank", json={"count": 1, "printer_id": p["id"]}).json()["detail"] == sdk
    assert admin.post("/api/labels/blank", json={"count": 1, "format": "escpos"}).status_code == 400

    for action in ("test", "calibrate", "feed-cut"):
        assert admin.post(f"/api/printers/{p['id']}/{action}").json()["detail"] == sdk
        assert admin.post(f"/api/printers/{p['id']}/{action}?bytes=1").status_code == 200
    assert admin.post(f"/api/printers/{p['id']}/check").json() == {"ok": True, "message": "Checked on this computer",
                                                                    "browser": True}
    zpl = admin.post("/api/printers", json={"name": "Z", "kind": "zpl_tcp", "host": "127.0.0.1", "port": 1}).json()
    assert admin.post("/api/labels/escpos", json={**body, "printer_id": zpl["id"]}).status_code == 400
    assert admin.post("/api/labels/blank", json={"count": 1, "printer_id": zpl["id"], "format": "escpos"}).status_code == 400
    assert admin.post(f"/api/printers/{zpl['id']}/calibrate").status_code == 400
    assert admin.post(f"/api/printers/{zpl['id']}/test?bytes=1").status_code == 400


def test_usb_printer_on_the_server(admin, monkeypatch, tmp_path):
    monkeypatch.setattr(escpos, "valid_device_path", lambda path: True)
    dev = tmp_path / "lp0"
    dev.write_bytes(b"")
    p = new_printer(admin, kind="escpos_usb", device=str(dev))
    assert admin.post(f"/api/printers/{p['id']}/check").json() == {
        "ok": True, "message": f"{dev} is present and writable", "reachable": True, "status": None, "model": None,
        "firmware": None}
    assert admin.post(f"/api/printers/{p['id']}/feed-cut").json() == {"ok": True, "status": None}
    assert job_ops(dev.read_bytes()) == [("init",), ("asb", 0), ("cut", "partial", 16)]
    dev.unlink()
    r = admin.post(f"/api/printers/{p['id']}/test")
    assert r.status_code == 502 and r.json()["detail"].startswith(f"No printer at {dev} - is it plugged in and switched on")
    assert admin.post(f"/api/printers/{p['id']}/check").json()["ok"] is False


def test_roll_preview(admin):
    p = new_printer(admin, port=1, top_margin_mm=14.6)
    r = admin.post(f"/api/printers/{p['id']}/preview", json={})
    assert r.status_code == 200 and r.headers["content-type"] == "image/png"
    img = Image.open(io.BytesIO(r.content))
    assert img.width == 576
    h = r.headers
    assert (h["x-label-width-mm"], h["x-label-height-mm"], h["x-label-rotation"]) == ("25", "50", "90")
    assert h["x-piece-length-mm"] == "65.6" and h["x-top-margin-mm"] == "14.6"  # 14.6 + 50 + 1
    assert (h["x-head-dots"], h["x-offset-x-dots"], h["x-print-width-dots"]) == ("576", "160", "256")

    tpl = next(t for t in admin.get("/api/label-templates").json() if t["name"] == "Item 32x20 - 40 mm roll")
    r = admin.post(f"/api/printers/{p['id']}/preview", json={"template_id": tpl["id"], "copies": 3,
                                                             "options": {"offset_x_dots": 100, "cut_each": False}})
    assert r.headers["x-label-rotation"] == "0" and r.headers["x-label-width-mm"] == "32"
    assert r.headers["x-offset-x-dots"] == "100" and r.headers["x-template-id"] == str(tpl["id"])
    r = admin.post(f"/api/printers/{p['id']}/preview", json={"calibrate": True})
    assert r.status_code == 200 and Image.open(io.BytesIO(r.content)).width == 576
    r = admin.post(f"/api/printers/{p['id']}/preview", json={"options": {"print_width_dots": 384}})
    assert r.status_code == 400 and "prints at most 32 mm" in r.json()["detail"]
    r = admin.post(f"/api/printers/{p['id']}/preview", json={"options": {"auto_rotate": False}})
    assert r.status_code == 400 and r.json()["detail"].startswith("This label is 50.0 mm wide")

    r = admin.post("/api/printers/preview", json={"options": {"paper_mm": 58}, "calibrate": True})
    assert r.status_code == 200 and r.headers["x-print-width-dots"] == "384"
    assert admin.post("/api/printers/preview", json={"kind": "zpl_tcp"}).status_code == 400
    zpl = admin.post("/api/printers", json={"name": "Z", "kind": "zpl_tcp", "host": "127.0.0.1"}).json()
    assert admin.post(f"/api/printers/{zpl['id']}/preview", json={}).status_code == 400


def test_rotate_90_prints_a_label_that_fits_upright(admin):
    p = new_printer(admin, port=1, rotate=90)
    tall = next(t for t in admin.get("/api/label-templates").json() if t["name"] == "Item 32x40 - 40 mm roll")
    r = admin.post(f"/api/printers/{p['id']}/preview", json={"template_id": tall["id"]})
    assert r.status_code == 200 and r.headers["x-label-rotation"] == "0"  # was 180 (upside down)
    assert (r.headers["x-label-width-mm"], r.headers["x-label-height-mm"]) == ("32", "40")
    r = admin.post(f"/api/printers/{p['id']}/preview", json={})  # the 50x25 default: turned 90 by Rotate
    assert r.headers["x-label-rotation"] == "90"
    r = admin.post(f"/api/printers/{p['id']}/preview", json={"template_id": tall["id"], "options": {"rotate": 90, "auto_rotate": False}})
    assert r.status_code == 400 and "The printer's Rotate setting (90°) turns it sideways" in r.json()["detail"]


def test_reset_mid_job_is_not_recorded_as_printed(admin, item, fast):
    reset = FakeSRP(close_after=3000, reset_delay=0.3)  # hangs up after part of the job
    try:
        p = new_printer(admin, port=reset.port)
        tpl = next(t for t in admin.get("/api/label-templates").json() if t["name"] == "Item 32x20 - 40 mm roll")
        r = admin.post("/api/labels/print", json={"printer_id": p["id"], "template_id": tpl["id"],
                                                  "targets": [{"type": "item", "id": item["id"]}]})
        assert r.status_code == 502, r.text
        assert "before the whole job arrived" in r.json()["detail"] or "after the job had started" in r.json()["detail"]
        hist = admin.get("/api/history", params={"entity_type": "item", "entity_id": item["id"]}).json()
        assert not [h for h in hist if h["action"] == "printed"]
    finally:
        reset.close()


def test_template_presets(admin):
    presets = admin.get("/api/label-templates/presets").json()
    roll = next(p for p in presets if p["key"] == "roll40")
    names = [t["name"] for t in roll["templates"]]
    assert names == ["Item 32x20 - 40 mm roll", "Location 32x20 - 40 mm roll", "Blank QR 32x20 - 40 mm roll",
                     "Item 32x40 - 40 mm roll"]
    assert all(t["exists"] and not t["is_default"] and t["width_mm"] == 32 for t in roll["templates"])  # seeded

    r = admin.post("/api/label-templates/presets", json={"preset": "roll40"}).json()
    assert r["created"] == [] and r["existing"] == names and r["defaults"] == []
    first = admin.get("/api/label-templates").json()
    victim = next(t for t in first if t["name"] == "Blank QR 32x20 - 40 mm roll")
    admin.delete(f"/api/label-templates/{victim['id']}")
    r = admin.post("/api/label-templates/presets", json={"preset": "roll40", "make_default": True}).json()
    assert r["created"] == ["Blank QR 32x20 - 40 mm roll"]
    assert r["defaults"] == ["Item 32x20 - 40 mm roll", "Location 32x20 - 40 mm roll", "Blank QR 32x20 - 40 mm roll"]
    defaults = {t["target"]: t["name"] for t in admin.get("/api/label-templates").json() if t["is_default"]}
    assert defaults == {"item": "Item 32x20 - 40 mm roll", "location": "Location 32x20 - 40 mm roll",
                        "blank": "Blank QR 32x20 - 40 mm roll"}
    assert len([t for t in admin.get("/api/label-templates").json() if "40 mm roll" in t["name"]]) == 4
    assert admin.post("/api/label-templates/presets", json={"preset": "nope"}).status_code == 404
    # every preset renders inside 32 mm at 203 dpi
    for t in admin.get("/api/label-templates").json():
        if "40 mm roll" in t["name"]:
            png = admin.post("/api/labels/preview", json={"template_id": t["id"], "dpi": 203})
            assert Image.open(io.BytesIO(png.content)).width == 256


def test_csp_allows_only_configured_web_print_sdk(admin):
    def connect_src():
        csp = admin.get("/api/me").headers["content-security-policy"]
        return next(part.strip() for part in csp.split(";") if part.strip().startswith("connect-src"))

    assert connect_src() == "connect-src 'self'"
    p = new_printer(admin, kind="escpos_sdk", sdk_printer="Printer1")
    assert connect_src() == "connect-src 'self' http://127.0.0.1:18080"
    body = {"name": "SRP", "kind": "escpos_sdk", "host": "", "dpi": 203,
            "options": {"sdk_printer": "Printer1", "sdk_url": "https://127.0.0.1:18443/WebPrintSDK/"}}
    assert admin.put(f"/api/printers/{p['id']}", json=body).status_code == 200
    assert connect_src() == "connect-src 'self' https://127.0.0.1:18443"
    assert admin.put(f"/api/printers/{p['id']}", json={**body, "is_active": False}).status_code == 200
    assert connect_src() == "connect-src 'self'"
    assert admin.put(f"/api/printers/{p['id']}", json=body).status_code == 200
    admin.delete(f"/api/printers/{p['id']}")
    assert connect_src() == "connect-src 'self'"
    assert escpos.sdk_origin("https://LOCALHOST:18443/WebPrintSDK/") == "https://localhost:18443"
    assert escpos.sdk_origin("http://a b/") is None and escpos.sdk_origin("ftp://x/") is None


def test_web_print_sdk_address_must_be_on_this_computer(admin):
    """The SDK is a service on the computer that prints (127.0.0.1); its address goes into every page's CSP."""
    def connect_src():
        csp = admin.get("/").headers["content-security-policy"]
        return next(part.strip() for part in csp.split(";") if part.strip().startswith("connect-src"))

    p = new_printer(admin, kind="escpos_sdk", sdk_printer="Printer1")

    def put(url):
        return admin.put(f"/api/printers/{p['id']}", json={"name": "SRP", "kind": "escpos_sdk", "host": "", "dpi": 203,
                                                         "options": {"sdk_printer": "Printer1", "sdk_url": url}})

    for bad in ("https://evil.example.com/x/", "http://192.168.1.10:18080/WebPrintSDK/", "http://example.com:99999/",
                "http://[evil]/", "http://:::/", "http://127.0.0.1:99999/", "http://user@127.0.0.1:18080/",
                "http://127.0.0.1:18080/WebPrintSDK/?a=b", "javascript:alert(1)", "http://127.0.0.1;x/"):
        r = put(bad)
        assert r.status_code == 400, bad
        assert connect_src() == "connect-src 'self' http://127.0.0.1:18080", bad
    assert "use 127.0.0.1" in put("http://192.168.1.10:18080/WebPrintSDK/").json()["detail"]
    for good, origin in (("http://localhost:18080/WebPrintSDK/", "http://localhost:18080"),
                         ("https://127.0.0.1:18080/WebPrintSDK/", "https://127.0.0.1:18080"),
                         ("http://[::1]:18080/WebPrintSDK/", "http://[::1]:18080")):
        assert put(good).status_code == 200, good
        assert connect_src() == f"connect-src 'self' {origin}"
