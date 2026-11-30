"""Scan rules API: CRUD, order, validation, roles, the bootstrap and the seeded GS1 rule."""

from __future__ import annotations

from .v2util import ok, role_client

GS1_SEED = {
    "name": "Serial number in GS1 codes (AI 21)", "enabled": True, "sort_order": 0, "type_ids": [],
    "outputs": [{"ref": "ident.serial",
                 "from": {"kind": "gs1", "texts": [], "stop": "end", "ai": "21", "key": "", "index": 1,
                          "sep": "auto", "pattern": "", "case": False},
                 "check": {"kind": "any", "text": "", "min": 0, "max": 0},
                 "clean": {"nospace": True, "upper": False, "nosep": False, "mac": ""},
                 "optional": False}],
}


def _sn_rule(**extra):
    return {"name": "Serial number after S/N", "outputs": [
        {"ref": "ident.serial", "from": {"kind": "after", "texts": ["S/N", "SN", "Serial"], "stop": "space"}}], **extra}


def test_fresh_database_has_the_gs1_serial_rule(admin):
    rules = ok(admin.get("/api/scan-rules"))
    assert len(rules) == 1
    assert {k: v for k, v in rules[0].items() if k != "id"} == GS1_SEED
    assert ok(admin.get("/api/bootstrap"))["scan_rules"] == rules


def test_crud_and_order(admin, ref):
    seed = ok(admin.get("/api/scan-rules"))[0]
    a = ok(admin.post("/api/scan-rules", json=_sn_rule()))
    assert a["sort_order"] == 1 and a["enabled"] is True and a["type_ids"] == []
    out = a["outputs"][0]
    assert out["from"] == {"kind": "after", "texts": ["S/N", "SN", "Serial"], "stop": "space", "ai": "", "key": "",
                           "index": 1, "sep": "auto", "pattern": "", "case": False}
    assert out["check"] == {"kind": "any", "text": "", "min": 0, "max": 0}
    assert out["clean"] == {"nospace": True, "upper": False, "nosep": False, "mac": ""} and out["optional"] is False
    device = ref["type"]["Device"]["id"]
    b = ok(admin.post("/api/scan-rules", json={
        "name": "Cisco label", "enabled": False, "type_ids": [device, device, 9999, "x"], "junk": 1,
        "outputs": [
            {"ref": "ident.serial", "from": {"kind": "key", "key": "SN", "other": 1}, "extra": True},
            {"ref": "f.mac", "from": {"kind": "key", "key": "MAC"}, "check": {"kind": "mac"},
             "clean": {"mac": "colon", "nospace": False}, "optional": True},
            {"ref": "ignore", "from": {"kind": "part", "index": -2, "sep": ";"}, "check": {"kind": "alnum", "min": 3, "max": 20}},
            {"ref": "ident.mpn", "from": {"kind": "regex", "pattern": "PN[:=](\\S+)", "case": True}},
        ]}))
    assert b["sort_order"] == 2 and b["enabled"] is False and b["type_ids"] == [device]
    assert "junk" not in b and "extra" not in b["outputs"][0] and "other" not in b["outputs"][0]["from"]
    assert b["outputs"][1]["clean"] == {"nospace": False, "upper": False, "nosep": False, "mac": "colon"}
    assert b["outputs"][1]["optional"] is True and b["outputs"][2]["from"]["index"] == -2
    assert b["outputs"][3]["from"]["case"] is True

    assert [r["id"] for r in ok(admin.get("/api/scan-rules"))] == [seed["id"], a["id"], b["id"]]
    listed = ok(admin.put("/api/scan-rules/order", json={"ids": [b["id"], a["id"], 12345, b["id"]]}))
    assert [r["id"] for r in listed] == [b["id"], a["id"], seed["id"]]
    assert [r["sort_order"] for r in listed] == [0, 1, 2]
    assert [r["id"] for r in ok(admin.get("/api/bootstrap"))["scan_rules"]] == [b["id"], a["id"], seed["id"]]

    # a PUT changes what it sends: the On/Off switch sends only "enabled"
    r = ok(admin.put(f"/api/scan-rules/{a['id']}", json={"enabled": False}))
    assert r["enabled"] is False and r["name"] == a["name"] and r["outputs"] == a["outputs"] and r["sort_order"] == 1
    r = ok(admin.put(f"/api/scan-rules/{a['id']}", json={**a, "name": "S/N text", "type_ids": [device]}))
    assert r["name"] == "S/N text" and r["enabled"] is True and r["type_ids"] == [device]
    assert admin.put("/api/scan-rules/9999", json={"enabled": True}).status_code == 404

    assert ok(admin.delete(f"/api/scan-rules/{a['id']}")) == {"ok": True}
    assert admin.delete(f"/api/scan-rules/{a['id']}").status_code == 404
    assert [r["id"] for r in ok(admin.get("/api/scan-rules"))] == [b["id"], seed["id"]]
    # deleting an item type leaves the rules as they are (an unknown id never matches)
    t = ok(admin.post("/api/item-types", json={"name": "Phone"}))
    c = ok(admin.post("/api/scan-rules", json=_sn_rule(type_ids=[t["id"]])))
    ok(admin.delete(f"/api/item-types/{t['id']}"))
    assert next(r for r in ok(admin.get("/api/scan-rules")) if r["id"] == c["id"])["type_ids"] == [t["id"]]


