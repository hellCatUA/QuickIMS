"""Automatic names on the server (design F1): create, Auto-name on one item and in bulk, receive ops,
the importer."""

from __future__ import annotations

import uuid

import pytest

from .v2util import ok, post_ops, put_type, role_client

SHORT_SERIAL = '{{category.short|after:"-"}}{{ident.serial|required}}'
ASKED = '{{input.prefix|after:"-"}}{{ident.serial|required}}'


@pytest.fixture
def device(ref):
    return ref["type"]["Device"]


def _new(admin, device, serial=None, **extra):
    attrs = {"manufacturer": "Ubiquiti", "model": "U6-Lite"}
    if serial is not None:
        attrs["serial"] = serial
    body = {"item_type_id": device["id"], "attributes": attrs}
    body.update(extra)
    return ok(admin.post("/api/items", json=body))


def _history(admin, item_id):
    return ok(admin.get("/api/history", params={"entity_type": "item", "entity_id": item_id}))


def _event(admin, item_id, action):
    return next(h for h in _history(admin, item_id) if h["action"] == action)


def test_the_seeded_rule_still_names_manufacturer_and_model(admin, device):
    assert device["name_template"] == "{{f.manufacturer}} {{f.model}}"
    assert _new(admin, device, "SN-SEED")["name"] == "Ubiquiti U6-Lite"
    # whitespace collapses in new names; the type name when the rule renders empty
    item = ok(admin.post("/api/items", json={"item_type_id": device["id"], "attributes": {"manufacturer": "  Ubiquiti ",
                                                                                          "model": ""}}))
    assert item["name"] == "Ubiquiti"
    item = ok(admin.post("/api/items", json={"item_type_id": device["id"], "attributes": {}}))
    assert item["name"] == "Device"


def test_ident_serial_reads_the_field_mirror_and_the_identifier(admin, device):
    put_type(admin, device, name_template="{{ident.serial}}")
    assert _new(admin, device, "SN-FIELD-1")["name"] == "SN-FIELD-1"  # was empty before v2
    item = ok(admin.post("/api/items", json={"item_type_id": device["id"], "attributes": {"manufacturer": "Ubiquiti"},
                                              "identifiers": [{"kind": "serial", "value": "SN-IDENT-1"}]}))
    assert item["name"] == "SN-IDENT-1"
    # both: the given identifier comes first (stored first), as a label reads it
    item = ok(admin.post("/api/items", json={"item_type_id": device["id"], "attributes": {"serial": "SN-F"},
                                              "identifiers": [{"kind": "serial", "value": "SN-I"}]}))
    assert item["name"] == "SN-I"
    put_type(admin, device, name_template="{{code}} {{ident.mac}}")
    item = ok(admin.post("/api/items", json={"item_type_id": device["id"], "code": "QN-CODE-1",
                                              "attributes": {"mac": "00:11:22:aa:bb:cc"}}))
    assert item["name"] == "QN-CODE-1 00:11:22:aa:bb:cc"


def test_category_short_name_prefix(admin, device):
    put_type(admin, device, name_template=SHORT_SERIAL)
    equipment = next(c for c in ok(admin.get("/api/categories")) if c["name"] == "Equipment")
    assert _new(admin, device, "SN-A0")["name"] == "SN-A0"  # no short name: no prefix, no long name
    ok(admin.put(f"/api/categories/{equipment['id']}", json={**equipment, "short_name": "AP"}))
    assert _new(admin, device, "SN-A1")["name"] == "AP-SN-A1"  # A-2 (the type's category)
    wifi = ok(admin.post("/api/categories", json={"name": "Wi-Fi", "parent_id": equipment["id"]}))
    assert _new(admin, device, "SN-A5", category_id=wifi["id"])["name"] == "AP-SN-A5"  # inherited
    sw = ok(admin.post("/api/categories", json={"name": "Switches", "parent_id": equipment["id"], "short_name": "SW"}))
    assert _new(admin, device, "SN-A6", category_id=sw["id"])["name"] == "SW-SN-A6"
    # the required serial is missing: the type name (A-6)
    assert _new(admin, device)["name"] == "Device"
    # the category's name (A-72)
    put_type(admin, device, name_template='{{category.name|after:"-"}}{{ident.serial|required}}')
    assert _new(admin, device, "SN-A0B", category_id=wifi["id"])["name"] == "Wi-Fi-SN-A0B"


