"""The label editor's layout check (POST /api/labels/layout), the preview's sample values and the check of
element contents when a template is saved (design F4 API)."""

from __future__ import annotations

import base64
import io

from PIL import Image

from app.labels.context import merge_sample, sample_context
from app.labels.presets import PRESETS
from app.labels.render import render_label
from app.services.seed import BLANK_LABEL, ITEM_LABEL, LOCATION_LABEL, SMALL_LABEL

from .v2util import ok, role_client

ELEMENTS = [
    {"type": "qr", "x": 0.6, "y": 0.6, "size": 14.6, "data": "{{qr}}", "ecc": "M", "quiet": 1},
    {"type": "text", "x": 15.6, "y": 0.9, "w": 0, "h": 0, "text": "{{code}}", "size": 8},
    {"type": "text", "x": 1, "y": 1, "w": 15, "h": 5, "text": "ABCDEFGH", "size": 14, "max_lines": 1, "min_size": 6},
    {"type": "text", "x": 1, "y": 1, "w": 10, "h": 3, "text": "{{name}} {{name}} {{name}}", "size": 8,
     "max_lines": 1, "min_size": 6},
    {"type": "code128", "x": 1, "y": 12, "w": 30, "h": 5, "data": "{{f.serial}}"},
    {"type": "code128", "x": 15.6, "y": 12, "w": 5, "h": 5, "data": "{{f.serial}}"},
    {"type": "qr", "x": 0.6, "y": 0.6, "size": 2, "data": "{{name}}"},
    {"type": "line", "x": 0.6, "y": 15.8, "w": 30.8, "h": 0, "thickness": 0.3},
    {"type": "rect", "x": 30, "y": -0.5, "w": 5, "h": 19, "thickness": 0.3},
    {"type": "text", "x": 1, "y": 17, "w": 20, "h": 3, "text": "", "size": 7},
]


def _layout(client, **body):
    r = client.post("/api/labels/layout", json=body)
    assert r.status_code == 200, r.text
    return r.json()


def _unsaved(elements, width=32, height=20, target="item"):
    return {"name": "Draft", "target": target, "width_mm": width, "height_mm": height, "elements": elements}


def test_layout_reports_every_element(admin):
    data = _layout(admin, template=_unsaved(ELEMENTS))
    assert (data["dpi"], data["width_mm"], data["height_mm"], data["template_id"]) == (203, 32, 20, None)
    assert data["png"].startswith("data:image/png;base64,")
    img = Image.open(io.BytesIO(base64.b64decode(data["png"].split(",", 1)[1])))
    assert img.size == (256, 160)
    els = data["elements"]
    assert [e["index"] for e in els] == list(range(len(ELEMENTS)))
    assert [e["type"] for e in els] == [e["type"] for e in ELEMENTS]

    qr = els[0]
    assert qr["box"] == [0.6, 0.6, 14.6, 14.6] and qr["module_dots"] == 5 and qr["data"] == "7K3M9QX"
    assert qr["warnings"] == [] and qr["error"] is None
    to_edges = els[1]  # w and h 0: to the label's edges
    assert to_edges["box"] == [15.6, 0.9, 16.4, 19.1] and to_edges["text"] == "7K3M9QX"
    assert (to_edges["lines"], to_edges["shrunk"], to_edges["cut"], to_edges["font_pt"]) == (1, False, False, 8)
    shrunk = els[2]
    assert shrunk["shrunk"] is True and shrunk["cut"] is False and 6 <= shrunk["font_pt"] < 14
    assert shrunk["warnings"] == [f"Text shrunk to {shrunk['font_pt']:g} pt"]
    cut = els[3]
    assert cut["shrunk"] is True and cut["cut"] is True and cut["lines"] == 1 and cut["font_pt"] == 6
    assert cut["warnings"] == ["Text shrunk to 6 pt", "Text is cut off"]
    bars = els[4]
    assert bars["box"] == [1, 12, 30, 5] and bars["module_dots"] == 1 and bars["data"] == "SN123456789"
    assert bars["warnings"] == ["Bars are 1 dot wide and may not scan - make it wider or use a QR code"]
    # an element that cannot be drawn reports its error; the others are still drawn and checked
    assert els[5]["error"] == "Code 128 for 'SN123456789' needs at least 16.8 mm width at 203 dpi"
    assert els[6]["error"] == "QR code too small for 29 characters - make it bigger"
    assert els[6]["box"] == [0.6, 0.6, 2, 2]
    assert els[7]["box"] == [0.6, 15.8, 30.8, 0] and els[7]["warnings"] == [] and els[7]["error"] is None
    assert els[8]["box"] == [30, -0.5, 5, 19]
    assert els[8]["warnings"] == ["Outside the label - 0.5 mm past the top edge, 3 mm past the right edge"]
    empty = els[9]
    assert (empty["text"], empty["lines"], empty["warnings"], empty["error"]) == ("", 0, [], None)