def test_validation_messages(admin):
    def errors(body):
        r = admin.post("/api/scan-rules", json=body)
        assert r.status_code == 422, r.text
        assert r.json()["detail"]["message"] == "Invalid scan rule"
        return r.json()["detail"]["errors"]

    one = {"ref": "ident.serial"}
    assert errors({"outputs": [one]}) == {"Name": "enter a name"}
    assert errors({"name": "x" * 151, "outputs": [one]}) == {"Name": "at most 150 characters"}
    assert errors({"name": "R"}) == {"Values": "add a value"}
    assert errors({"name": "R", "outputs": [one] * 11}) == {"Values": "at most 10 values"}
    cases = [
        ({"ref": "Serial"}, "choose where to save it"),
        ({"ref": "f.Serial"}, "choose where to save it"),
        ({"ref": "ident." + "a" * 33}, "choose where to save it"),
        ({"ref": "f." + "a" * 65}, "choose where to save it"),
        ({"ref": "ident.serial", "from": {"kind": "nope"}}, "choose where the value is"),
        ({"ref": "ident.serial", "from": {"kind": "gs1"}}, "choose a GS1 element"),
        ({"ref": "ident.serial", "from": {"kind": "gs1", "ai": "2a"}}, "choose a GS1 element"),
        ({"ref": "ident.serial", "from": {"kind": "after", "texts": [" ", ""]}}, "enter the text before the value"),
        ({"ref": "ident.serial", "from": {"kind": "after", "texts": ["a", "b", "c", "d", "e", "f"]}}, "at most 5 texts"),
        ({"ref": "ident.serial", "from": {"kind": "after", "texts": ["x" * 41]}}, "texts are at most 40 characters"),
        ({"ref": "ident.serial", "from": {"kind": "after", "texts": ["SN"], "stop": "tab"}}, "choose where the value ends"),
        ({"ref": "ident.serial", "from": {"kind": "key"}}, "enter the name of the value"),
        ({"ref": "ident.serial", "from": {"kind": "part", "index": 0}},
         "choose a part from 1 to 20, counted from the start or the end"),
        ({"ref": "ident.serial", "from": {"kind": "part", "index": 21}},
         "choose a part from 1 to 20, counted from the start or the end"),
        ({"ref": "ident.serial", "from": {"kind": "part", "index": "two"}}, "choose a part"),
        ({"ref": "ident.serial", "from": {"kind": "part", "sep": ":"}}, "choose a separator"),
        ({"ref": "ident.serial", "from": {"kind": "regex"}}, "enter a pattern"),
        ({"ref": "ident.serial", "from": {"kind": "regex", "pattern": "a" * 201}}, "patterns are at most 200 characters"),
        ({"ref": "ident.serial", "check": {"kind": "uuid"}}, "choose what it must look like"),
        ({"ref": "ident.serial", "check": {"kind": "prefix"}}, "enter the text it starts with"),
        ({"ref": "ident.serial", "check": {"min": 300}}, "lengths are 0 to 255"),
        ({"ref": "ident.serial", "check": {"min": 5, "max": 3}}, "the longest length is shorter than the shortest"),
        ({"ref": "ident.serial", "clean": {"mac": "dash"}}, "choose a MAC format"),
        ("not an object", "invalid value"),
    ]
    for output, message in cases:
        assert errors({"name": "R", "outputs": [one, output]}) == {"Value 2": message}, output
    # the first problem of every value is named
    assert errors({"name": "", "outputs": [{"ref": "x"}, one, {"ref": "ident.serial", "from": {"kind": "gs1"}}]}) == {
        "Name": "enter a name", "Value 1": "choose where to save it", "Value 3": "choose a GS1 element"}
    # max 0 = no bound; check length 0..255 and prefix with text are fine
    ok(admin.post("/api/scan-rules", json={"name": "R", "outputs": [
        {"ref": "ident.serial", "check": {"kind": "prefix", "text": "FOC", "min": 5, "max": 0}}]}))


def test_roles(app, admin):
    rule = ok(admin.get("/api/scan-rules"))[0]
    viewer = role_client(app, admin, "viewer1", "viewer")
    editor = role_client(app, admin, "editor1", "editor")
    for c in (viewer, editor):
        assert [r["id"] for r in ok(c.get("/api/scan-rules"))] == [rule["id"]]
        assert ok(c.get("/api/bootstrap"))["scan_rules"][0]["id"] == rule["id"]
        assert c.post("/api/scan-rules", json=_sn_rule()).status_code == 403
        assert c.put(f"/api/scan-rules/{rule['id']}", json={"enabled": False}).status_code == 403
        assert c.put("/api/scan-rules/order", json={"ids": [rule["id"]]}).status_code == 403
        assert c.delete(f"/api/scan-rules/{rule['id']}").status_code == 403
    assert ok(admin.get("/api/scan-rules"))[0]["enabled"] is True


def test_no_seed_rule_when_the_database_is_not_empty(make_app):
    """seed.py runs on empty databases only: a database with data (an upgraded install) gets no rule."""
    from fastapi.testclient import TestClient

    from app.models import ScanRule

    app = make_app()
    with app.state.SessionLocal() as db:
        db.query(ScanRule).delete()
        db.commit()
    app2 = make_app()  # the next start of the same data dir: not empty, nothing is seeded again
    with TestClient(app2) as c:
        from .conftest import login_admin

        login_admin(c, app2)
        assert ok(c.get("/api/scan-rules")) == []
        assert ok(c.get("/api/bootstrap"))["scan_rules"] == []
