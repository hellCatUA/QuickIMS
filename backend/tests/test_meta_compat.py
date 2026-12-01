"""Statuses, categories and item types: the v2 keys, and old clients that do not send them.

A PUT from a tab or a cached app of an earlier version carries none of the new keys; they must keep
their stored values ("absent = unchanged"), while an explicit null clears them.
"""

from __future__ import annotations

from .v2util import ok, put_type, role_client


def _templates(admin) -> dict:
    return {t["name"]: t for t in admin.get("/api/label-templates").json()}


# ---- statuses ---------------------------------------------------------------------------------------------

def test_status_template_link_survives_a_put_without_it(admin, ref):
    rma = ref["status"]["RMA"]
    assert rma["label_template_id"] is None
    tpl = _templates(admin)["Item 32x40 - 40 mm roll"]
    s = ok(admin.put(f"/api/statuses/{rma['id']}", json={**rma, "label_template_id": tpl["id"]}))
    assert s["label_template_id"] == tpl["id"]
    old_body = {k: v for k, v in s.items() if k not in ("id", "label_template_id")}
    s = ok(admin.put(f"/api/statuses/{rma['id']}", json={**old_body, "description": "Back to the vendor"}))
    assert s["label_template_id"] == tpl["id"] and s["description"] == "Back to the vendor"
    assert {x["id"]: x for x in admin.get("/api/bootstrap").json()["statuses"]}[rma["id"]]["label_template_id"] == tpl["id"]
    s = ok(admin.put(f"/api/statuses/{rma['id']}", json={**old_body, "label_template_id": None}))
    assert s["label_template_id"] is None
    # a POST applies the defaults
    new = ok(admin.post("/api/statuses", json={"name": "Lent"}))
    assert new["label_template_id"] is None


def test_status_and_category_templates_must_print_items(admin, ref):
    tpls = _templates(admin)
    rma = ref["status"]["RMA"]
    r = admin.put(f"/api/statuses/{rma['id']}", json={**rma, "label_template_id": tpls["Location 50x25"]["id"]})
    assert r.status_code == 400 and r.json()["detail"] == "Choose a template for items"
    r = admin.put(f"/api/statuses/{rma['id']}", json={**rma, "label_template_id": 99999})
    assert r.status_code == 400 and r.json()["detail"] == "Label template not found"
    ok(admin.put(f"/api/statuses/{rma['id']}", json={**rma, "label_template_id": tpls["Small 30x20"]["id"]}))  # any
    cat = ok(admin.post("/api/categories", json={"name": "Switches"}))
    r = admin.put(f"/api/categories/{cat['id']}", json={**cat, "label_template_id": tpls["Blank QR 50x25"]["id"]})
    assert r.status_code == 400 and r.json()["detail"] == "Choose a template for items"
    r = admin.post("/api/categories", json={"name": "X", "label_template_id": tpls["Location 50x25"]["id"]})
    assert r.status_code == 400


def test_an_unchanged_link_is_not_checked_again(app, admin, ref):
    """A template whose target changed after it was linked must not block an unrelated edit (the
    Statuses page saves every status again when reordering)."""
    tpl = ok(admin.post("/api/label-templates", json={"name": "Mine", "target": "item", "width_mm": 32, "height_mm": 20}))
    rma = ref["status"]["RMA"]
    s = ok(admin.put(f"/api/statuses/{rma['id']}", json={**rma, "label_template_id": tpl["id"]}))
    ok(admin.put(f"/api/label-templates/{tpl['id']}", json={**tpl, "target": "location"}))
    s = ok(admin.put(f"/api/statuses/{rma['id']}", json={**s, "sort_order": 9}))
    assert s["sort_order"] == 9 and s["label_template_id"] == tpl["id"]


# ---- categories -------------------------------------------------------------------------------------------

def test_category_short_name_and_template_survive_a_put_without_them(admin):
    tpl = _templates(admin)["Item 32x20 - 40 mm roll"]
    net = ok(admin.post("/api/categories", json={"name": "Network", "short_name": " NET ", "label_template_id": tpl["id"]}))
    assert net["short_name"] == "NET" and net["label_template_id"] == tpl["id"]
    wifi = ok(admin.post("/api/categories", json={"name": "Wi-Fi", "parent_id": net["id"]}))
    assert wifi["short_name"] == "" and wifi["label_template_id"] is None
    old_body = {"name": "Network", "parent_id": None, "description": "All network gear", "color": "", "icon": "",
                "fields": [], "sort_order": 0}
    c = ok(admin.put(f"/api/categories/{net['id']}", json=old_body))
    assert (c["short_name"], c["label_template_id"], c["description"]) == ("NET", tpl["id"], "All network gear")
    c = ok(admin.put(f"/api/categories/{net['id']}", json={**old_body, "short_name": "", "label_template_id": None}))
    assert c["short_name"] == "" and c["label_template_id"] is None
    c = ok(admin.put(f"/api/categories/{net['id']}", json={**old_body, "short_name": None}))
    assert c["short_name"] == ""
    listed = {x["id"]: x for x in admin.get("/api/categories").json()}
    assert listed[wifi["id"]]["short_name"] == "" and "label_template_id" in listed[wifi["id"]]


def test_short_name_validation(admin):
    for bad in ("A{B", "A}", "A|B", "A\nB", "A\rB", "A\u2028B"):
        r = admin.post("/api/categories", json={"name": "X", "short_name": bad})
        assert r.status_code == 400 and r.json()["detail"] == "Short name: braces, | and line breaks are not allowed", bad
    r = admin.post("/api/categories", json={"name": "X", "short_name": "A" * 17})
    assert r.status_code == 400 and r.json()["detail"] == "Short name: at most 16 characters"
    for good in ("AP", "Точка", "SW-1 / 2", "A" * 16, " AP\t"):
        c = ok(admin.post("/api/categories", json={"name": "X", "short_name": good}))
        assert c["short_name"] == good.strip()