def test_prefix_from_a_field_and_from_fixed_text(admin, device):
    fields = device["fields"] + [{"key": "site", "label": "Site", "type": "text"}]
    t = put_type(admin, device, fields=fields, name_template='{{f.site|after:"-"}}{{ident.serial|required}}')
    assert _new(admin, t, "SN-A2", attributes={"site": "WH1", "serial": "SN-A2"})["name"] == "WH1-SN-A2"  # A-3
    assert _new(admin, t, "SN-A2B")["name"] == "SN-A2B"
    t = put_type(admin, t, name_template="WH1-{{ident.serial|required}}")
    assert _new(admin, t, "SN-A3")["name"] == "WH1-SN-A3"  # A-4
    t = put_type(admin, t, name_template='{{f.site|or:"WH1"|after:"-"}}{{ident.serial|upper}}')
    assert _new(admin, t, "sn-a4")["name"] == "WH1-SN-A4"
    # a literal separator in a stored template is kept (legacy behavior)
    t = put_type(admin, t, name_template="{{f.site}}-{{ident.serial}}")
    assert _new(admin, t, "SN-A7")["name"] == "-SN-A7"


def test_asked_values_at_creation(admin, device):
    put_type(admin, device, name_template=ASKED, naming={"inputs": [{"key": "prefix", "label": "Name prefix"}]})
    item = _new(admin, device, "SN-B1", name_input={"prefix": " LOT7 ", "Bad": "x", "other": "kept"})
    assert item["name"] == "LOT7-SN-B1"
    created = _event(admin, item["id"], "created")
    assert created["data"]["name_input"] == {"prefix": "LOT7", "other": "kept"}
    assert item["name_input"] == {"prefix": "LOT7", "other": "kept"}
    detail = ok(admin.get(f"/api/items/{item['id']}"))
    assert detail["name_input"] == {"prefix": "LOT7", "other": "kept"}
    # missing -> empty; a long value is cut to 100 characters
    assert _new(admin, device, "SN-B2")["name"] == "SN-B2"
    assert "name_input" not in _event(admin, _new(admin, device, "SN-B3")["id"], "created")["data"]
    long = _new(admin, device, "SN-B4", name_input={"prefix": "L" * 150})
    assert long["name"] == "L" * 100 + "-SN-B4"
    # at most 10 keys
    many = _new(admin, device, "SN-B5", name_input={f"k{i}": str(i) for i in range(15)} | {"prefix": "P"})
    assert len(ok(admin.get(f"/api/items/{many['id']}"))["name_input"]) == 10 and many["name"] == "SN-B5"
    # a typed name wins
    assert _new(admin, device, "SN-B6", name="My AP", name_input={"prefix": "LOT7"})["name"] == "My AP"


def test_names_are_cut_to_255_characters(admin, device):
    put_type(admin, device, name_template="{{f.manufacturer}} {{f.model}} {{f.manufacturer}}")
    item = ok(admin.post("/api/items", json={"item_type_id": device["id"],
                                              "attributes": {"manufacturer": "M" * 200, "model": "X"}}))
    assert len(item["name"]) == 255 and item["name"].startswith("M" * 200 + " X ")


