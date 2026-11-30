"""Which template a label gets (design F4 "Precedence"), and why (X-Template-Reason).

Items: the explicit template ("chosen") > the status template > the nearest category template ("category",
the item's category, then its parents) > this device's default ("device", fallback_template_id) > the
printer's default on direct prints ("printer") > the item type's ("type") > the default for items ("default")
> the first that matches ("first"). Locations: chosen > device > printer > the location type's > default >
first. Blank labels as before.
"""

from __future__ import annotations

import pytest

from .v2util import ok, put_type


@pytest.fixture
def tpl(admin):
    return {t["name"]: t for t in ok(admin.get("/api/label-templates"))}


@pytest.fixture
def cats(admin):
    equipment = next(c for c in ok(admin.get("/api/categories")) if c["name"] == "Equipment")
    wifi = ok(admin.post("/api/categories", json={"name": "Wi-Fi", "parent_id": equipment["id"]}))
    return {"Equipment": equipment, "Wi-Fi": wifi}


def _render(admin, target, **body):
    r = admin.post("/api/labels/render", json={"targets": [target], "format": "png", **body})
    assert r.status_code == 200, r.text
    return int(r.headers["x-template-id"]), r.headers["x-template-reason"]


def _printer(admin, kind, default_id, **extra):
    body = {"name": f"P {kind}", "kind": kind, "host": "127.0.0.1" if kind in ("zpl_tcp", "escpos_tcp") else "",
            "port": 9100, "dpi": 203, "default_template_id": default_id, "options": {}, **extra}
    if kind.startswith("escpos"):
        body["options"] = {"paper_mm": 40, **({"sdk_printer": "Printer1"} if kind == "escpos_sdk" else {})}
    return ok(admin.post("/api/printers", json=body))


def _set(admin, path, obj, **changes):
    return ok(admin.put(f"/api/{path}/{obj['id']}", json={**obj, **changes}))


def test_the_item_matrix(admin, ref, tpl, cats):
    device = ref["type"]["Device"]
    item = ok(admin.post("/api/items", json={"item_type_id": device["id"], "category_id": cats["Wi-Fi"]["id"],
                                              "attributes": {"serial": "SN-PREC-1"}}))
    target = {"type": "item", "id": item["id"]}
    ids = {name: t["id"] for name, t in tpl.items()}

    assert _render(admin, target) == (ids["Item 50x25"], "default")
    put_type(admin, device, label_template_id=ids["Item 32x20 - 40 mm roll"])
    assert _render(admin, target) == (ids["Item 32x20 - 40 mm roll"], "type")

    # the printer's default counts on direct printers only: not for a PDF in the browser
    zpl = _printer(admin, "zpl_tcp", ids["Small 30x20"])
    browser = _printer(admin, "browser", ids["Small 30x20"])
    assert _render(admin, target, printer_id=zpl["id"]) == (ids["Small 30x20"], "printer")
    assert _render(admin, target, printer_id=browser["id"]) == (ids["Item 32x20 - 40 mm roll"], "type")
    assert _render(admin, target, printer_id=999999) == (ids["Item 32x20 - 40 mm roll"], "type")

    # this device's default beats the printer's
    dev = ids["Item 32x40 - 40 mm roll"]
    assert _render(admin, target, printer_id=zpl["id"], fallback_template_id=dev) == (dev, "device")

    # a category template (inherited from the parent), then the item's own category's
    _set(admin, "categories", cats["Equipment"], label_template_id=ids["Item 50x25"])
    got = _render(admin, target, printer_id=zpl["id"], fallback_template_id=dev)
    assert got == (ids["Item 50x25"], "category")
    _set(admin, "categories", cats["Wi-Fi"], label_template_id=ids["Small 30x20"])
    assert _render(admin, target, fallback_template_id=dev) == (ids["Small 30x20"], "category")

    # the status template beats them all, except a template chosen explicitly
    rma = _set(admin, "statuses", ref["status"]["RMA"], label_template_id=dev)
    ok(admin.patch(f"/api/items/{item['id']}", json={"status_id": rma["id"]}))
    assert _render(admin, target, printer_id=zpl["id"], fallback_template_id=ids["Item 50x25"]) == (dev, "status")
    chosen = ids["Item 32x20 - 40 mm roll"]
    assert _render(admin, target, template_id=chosen, fallback_template_id=dev) == (chosen, "chosen")

    # an item in another status falls back to the category
    received = ref["status"]["Received"]
    ok(admin.patch(f"/api/items/{item['id']}", json={"status_id": received["id"]}))
    assert _render(admin, target) == (ids["Small 30x20"], "category")


def test_default_and_first(admin, ref, tpl):
    item = ok(admin.post("/api/items", json={"item_type_id": ref["type"]["Device"]["id"], "attributes": {}}))
    target = {"type": "item", "id": item["id"]}
    assert _render(admin, target) == (tpl["Item 50x25"]["id"], "default")
    _set(admin, "label-templates", tpl["Item 50x25"], is_default=False)
    first = min(t["id"] for t in tpl.values() if t["target"] in ("item", "any"))
    assert _render(admin, target) == (first, "first")


