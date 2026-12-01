"""POST /api/lookup/batch: many scanned values at once (Quick scan checks its rows with it)."""

from __future__ import annotations

from app.models import CodeReservation

from .v2util import ok, role_client


def _reserve(app, admin, n=1) -> list[str]:
    r = admin.post("/api/labels/blank", json={"count": n, "format": "zpl"})
    assert r.status_code == 200, r.text
    with app.state.SessionLocal() as db:
        return [c.code for c in db.query(CodeReservation).filter(CodeReservation.batch == r.headers["x-batch"])]


def test_items_locations_types_and_reserved_codes(app, admin, ref):
    device = ref["type"]["Device"]
    shelf = ok(admin.post("/api/locations", json={"name": "Shelf A-3", "location_type_id": ref["ltype"]["Shelf"]["id"]}))
    item = ok(admin.post("/api/items", json={"item_type_id": device["id"], "location_id": shelf["id"], "attributes": {
        "manufacturer": "Ubiquiti", "model": "U6-Lite", "serial": "2236K0012345", "mac": "00:11:22:AA:BB:CC"},
        "identifiers": [{"kind": "tracking", "value": "1Z999AA10123456784"}]}))
    ok(admin.post(f"/api/item-types/{device['id']}/identifiers", json={"kind": "gtin", "value": "0036000291452"}))
    code = _reserve(app, admin)[0]
    asked = [item["code"].lower(), "]C02236K0012345", "001122aabbcc", "1Z999AA10123456784", shelf["code"],
             "036000291452", code, "NOT-THERE-42", "(01)00036000291452(21)2236K0012345"]
    res = ok(admin.post("/api/lookup/batch", json={"codes": asked}))["results"]
    assert list(res) == asked
    me = {"id": item["id"], "code": item["code"], "name": item["name"]}
    assert res[item["code"].lower()] == {"items": [{**me, "kind": "code"}], "location": None, "item_type": None,
                                         "reserved": False}
    assert res["]C02236K0012345"]["items"] == [{**me, "kind": "serial"}]
    assert res["001122aabbcc"]["items"] == [{**me, "kind": "mac"}]
    assert res["1Z999AA10123456784"]["items"] == [{**me, "kind": "tracking"}]
    assert res[shelf["code"]] == {"items": [], "location": {"id": shelf["id"], "code": shelf["code"], "name": "Shelf A-3",
                                                            "path": "Shelf A-3"}, "item_type": None, "reserved": False}
    assert res["036000291452"]["item_type"]["id"] == device["id"] and res["036000291452"]["items"] == []
    assert res["036000291452"]["item_type"]["tracking"] == "unit"
    assert res[code] == {"items": [], "location": None, "item_type": None, "reserved": True}
    assert res["NOT-THERE-42"] == {"items": [], "location": None, "item_type": None, "reserved": False}
    gs1 = res["(01)00036000291452(21)2236K0012345"]
    assert gs1["items"] == [{**me, "kind": "serial"}] and gs1["item_type"]["id"] == device["id"]


def test_archived_items_are_left_out_and_limits(app, admin, ref):
    device = ref["type"]["Device"]
    item = ok(admin.post("/api/items", json={"item_type_id": device["id"], "attributes": {"serial": "SN-ARCH-1"}}))
    ok(admin.patch(f"/api/items/{item['id']}", json={"is_archived": True}))
    res = ok(admin.post("/api/lookup/batch", json={"codes": ["SN-ARCH-1", item["code"], "SN-ARCH-1"]}))["results"]
    assert res == {"SN-ARCH-1": {"items": [], "location": None, "item_type": None, "reserved": False},
                   item["code"]: {"items": [], "location": None, "item_type": None, "reserved": False}}
    assert admin.post("/api/lookup/batch", json={"codes": []}).status_code == 422
    assert admin.post("/api/lookup/batch", json={"codes": [f"C{i}" for i in range(201)]}).status_code == 422
    assert len(ok(admin.post("/api/lookup/batch", json={"codes": [f"C{i}" for i in range(200)]}))["results"]) == 200
    # two items with the same serial: both are listed
    a = ok(admin.post("/api/items", json={"item_type_id": device["id"], "attributes": {"serial": "SN-TWO"}}))
    b = ok(admin.post("/api/items", json={"item_type_id": device["id"], "attributes": {"serial": "SN-TWO"}}))
    res = ok(admin.post("/api/lookup/batch", json={"codes": ["sn-two"]}))["results"]["sn-two"]
    assert [i["id"] for i in res["items"]] == [a["id"], b["id"]]


def test_viewers_can_check(app, admin):
    viewer = role_client(app, admin, "viewer-lb", "viewer")
    assert ok(viewer.post("/api/lookup/batch", json={"codes": ["X"]}))["results"]["X"]["items"] == []