def test_auto_name_on_an_existing_item(admin, device):
    item = _new(admin, device, "SN-C1")
    assert item["name"] == "Ubiquiti U6-Lite"
    t = put_type(admin, device, name_template=ASKED, naming={"inputs": [{"key": "prefix", "label": "Name prefix"}]})
    r = ok(admin.patch(f"/api/items/{item['id']}", json={"auto_name": True, "name": "ignored"}))
    assert r["name"] == "SN-C1"  # no recorded values
    upd = _event(admin, item["id"], "updated")
    assert upd["data"]["changes"]["name"] == ["Ubiquiti U6-Lite", "SN-C1"] and "name_input" not in upd["data"]
    # new values are recorded in the same updated event and win the next time
    r = ok(admin.patch(f"/api/items/{item['id']}", json={"auto_name": True, "name_input": {"prefix": "LOT9"},
                                                         "notes": "relabelled"}))
    assert r["name"] == "LOT9-SN-C1" and r["notes"] == "relabelled" and r["name_input"] == {"prefix": "LOT9"}
    upd = _event(admin, item["id"], "updated")
    assert upd["data"]["changes"]["name"] == ["SN-C1", "LOT9-SN-C1"] and upd["data"]["name_input"] == {"prefix": "LOT9"}
    assert "notes" in upd["data"]["changes"]
    ok(admin.patch(f"/api/items/{item['id']}", json={"name": "Typed"}))
    assert ok(admin.patch(f"/api/items/{item['id']}", json={"auto_name": True}))["name"] == "LOT9-SN-C1"
    # the name is rendered after the other changes of the same PATCH
    r = ok(admin.patch(f"/api/items/{item['id']}", json={"auto_name": True,
                                                         "attributes": {**r["attributes"], "serial": "SN-C2"}}))
    assert r["name"] == "LOT9-SN-C2"
    # an explicit empty value clears it
    r = ok(admin.patch(f"/api/items/{item['id']}", json={"auto_name": True, "name_input": {"prefix": ""}}))
    assert r["name"] == "SN-C2" and ok(admin.get(f"/api/items/{item['id']}"))["name_input"] == {"prefix": ""}
    # no new values ({}): the newest recorded ones are used and nothing is recorded again
    r = ok(admin.patch(f"/api/items/{item['id']}", json={"auto_name": True, "name_input": {}, "notes": "again"}))
    upd = _event(admin, item["id"], "updated")
    assert r["name"] == "SN-C2" and upd["data"]["changes"] == {"notes": ["relabelled", "again"]}
    assert "name_input" not in upd["data"]
    # nothing to rename: no event
    before = len(_history(admin, item["id"]))
    ok(admin.patch(f"/api/items/{item['id']}", json={"auto_name": True}))
    assert len(_history(admin, item["id"])) == before
    # a type without a rule
    put_type(admin, t, name_template="")
    r = admin.patch(f"/api/items/{item['id']}", json={"auto_name": True})
    assert r.status_code == 422 and r.json()["detail"] == "This type has no automatic name"


def test_auto_name_needs_an_editor(app, admin, device):
    item = _new(admin, device, "SN-D1")
    viewer = role_client(app, admin, "viewer9", "viewer")
    assert viewer.patch(f"/api/items/{item['id']}", json={"auto_name": True}).status_code == 403
    assert viewer.post("/api/items/bulk", json={"ids": [item["id"]], "action": "auto_name", "dry_run": True}).status_code == 403
    editor = role_client(app, admin, "editor9", "editor")
    put_type(admin, device, name_template="{{ident.serial}}")
    assert ok(editor.patch(f"/api/items/{item['id']}", json={"auto_name": True}))["name"] == "SN-D1"