def test_status_and_category_templates_print_only_items(app, admin, ref, tpl, cats):
    """A linked template whose target changed later is passed over (the next rule chooses)."""
    from app.models import LabelTemplate

    item = ok(admin.post("/api/items", json={"item_type_id": ref["type"]["Device"]["id"],
                                              "category_id": cats["Wi-Fi"]["id"], "attributes": {}}))
    mine = ok(admin.post("/api/label-templates", json={"name": "Mine", "target": "item", "width_mm": 32,
                                                        "height_mm": 20}))
    _set(admin, "categories", cats["Wi-Fi"], label_template_id=mine["id"])
    assert _render(admin, {"type": "item", "id": item["id"]}) == (mine["id"], "category")
    with app.state.SessionLocal() as db:
        db.get(LabelTemplate, mine["id"]).target = "location"
        db.commit()
    assert _render(admin, {"type": "item", "id": item["id"]}) == (tpl["Item 50x25"]["id"], "default")
    r = admin.put(f"/api/statuses/{ref['status']['RMA']['id']}",
                  json={**ref["status"]["RMA"], "label_template_id": tpl["Location 50x25"]["id"]})
    assert r.status_code == 400 and r.json()["detail"] == "Choose a template for items"
    r = admin.put(f"/api/categories/{cats['Equipment']['id']}",
                  json={**cats["Equipment"], "label_template_id": tpl["Blank QR 50x25"]["id"]})
    assert r.status_code == 400 and r.json()["detail"] == "Choose a template for items"


def test_locations_and_blank_labels_as_before(admin, ref, tpl):
    shelf_type = ref["ltype"]["Shelf"]
    loc = ok(admin.post("/api/locations", json={"name": "Shelf P", "location_type_id": shelf_type["id"]}))
    target = {"type": "location", "id": loc["id"]}
    ids = {name: t["id"] for name, t in tpl.items()}
    assert _render(admin, target) == (ids["Location 50x25"], "default")
    lt = ok(admin.put(f"/api/location-types/{shelf_type['id']}",
                      json={**shelf_type, "label_template_id": ids["Location 32x20 - 40 mm roll"]}))
    assert lt["label_template_id"] == ids["Location 32x20 - 40 mm roll"]
    assert _render(admin, target) == (ids["Location 32x20 - 40 mm roll"], "type")
    zpl = _printer(admin, "zpl_tcp", ids["Small 30x20"])
    assert _render(admin, target, printer_id=zpl["id"]) == (ids["Small 30x20"], "printer")
    assert _render(admin, target, printer_id=zpl["id"], fallback_template_id=ids["Location 50x25"]) == (
        ids["Location 50x25"], "device")
    assert _render(admin, target, template_id=ids["Small 30x20"]) == (ids["Small 30x20"], "chosen")
    # blank labels: the default for blank labels, or the chosen one
    assert _render(admin, {"type": "blank", "code": "BLANK1"}) == (ids["Blank QR 50x25"], "default")
    assert _render(admin, {"type": "blank", "code": "BLANK1"}, template_id=ids["Blank QR 32x20 - 40 mm roll"]) == (
        ids["Blank QR 32x20 - 40 mm roll"], "chosen")


def test_print_endpoints_use_the_printer_default_below_status_and_category(admin, ref, tpl, cats):
    """/print, /escpos and /printed: the printer's default ranks below the status, category and device
    templates (before v2 it was sent as the explicit template)."""
    ids = {name: t["id"] for name, t in tpl.items()}
    item = ok(admin.post("/api/items", json={"item_type_id": ref["type"]["Device"]["id"],
                                              "category_id": cats["Wi-Fi"]["id"], "attributes": {}}))
    sdk = _printer(admin, "escpos_sdk", ids["Item 32x40 - 40 mm roll"])
    body = {"printer_id": sdk["id"], "targets": [{"type": "item", "id": item["id"]}]}

    def printed_with(**extra):
        ok(admin.post("/api/labels/printed", json={**body, **extra}))
        hist = ok(admin.get("/api/history", params={"entity_type": "item", "entity_id": item["id"]}))
        return next(h for h in hist if h["action"] == "printed")["data"]["template_id"]

    assert printed_with() == ids["Item 32x40 - 40 mm roll"]  # as before v2: beats the default
    put_type(admin, ref["type"]["Device"], label_template_id=ids["Item 32x20 - 40 mm roll"])
    assert printed_with() == ids["Item 32x40 - 40 mm roll"]  # and the type's (unchanged)
    assert printed_with(fallback_template_id=ids["Small 30x20"]) == ids["Small 30x20"]
    _set(admin, "categories", cats["Wi-Fi"], label_template_id=ids["Item 50x25"])
    assert printed_with(fallback_template_id=ids["Small 30x20"]) == ids["Item 50x25"]
    assert printed_with(template_id=ids["Small 30x20"]) == ids["Small 30x20"]
    r = admin.post("/api/labels/escpos", json=body)
    assert r.status_code == 200 and r.headers["x-labels"] == "1"


def test_deleting_a_template_clears_status_and_category_links(admin, ref, tpl, cats):
    mine = ok(admin.post("/api/label-templates", json={"name": "Mine", "target": "any", "width_mm": 32,
                                                        "height_mm": 20}))
    rma = _set(admin, "statuses", ref["status"]["RMA"], label_template_id=mine["id"])
    wifi = _set(admin, "categories", cats["Wi-Fi"], label_template_id=mine["id"])
    assert rma["label_template_id"] == wifi["label_template_id"] == mine["id"]
    ok(admin.delete(f"/api/label-templates/{mine['id']}"))
    data = ok(admin.get("/api/bootstrap"))
    assert {s["id"]: s for s in data["statuses"]}[rma["id"]]["label_template_id"] is None
    assert {c["id"]: c for c in data["categories"]}[wifi["id"]]["label_template_id"] is None
