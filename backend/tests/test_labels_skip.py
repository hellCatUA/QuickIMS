"""Batch printing that leaves out the labels it cannot print (skip_errors), and the RMA 32x40 preset."""

from __future__ import annotations

import io
import json
import re

import pytest
from PIL import Image

from app.labels import escpos

from .fake_printer import FakeSRP, fast  # noqa: F401 (fixture)
from .v2util import ok

QUERIES = b"\x10\x04\x02\x10\x04\x03\x10\x04\x04"
BROKEN = [{"type": "qr", "x": 0.6, "y": 0.6, "size": 2, "data": "{{name}}"}]


def _printer(admin, kind="escpos_tcp", port=9100, **options):
    body = {"name": "SRP-S300", "kind": kind, "host": "127.0.0.1" if kind in ("escpos_tcp", "zpl_tcp") else "",
            "port": port, "dpi": 203, "options": {"paper_mm": 40, **options} if kind.startswith("escpos") else {}}
    return ok(admin.post("/api/printers", json=body))


@pytest.fixture
def setup(admin, ref):
    """Three items: one prints, one has a template that cannot render (a QR code too small), one a
    template 50 mm wide (too wide for a 40 mm roll unless turned)."""
    tpl = {t["name"]: t for t in ok(admin.get("/api/label-templates"))}
    broken = ok(admin.post("/api/label-templates", json={"name": "Broken", "target": "item", "width_mm": 32,
                                                          "height_mm": 20, "elements": BROKEN}))
    cat_broken = ok(admin.post("/api/categories", json={"name": "Broken", "label_template_id": broken["id"]}))
    cat_wide = ok(admin.post("/api/categories", json={"name": "Wide", "label_template_id": tpl["Item 50x25"]["id"]}))
    cat_fit = ok(admin.post("/api/categories", json={"name": "Fits",
                                                      "label_template_id": tpl["Item 32x20 - 40 mm roll"]["id"]}))
    device = ref["type"]["Device"]

    def new(code, cat):
        return ok(admin.post("/api/items", json={"item_type_id": device["id"], "code": code, "category_id": cat["id"],
                                                  "attributes": {"serial": f"SN-{code}"}}))

    return {"good": new("SKIP-GOOD", cat_fit), "broken": new("SKIP-BAD", cat_broken),
            "wide": new("SKIP-WIDE", cat_wide), "templates": tpl}


def _targets(setup, *names, missing=False):
    out = [{"type": "item", "id": setup[n]["id"]} for n in names]
    if missing:
        out.insert(1, {"type": "item", "id": 999999})
    return out


def _printed(admin, item):
    hist = ok(admin.get("/api/history", params={"entity_type": "item", "entity_id": item["id"]}))
    return [h for h in hist if h["action"] == "printed"]


def test_print_skips_what_it_cannot_print(admin, setup, fast):
    srp = FakeSRP()
    try:
        p = _printer(admin, port=srp.port, auto_rotate=False)
        body = {"printer_id": p["id"], "targets": _targets(setup, "good", "broken", "wide", missing=True)}
        r = admin.post("/api/labels/print", json=body)  # without skip_errors: the whole job fails, as before
        assert r.status_code == 404 and srp.received == []
        r = admin.post("/api/labels/print", json={**body, "skip_errors": True})
        assert r.status_code == 200, r.text
        data = r.json()
        assert data["ok"] is True and data["labels"] == 1
        good, broken, wide = setup["good"], setup["broken"], setup["wide"]
        assert [(s["type"], s["id"], s["code"]) for s in data["skipped"]] == [
            ("item", 999999, None), ("item", broken["id"], "SKIP-BAD"), ("item", wide["id"], "SKIP-WIDE")]
        assert data["skipped"][0]["error"] == "Item 999999 not found"
        assert data["skipped"][1]["error"] == "QR code too small for 6 characters - make it bigger"
        assert data["skipped"][2]["error"].startswith("This label is 50.0 mm wide (400 dots) but the printer prints")
        srp.wait()
        job = srp.received[-1]
        assert job.startswith(QUERIES)
        rasters = [op for op in escpos.decode_job(job[len(QUERIES):]) if op[0] == "raster"]
        assert len(rasters) == 1
        assert len(_printed(admin, good)) == 1 and _printed(admin, broken) == [] and _printed(admin, wide) == []
        # every label failing: 400 with the first error
        r = admin.post("/api/labels/print", json={**body, "targets": _targets(setup, "broken", "wide"),
                                                  "skip_errors": True})
        assert r.status_code == 400 and r.json()["detail"] == "QR code too small for 6 characters - make it bigger"
    finally:
        srp.close()