def test_layout_draws_what_the_preview_draws(admin):
    """The image of /layout is the preview image (the check does not change the drawing)."""
    body = {"template": _unsaved(ELEMENTS[:5] + ELEMENTS[7:])}
    png = admin.post("/api/labels/preview", json=body)
    assert png.status_code == 200
    data = _layout(admin, **body)
    a = Image.open(io.BytesIO(png.content))
    b = Image.open(io.BytesIO(base64.b64decode(data["png"].split(",", 1)[1])))
    assert a.tobytes() == b.tobytes()


def test_layout_mode_is_pixel_identical_for_every_seeded_and_preset_template():
    templates = [(50, 25, ITEM_LABEL, "item"), (50, 25, LOCATION_LABEL, "location"), (50, 25, BLANK_LABEL, "blank"),
                 (30, 20, SMALL_LABEL, "item")]
    for preset in PRESETS.values():
        templates += [(t["width_mm"], t["height_mm"], t["elements"], t["target"]) for t in preset["templates"]]
    for width, height, elements, target in templates:
        ctx = sample_context(target, "Org")
        for dpi in (203, 300):
            for threshold in (140, None):
                boxes: list = []
                plain = render_label(width, height, elements, ctx, dpi, threshold=threshold)
                checked = render_label(width, height, elements, ctx, dpi, threshold=threshold, layout=boxes)
                assert plain.tobytes() == checked.tobytes(), (target, width, height, dpi)
                assert len(boxes) == len(elements) and all(b["error"] is None for b in boxes)


def test_saved_template_target_and_viewers(app, admin):
    tpl = ok(admin.post("/api/label-templates", json=_unsaved(ELEMENTS[:2])))
    data = _layout(admin, template_id=tpl["id"])
    assert data["template_id"] == tpl["id"] and len(data["elements"]) == 2
    device = ok(admin.get("/api/bootstrap"))["item_types"][0]
    item = ok(admin.post("/api/items", json={"item_type_id": device["id"], "code": "LAY-1", "attributes": {}}))
    data = _layout(admin, template_id=tpl["id"], target={"type": "item", "id": item["id"]},
                   sample={"code": "IGNORED"})  # the item's own values; sample only with the sample data
    assert data["elements"][1]["text"] == "LAY-1"
    viewer = role_client(app, admin, "viewer-layout", "viewer")
    assert _layout(viewer, template_id=tpl["id"])["elements"][0]["module_dots"] == 5
    names = ok(viewer.get("/api/label-templates/placeholders"))
    assert {"category.short", "ident_new.<kind>", "status.name", "item.created", "type"} <= set(names["item"])
    assert {"type", "type.name", "full_path"} <= set(names["location"]) and names["blank"] == ["code", "qr", "date", "org"]
    assert admin.post("/api/labels/layout", json={"template_id": 999999}).status_code == 404
    bad = admin.post("/api/labels/layout", json={"template": _unsaved([{"type": "circle"}])})
    assert bad.status_code == 400