# ---- item types -------------------------------------------------------------------------------------------

def test_item_type_naming_survives_a_put_without_it(admin, ref):
    t = ref["type"]["Device"]
    assert t["naming"] == {"inputs": []}
    t = put_type(admin, t, name_template='{{input.prefix|after:"-"}}{{ident.serial|required}}',
                 naming={"inputs": [{"key": "prefix", "label": "Name prefix"}]})
    assert t["naming"] == {"inputs": [{"key": "prefix", "label": "Name prefix"}]}
    old_body = {k: v for k, v in t.items() if k not in ("naming", "identifiers", "id")}
    t = put_type(admin, {"id": t["id"], **old_body}, description="Access points and switches")
    assert t["naming"] == {"inputs": [{"key": "prefix", "label": "Name prefix"}]}
    assert t["description"] == "Access points and switches"
    t = put_type(admin, t, naming=None)
    assert t["naming"] == {"inputs": []}


def test_naming_keeps_only_the_inputs_the_template_asks_for(admin, ref):
    t = ref["type"]["Device"]
    t = put_type(admin, t, name_template="{{input.prefix}}{{input.lot|before:\"-\"}}{{ident.serial}}", naming={"inputs": [
        {"key": "prefix", "label": "Name prefix"}, {"key": "prefix", "label": "again"}, {"key": "Bad Key", "label": "x"},
        {"key": "unused", "label": "Not in the template"}, {"key": "lot", "label": "L" * 80}, "junk"]})
    assert t["naming"] == {"inputs": [{"key": "prefix", "label": "Name prefix"}, {"key": "lot", "label": "L" * 60}]}
    # turning the rule off drops every question; a PUT without naming then has none to keep
    t = put_type(admin, t, name_template="")
    assert t["naming"] == {"inputs": []}


def test_invalid_automatic_names_are_refused(admin, ref):
    t = ref["type"]["Device"]

    def put(template):
        return admin.put(f"/api/item-types/{t['id']}", json={**t, "name_template": template})

    r = put("{{f.serial|upr}}")
    assert r.status_code == 422
    assert r.json()["detail"] == {"message": "Invalid automatic name",
                                  "errors": {"name_template": "Unknown filter “upr” in {{f.serial|upr}}"}}
    r = put("{{input.Prefix}}-{{ident.serial}}")
    assert r.status_code == 422
    assert r.json()["detail"]["errors"]["name_template"] == "Use a-z, 0-9 and _ after “input.” in {{input.Prefix}}"
    r = put("{{input.a}}{{input.b}}{{input.c}}{{input.d}}")
    assert r.json()["detail"]["errors"]["name_template"] == "At most 3 values can be asked when scanning"
    r = admin.post("/api/item-types", json={"name": "Bad", "name_template": "{{f.a|before:x}}"})
    assert r.status_code == 422 and "before:" in r.json()["detail"]["errors"]["name_template"]
    assert put("x" * 256).status_code == 422  # the existing length limit
    # three asked values and a path-only token that does not parse as a filter are fine
    ok(put("{{input.a}}{{input.b}}{{input.c}} {{ not a token }}"))


def test_a_stored_template_that_does_not_parse_does_not_block_other_edits(app, admin, ref):
    """Before v2 "{{f.serial|upr}}" was literal text; such a stored rule must not make every save fail."""
    from app.models import ItemType

    t = ref["type"]["Device"]
    with app.state.SessionLocal() as db:
        db.get(ItemType, t["id"]).name_template = "{{f.serial|upr}}"
        db.commit()
    t = next(x for x in ok(admin.get("/api/item-types")) if x["id"] == t["id"])
    t2 = put_type(admin, t, description="still saves")
    assert t2["name_template"] == "{{f.serial|upr}}" and t2["description"] == "still saves"


def test_unique_field_flag_is_kept_only_when_on(admin, ref):
    t = ref["type"]["Device"]
    fields = [dict(f) for f in t["fields"]]
    fields[2]["unique"] = True
    fields[3]["unique"] = False
    t2 = put_type(admin, t, fields=fields)
    by_key = {f["key"]: f for f in t2["fields"]}
    assert by_key["serial"]["unique"] is True and "unique" not in by_key["mac"] and "unique" not in by_key["model"]
    cat = ok(admin.post("/api/categories", json={"name": "Phones", "fields": [
        {"key": "imei2", "label": "Second IMEI", "type": "code", "unique": True}]}))
    assert cat["fields"][0]["unique"] is True and cat["fields"][0]["lookup"] is True


def test_editors_cannot_change_reference_data(app, admin, ref):
    editor = role_client(app, admin, "ed1", "editor")
    rma = ref["status"]["RMA"]
    assert editor.put(f"/api/statuses/{rma['id']}", json={**rma, "label_template_id": None}).status_code == 403
    assert editor.post("/api/categories", json={"name": "X", "short_name": "X"}).status_code == 403
    t = ref["type"]["Device"]
    assert editor.put(f"/api/item-types/{t['id']}", json={**t, "naming": None}).status_code == 403
    # but read the new keys
    data = editor.get("/api/bootstrap").json()
    assert "label_template_id" in data["statuses"][0] and data["item_types"][0]["naming"] == {"inputs": []}
    assert all("short_name" in c for c in data["categories"])