def test_escpos_bytes_report_the_skipped_labels_in_headers(admin, setup):
    p = _printer(admin, kind="escpos_sdk", sdk_printer="Printer1")  # auto_rotate on: the wide label is turned
    body = {"printer_id": p["id"], "targets": _targets(setup, "good", "broken", "wide", missing=True),
            "skip_errors": True, "copies": 2}
    r = admin.post("/api/labels/escpos", json=body)
    assert r.status_code == 200, r.text
    assert r.headers["x-labels"] == "4" and r.headers["x-skipped-count"] == "2"
    assert json.loads(r.headers["x-skipped"]) == [{"id": 999999, "code": None},
                                                  {"id": setup["broken"]["id"], "code": "SKIP-BAD"}]
    assert [op[0] for op in escpos.decode_job(r.content)].count("raster") == 4
    # at most 20 entries in X-Skipped; the count has them all
    many = [{"type": "item", "id": 900000 + i} for i in range(25)] + _targets(setup, "good")
    r = admin.post("/api/labels/escpos", json={**body, "targets": many, "copies": 1})
    assert r.status_code == 200 and r.headers["x-skipped-count"] == "25" and r.headers["x-labels"] == "1"
    listed = json.loads(r.headers["x-skipped"])
    assert len(listed) == 20 and listed[0] == {"id": 900000, "code": None}
    assert r.headers["x-skipped"].isascii() and len(r.headers["x-skipped"]) < 1024
    # the browser then reports the printed ones; /printed skips unknown targets too
    r = admin.post("/api/labels/printed", json={"printer_id": p["id"], "skip_errors": True,
                                                "targets": _targets(setup, "good", missing=True)})
    assert r.status_code == 200
    assert r.json() == {"ok": True, "labels": 1, "skipped": [{"type": "item", "id": 999999, "code": None,
                                                              "error": "Item 999999 not found"}]}
    assert len(_printed(admin, setup["good"])) == 1
    # without skip_errors the answers are as before (no skipped key, no headers)
    r = admin.post("/api/labels/escpos", json={**body, "targets": _targets(setup, "good"), "skip_errors": False})
    assert r.status_code == 200 and "x-skipped" not in r.headers
    r = admin.post("/api/labels/escpos", json={**body, "targets": _targets(setup, "broken"), "skip_errors": False})
    assert r.status_code == 400
    r = admin.post("/api/labels/escpos", json={**body, "targets": _targets(setup, "broken")})
    assert r.status_code == 400 and r.json()["detail"].startswith("QR code too small")


def test_render_pdf_and_zpl_skip(admin, setup):
    body = {"targets": _targets(setup, "good", "broken", "wide", missing=True), "skip_errors": True}
    r = admin.post("/api/labels/render", json={**body, "format": "pdf"})
    assert r.status_code == 200 and r.headers["content-type"] == "application/pdf"
    assert r.headers["x-skipped-count"] == "2"
    assert len(re.findall(rb"/Type\s*/Page[^s]", r.content)) == 2  # the good and the wide label (a PDF is not cut)
    r = admin.post("/api/labels/render", json={**body, "format": "zpl", "copies": 1})
    assert r.status_code == 200 and r.text.count("^XA") == 2 and r.headers["x-skipped-count"] == "2"
    r = admin.post("/api/labels/render", json={**body, "format": "png"})
    assert r.status_code == 200 and r.headers["x-template-reason"] == "category"
    assert r.headers["x-template-id"] == str(setup["templates"]["Item 32x20 - 40 mm roll"]["id"])
    r = admin.post("/api/labels/render", json={"targets": _targets(setup, "broken"), "skip_errors": True})
    assert r.status_code == 400 and r.json()["detail"].startswith("QR code too small")
    r = admin.post("/api/labels/render", json={"targets": _targets(setup, "good", "broken")})
    assert r.status_code == 400  # without skip_errors one bad label fails the whole file, as before