def test_preview_sample_values(admin):
    elements = [
        {"type": "text", "x": 1, "y": 1, "w": 30, "h": 3, "text": "{{f.serial}}|{{category.short}}|{{category}}"},
        {"type": "text", "x": 1, "y": 5, "w": 30, "h": 3, "text": "{{name}}|{{status}}|{{ident.mac}}"},
        {"type": "text", "x": 1, "y": 9, "w": 30, "h": 9, "text": "{{f.long}}", "max_lines": 0},
    ]
    sample = {"f": {"serial": "X-1", "long": "L" * 300}, "category": {"short": "SW"}, "name": "Sample name",
              "status": "RMA", "ident": {"mac": "78:45:58:AA:BB:CC"}, "nested": {"a": 1}}
    els = _layout(admin, template=_unsaved(elements), sample=sample)["elements"]
    # f, ident and the source dicts merge one level; the category path stays
    assert els[0]["text"] == "X-1|SW|Network / Wi-Fi"
    assert els[1]["text"] == "Sample name|RMA|78:45:58:AA:BB:CC"
    assert els[2]["text"] == "L" * 200  # values are cut to 200 characters
    # the preview image follows the sample too
    png = admin.post("/api/labels/preview", json={"template": _unsaved(elements), "sample": sample})
    plain = admin.post("/api/labels/preview", json={"template": _unsaved(elements)})
    assert png.status_code == 200 and png.content != plain.content


def test_merge_sample_limits():
    ctx = sample_context("item", "Org")
    many = merge_sample(ctx, {"f": {f"k{i:03d}": str(i) for i in range(150)}})
    assert sum(1 for k in many["f"] if k.startswith("k")) == 100 and "k099" in many["f"] and "k100" not in many["f"]
    assert many["f"]["serial"] == "SN123456789"  # merged, not replaced
    assert ctx["f"] == {"serial": "SN123456789", "model": "U6-Lite"}  # the context itself is not changed
    out = merge_sample(ctx, {"code": "C" * 500, "category": "Flat", "type": {"name": "AP"}, "quantity": 2.5,
                             "f": {"nested": {"x": 1}, "list": ["a", {"b": 1}, "c"]}})
    assert out["code"] == "C" * 200 and out["category"] == "Flat" and out["quantity"] == 2.5
    assert out["type"] == {"_": "Access point", "name": "AP"}
    assert "nested" not in out["f"] and out["f"]["list"] == ["a", "c"]
    assert merge_sample(ctx, None) is ctx and merge_sample(ctx, {}) is ctx


def test_element_contents_are_checked_on_save(app, admin):
    def tpl(text, **extra):
        return {"name": "Checked", "target": "item", "width_mm": 32, "height_mm": 20,
                "elements": [{"type": "qr", "x": 0.6, "y": 0.6, "size": 14.6, "data": "{{qr}}"},
                             {"type": "line", "x": 0, "y": 16, "w": 32, "h": 0},
                             {"type": "text", "x": 16, "y": 1, "w": 15, "h": 4, "text": text}], **extra}

    r = admin.post("/api/label-templates", json=tpl("{{f.serial|upr}}"))
    assert r.status_code == 400 and r.json()["detail"] == "Element 3 (text): unknown filter “upr”"
    r = admin.post("/api/label-templates", json=tpl('{{f.serial|before:"S/N }}'))
    assert r.status_code == 400 and r.json()["detail"].startswith("Element 3 (text): ")
    bad_qr = tpl("ok")
    bad_qr["elements"][0]["data"] = "{{code|or:}}"
    r = admin.post("/api/label-templates", json=bad_qr)
    assert r.status_code == 400 and r.json()["detail"].startswith("Element 1 (qr): missing")
    good = ok(admin.post("/api/label-templates", json=tpl('{{f.serial|or:ident.serial|upper|before:"S/N "}} {{ x }}')))

    # a template stored by an earlier version, where "|" was literal text, still saves unchanged
    from app.models import LabelTemplate

    with app.state.SessionLocal() as db:
        row = db.get(LabelTemplate, good["id"])
        row.elements = [*row.elements[:2], {**row.elements[2], "text": "{{f.a|b}}"}]
        db.commit()
    stored = next(t for t in ok(admin.get("/api/label-templates")) if t["id"] == good["id"])
    ok(admin.put(f"/api/label-templates/{good['id']}", json={**stored, "name": "Renamed"}))
    r = admin.put(f"/api/label-templates/{good['id']}", json={**stored, "elements": tpl("{{f.c|d}}")["elements"]})
    assert r.status_code == 400 and r.json()["detail"] == "Element 3 (text): unknown filter “d”"