def test_bulk_auto_name_dry_run_and_commit(admin, ref, device):
    put_type(admin, device, name_template=ASKED, naming={"inputs": [{"key": "prefix", "label": "Name prefix"}]})
    a = _new(admin, device, "SN-E1", name_input={"prefix": "LOT1"})
    b = _new(admin, device, "SN-E2")
    c = _new(admin, device, "SN-E3", name="Typed name")
    same = _new(admin, device, "SN-E4", name_input={"prefix": "LOT4"})
    cons = ok(admin.post("/api/items", json={"item_type_id": ref["type"]["Consumable"]["id"], "quantity": 5}))
    ok(admin.patch(f"/api/items/{a['id']}", json={"name": "Old A"}))
    ids = [a["id"], b["id"], c["id"], same["id"], cons["id"], 999999, a["id"]]

    dry = ok(admin.post("/api/items/bulk", json={"ids": ids, "action": "auto_name", "dry_run": True}))
    assert dry["done"] == 0 and dry["unchanged"] == 0 and dry["errors"] == [] and dry["rolled_back"] is False
    assert dry["preview"] == [
        {"id": a["id"], "code": a["code"], "old": "Old A", "new": "LOT1-SN-E1", "rule": True},
        {"id": b["id"], "code": b["code"], "old": "SN-E2", "new": "SN-E2", "rule": True},
        {"id": c["id"], "code": c["code"], "old": "Typed name", "new": "SN-E3", "rule": True},
        {"id": same["id"], "code": same["code"], "old": "LOT4-SN-E4", "new": "LOT4-SN-E4", "rule": True},
        {"id": cons["id"], "code": cons["code"], "old": "Consumable", "new": "Consumable", "rule": False},
    ]
    assert ok(admin.get(f"/api/items/{a['id']}"))["name"] == "Old A"  # nothing written
    # a value given in bulk replaces each item's own; an empty one keeps it
    dry = ok(admin.post("/api/items/bulk", json={"ids": [a["id"], b["id"]], "action": "auto_name", "dry_run": True,
                                                 "name_input": {"prefix": "NEW"}}))
    assert [p["new"] for p in dry["preview"]] == ["NEW-SN-E1", "NEW-SN-E2"]

    res = ok(admin.post("/api/items/bulk", json={"ids": ids, "action": "auto_name", "name_input": {"prefix": ""}}))
    assert res == {"done": 2, "unchanged": 3, "errors": [], "rolled_back": False}
    names = {i: ok(admin.get(f"/api/items/{i}"))["name"] for i in (a["id"], b["id"], c["id"], same["id"], cons["id"])}
    assert names == {a["id"]: "LOT1-SN-E1", b["id"]: "SN-E2", c["id"]: "SN-E3", same["id"]: "LOT4-SN-E4",
                     cons["id"]: "Consumable"}
    res = ok(admin.post("/api/items/bulk", json={"ids": [a["id"], b["id"]], "action": "auto_name",
                                                 "name_input": {"prefix": "NEW"}}))
    assert res["done"] == 2
    assert _event(admin, b["id"], "updated")["data"]["name_input"] == {"prefix": "NEW"}
    assert ok(admin.get(f"/api/items/{b['id']}"))["name"] == "NEW-SN-E2"


def test_receive_op_names_its_item_and_replays_idempotently(admin, ref, device):
    put_type(admin, device, name_template=ASKED, naming={"inputs": [{"key": "prefix", "label": "Name prefix"}]})
    wf = ref["workflow"]["Receive"]
    op_id = str(uuid.uuid4())
    payload = {"workflow_id": wf["id"], "item_type_id": device["id"], "code": None, "name": None,
               "name_input": {"prefix": "LOT7"}, "attributes": {"manufacturer": "Ubiquiti", "serial": "SN-F1"}}
    res = post_ops(admin, (op_id, "receive", payload))[0]
    assert res["status"] == "applied", res
    item = res["result"]["item"]
    assert item["name"] == "LOT7-SN-F1"
    assert _event(admin, item["id"], "created")["data"]["name_input"] == {"prefix": "LOT7"}
    again = post_ops(admin, (op_id, "receive", payload))[0]
    assert again["status"] == "duplicate" and again["result"]["item"]["id"] == item["id"]
    assert ok(admin.get("/api/items", params={"q": "SN-F1"}))["total"] == 1
    # an op in the shape of earlier versions (no name_input, name "") still applies, with the rule
    old = {"workflow_id": wf["id"], "item_type_id": device["id"], "name": "", "attributes": {"serial": "SN-F2"},
           "identifiers": [], "merge": False}
    res = post_ops(admin, ("receive", old))[0]
    assert res["status"] == "applied" and res["result"]["item"]["name"] == "SN-F2"
    # the name is rendered on the server when the op arrives: the server's code, the op's date
    put_type(admin, device, name_template="{{code}} {{date}}")
    res = post_ops(admin, ("receive", {"item_type_id": device["id"], "code": "QN-REC-1", "attributes": {}}))[0]
    assert res["result"]["item"]["name"] == "QN-REC-1 2026-11-30"


def test_the_importer_still_names_items(admin, ref):
    csv_text = "Type;Serial number\nDevice;SN-IMPORT-1\n".encode()
    prev = ok(admin.post("/api/admin/import/preview", files={"file": ("items.csv", csv_text, "text/csv")}))
    put_type(admin, ref["type"]["Device"], name_template="IMP-{{ident.serial|required}}")
    real = ok(admin.post("/api/admin/import/run", json={"token": prev["token"], "mapping": prev["mapping"],
                                                        "options": {}, "dry_run": False}))
    assert real["committed"] is True and real["created"] == 1
    found = ok(admin.get("/api/lookup", params={"code": "SN-IMPORT-1"}))["matches"][0]["item"]
    assert found["name"] == "IMP-SN-IMPORT-1"