def test_a_browser_printer_default_is_not_used_for_pdfs(admin, ref):
    tpl = {t["name"]: t for t in ok(admin.get("/api/label-templates"))}
    p = ok(admin.post("/api/printers", json={"name": "Office", "kind": "browser",
                                              "default_template_id": tpl["Small 30x20"]["id"]}))
    item = ok(admin.post("/api/items", json={"item_type_id": ref["type"]["Device"]["id"], "attributes": {}}))
    r = admin.post("/api/labels/render", json={"targets": [{"type": "item", "id": item["id"]}], "format": "png",
                                               "printer_id": p["id"]})
    assert r.status_code == 200 and r.headers["x-template-reason"] == "default"
    assert r.headers["x-template-id"] == str(tpl["Item 50x25"]["id"])


def test_rma_preset(admin, ref):
    presets = ok(admin.get("/api/label-templates/presets"))
    assert [p["key"] for p in presets] == ["roll40", "rma40"]
    rma = presets[1]
    assert rma["name"] == "RMA label for the 40 mm roll"
    assert [(t["name"], t["target"], t["width_mm"], t["height_mm"], t["exists"]) for t in rma["templates"]] == [
        ("Item RMA 32x40 - 40 mm roll", "item", 32, 40, False)]
    before = {t["name"] for t in ok(admin.get("/api/label-templates"))}
    assert "Item RMA 32x40 - 40 mm roll" not in before  # fresh databases do not get it

    r = ok(admin.post("/api/label-templates/presets", json={"preset": "rma40"}))
    assert r["created"] == ["Item RMA 32x40 - 40 mm roll"] and r["existing"] == []
    again = ok(admin.post("/api/label-templates/presets", json={"preset": "rma40"}))
    assert again["created"] == [] and again["existing"] == ["Item RMA 32x40 - 40 mm roll"]
    tpl = again["templates"][0]
    assert tpl["is_default"] is False and len(tpl["elements"]) == 9
    names = [t["name"] for t in ok(admin.get("/api/label-templates"))]
    assert names.count("Item RMA 32x40 - 40 mm roll") == 1

    png = admin.post("/api/labels/preview", json={"template_id": tpl["id"], "dpi": 203})
    assert png.status_code == 200 and Image.open(io.BytesIO(png.content)).size == (256, 320)

    # what it reads: the status, the RMA number and fault (fields) and the newest tracking number
    item = ok(admin.post("/api/items", json={
        "item_type_id": ref["type"]["Device"]["id"], "status_id": ref["status"]["RMA"]["id"],
        "attributes": {"manufacturer": "Ubiquiti", "model": "U6-Lite", "serial": "SN-RMA-1",
                       "rma_number": "R-778", "rma_reason": "No power"},
        "identifiers": [{"kind": "tracking", "value": "1Z999AA10123456784"},
                        {"kind": "tracking", "value": "9400111899223197428490"}]}))
    els = ok(admin.post("/api/labels/layout", json={"template_id": tpl["id"],
                                                    "target": {"type": "item", "id": item["id"]}}))["elements"]
    texts = [e.get("text") for e in els if e["type"] == "text"]
    assert texts == ["RMA", item["code"], "RMA R-778", "Ubiquiti U6-Lite", "S/N SN-RMA-1", "No power",
                     "To vendor 9400111899223197428490"]
    assert all(e["error"] is None and not any(w.startswith("Outside") for w in e["warnings"]) for e in els)
    # every text prints whole: a 22-digit USPS number after "To vendor", an 11-character RMA number
    assert not [e["text"] for e in els if e["type"] == "text" and e["cut"]]
    item2 = ok(admin.post("/api/items", json={
        "item_type_id": ref["type"]["Device"]["id"], "status_id": ref["status"]["RMA"]["id"],
        "attributes": {"manufacturer": "Ubiquiti", "model": "U6-Lite", "serial": "SN-RMA-2",
                       "rma_number": "RMA-2026-04", "rma_reason": "No power after a firmware update"},
        "identifiers": [{"kind": "tracking", "value": "1Z999AA10123456784"}]}))
    els2 = ok(admin.post("/api/labels/layout", json={"template_id": tpl["id"],
                                                     "target": {"type": "item", "id": item2["id"]}}))["elements"]
    assert [e["text"] for e in els2 if e["type"] == "text"][2:] == [
        "RMA RMA-2026-04", "Ubiquiti U6-Lite", "S/N SN-RMA-2", "No power after a firmware update",
        "To vendor 1Z999AA10123456784"]
    assert not [e["text"] for e in els2 if e["type"] == "text" and e["cut"]]
