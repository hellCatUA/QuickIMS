from __future__ import annotations

import uuid


def _loc(admin, name, ltype, parent=None):
    r = admin.post("/api/locations", json={"name": name, "location_type_id": ltype["id"], "parent_id": parent})
    assert r.status_code == 200, r.text
    return r.json()


def _device(admin, ref, serial, **extra):
    body = {"item_type_id": ref["type"]["Device"]["id"],
            "attributes": {"manufacturer": "Ubiquiti", "model": "U6-Lite", "serial": serial, "mac": "aa:bb:cc:dd:ee:0f"}}
    body.update(extra)
    r = admin.post("/api/items", json=body)
    assert r.status_code == 200, r.text
    return r.json()


def _op(admin, op_type, payload):
    op_id = str(uuid.uuid4())
    r = admin.post("/api/ops", json={"ops": [{"id": op_id, "type": op_type, "payload": payload,
                                               "performed_at": "2026-11-27T10:00:00Z"}]})
    assert r.status_code == 200, r.text
    return op_id, r.json()["results"][0]


def test_location_tree_paths_and_move(admin, ref):
    site = _loc(admin, "Warehouse", ref["ltype"]["Site"])
    shelf = _loc(admin, "Shelf A", ref["ltype"]["Shelf"], site["id"])
    box = _loc(admin, "Box 1", ref["ltype"]["Box"], shelf["id"])
    assert box["code"].startswith("BX-") and box["full_path"] == "Warehouse / Shelf A / Box 1"
    other = _loc(admin, "Truck", ref["ltype"]["Site"])
    r = admin.patch(f"/api/locations/{shelf['id']}", json={"parent_id": other["id"]})
    assert r.status_code == 200
    assert admin.get(f"/api/locations/{box['id']}").json()["full_path"] == "Truck / Shelf A / Box 1"
    r = admin.patch(f"/api/locations/{other['id']}", json={"parent_id": box["id"]})
    assert r.status_code == 400  # cannot move into own descendant
    assert admin.delete(f"/api/locations/{other['id']}").status_code == 409


def test_item_create_lookup_and_history(admin, ref):
    shelf = _loc(admin, "Shelf B", ref["ltype"]["Shelf"])
    item = _device(admin, ref, "SN-ABC-123", location_id=shelf["id"])
    assert item["name"] == "Ubiquiti U6-Lite"  # from the type's name template
    assert item["status"]["name"] == "Received" and item["location"]["id"] == shelf["id"]
    kinds = {i["kind"]: i["value"] for i in item["identifiers"]}
    assert kinds["serial"] == "SN-ABC-123" and kinds["mac"] == "aa:bb:cc:dd:ee:0f"

    # our QR (internal code), any case
    m = admin.get("/api/lookup", params={"code": item["code"].lower()}).json()["matches"]
    assert m[0]["entity_type"] == "item" and m[0]["match"] == "internal"
    # native serial, with an AIM symbology prefix from the scanner
    m = admin.get("/api/lookup", params={"code": "]C0SN-ABC-123"}).json()["matches"]
    assert m[0]["id"] == item["id"] and m[0]["identifier_kind"] == "serial"
    # MAC printed without separators
    m = admin.get("/api/lookup", params={"code": "AABBCCDDEE0F"}).json()["matches"]
    assert m and m[0]["id"] == item["id"]
    # location QR
    m = admin.get("/api/lookup", params={"code": shelf["code"]}).json()["matches"]
    assert m[0]["entity_type"] == "location"

    r = admin.patch(f"/api/items/{item['id']}", json={"status_id": ref["status"]["Installed"]["id"], "note": "rack 3"})
    assert r.json()["status"]["name"] == "Installed"
    hist = admin.get("/api/history", params={"entity_type": "item", "entity_id": item["id"]}).json()
    actions = [h["action"] for h in hist]
    assert actions[0] == "status" and "created" in actions
    assert hist[0]["data"]["note"] == "rack 3"


def test_required_custom_field_and_adhoc_fields(admin, ref):
    t = dict(ref["type"]["Device"])
    t["fields"] = t["fields"] + [{"key": "warranty_until", "label": "Warranty until", "type": "date", "required": True}]
    r = admin.put(f"/api/item-types/{t['id']}", json=t)
    assert r.status_code == 200, r.text
    r = admin.post("/api/items", json={"item_type_id": t["id"], "attributes": {"serial": "X1"}})
    assert r.status_code == 422 and "warranty_until" in r.json()["detail"]["errors"]
    r = admin.post("/api/items", json={"item_type_id": t["id"], "attributes": {
        "serial": "X1", "warranty_until": "2027-05-01", "Colour": "black"}})
    assert r.status_code == 200, r.text
    assert r.json()["attributes"]["Colour"] == "black"
    r = admin.post("/api/items", json={"item_type_id": t["id"], "attributes": {"warranty_until": "tomorrow"}})
    assert r.status_code == 422


def test_gtin_on_item_type_and_unknown_codes(admin, ref):
    t = ref["type"]["Device"]
    r = admin.post(f"/api/item-types/{t['id']}/identifiers", json={"kind": "gtin", "value": "0036000291452"})
    assert r.status_code == 200
    # UPC-A form of the same GTIN finds the item type
    m = admin.get("/api/lookup", params={"code": "036000291452"}).json()["matches"]
    assert m[0]["entity_type"] == "item_type" and m[0]["item_type"]["id"] == t["id"]
    res = admin.get("/api/lookup", params={"code": "TOTALLY-UNKNOWN-42"}).json()
    assert res["matches"] == [] and res["reserved_code"] is False


def test_tracking_number_shipping_flow(admin, ref):
    shelf = _loc(admin, "Dispatch", ref["ltype"]["Shelf"])
    item = _device(admin, ref, "SN-SHIP-1", location_id=shelf["id"])
    ship = ref["workflow"]["Ship"]
    _, res = _op(admin, "transition", {
        "workflow_id": ship["id"], "target": {"code": item["code"]}, "status_id": ship["options"]["status_id"],
        "location_mode": "clear", "attributes": {"ship_to": "ACME Corp"},
        "identifiers": [{"kind": "tracking", "value": "1Z5R89390357567127"}],
    })
    assert res["status"] == "applied", res
    assert res["result"]["item"]["status"]["name"] == "Shipped" and res["result"]["item"]["location"] is None
    # scanning the parcel's barcode later finds what was in it, and names the carrier
    out = admin.get("/api/lookup", params={"code": "1Z5R89390357567127"}).json()
    assert out["matches"][0]["id"] == item["id"]
    assert out["tracking"][0]["carrier"] == "ups" and out["tracking"][0]["url"].startswith("https://www.ups.com/")
    # a USPS IMpb label with the 420+ZIP routing prefix
    t = admin.get("/api/tracking/detect", params={"code": "420787459400111206206406260787"}).json()
    assert t[0]["carrier"] == "usps" and t[0]["tracking_number"] == "9400111206206406260787"
    # shipped items are hidden from the default list (closed status) but visible with include_closed
    assert all(i["id"] != item["id"] for i in admin.get("/api/items").json()["items"])
    assert any(i["id"] == item["id"] for i in admin.get("/api/items", params={"include_closed": True}).json()["items"])


def test_ops_are_idempotent_and_resolve_codes(admin, ref):
    shelf = _loc(admin, "Shelf C", ref["ltype"]["Shelf"])
    box = _loc(admin, "Box C1", ref["ltype"]["Box"], shelf["id"])
    item = _device(admin, ref, "SN-MOVE-1", location_id=shelf["id"])
    op_id, res = _op(admin, "move", {"target": {"code": item["code"]}, "location": {"code": box["code"]}})
    assert res["status"] == "applied"
    again = admin.post("/api/ops", json={"ops": [{"id": op_id, "type": "move",
                                                    "payload": {"target": {"code": item["code"]}, "location": {"code": box["code"]}}}]})
    assert again.json()["results"][0]["status"] == "duplicate"
    hist = admin.get("/api/history", params={"entity_type": "item", "entity_id": item["id"]}).json()
    moved = [h for h in hist if h["action"] == "moved"]
    assert len(moved) == 1
    assert moved[0]["occurred_at"].startswith("2026-11-27T10:00:00")  # device time is kept
    # moving a box into another place moves its contents with it
    other = _loc(admin, "Van", ref["ltype"]["Site"])
    _, res = _op(admin, "move", {"target": {"code": box["code"]}, "location": {"code": other["code"]}})
    assert res["status"] == "applied" and res["result"]["entity_type"] == "location"
    assert admin.get(f"/api/items/{item['id']}").json()["location"]["path"] == "Van / Box C1"
    # unknown codes are reported, not fatal
    _, res = _op(admin, "move", {"target": {"code": "NOPE"}, "location": {"code": box["code"]}})
    assert res["status"] == "error" and "Unknown code" in res["error"]


def test_receive_with_preprinted_label(admin, ref):
    r = admin.post("/api/labels/blank", json={"count": 2})
    assert r.status_code == 200 and r.headers["content-type"] == "application/pdf"
    from app.models import CodeReservation
    from sqlalchemy import select

    with admin.app.state.SessionLocal() as db:
        codes = [c.code for c in db.scalars(select(CodeReservation))]
    assert len(codes) == 2
    assert admin.get("/api/lookup", params={"code": codes[0]}).json()["reserved_code"] is True
    shelf = _loc(admin, "Inbound", ref["ltype"]["Shelf"])
    wf = ref["workflow"]["Receive"]
    _, res = _op(admin, "receive", {
        "workflow_id": wf["id"], "item_type_id": ref["type"]["Device"]["id"], "code": codes[0],
        "location": {"code": shelf["code"]}, "attributes": {"serial": "SN-PRE-1"},
        "identifiers": [{"kind": "tracking", "value": "9400111206206406260787"}],
    })
    assert res["status"] == "applied", res
    assert res["result"]["item"]["code"] == codes[0]
    assert admin.get("/api/lookup", params={"code": codes[0]}).json()["matches"][0]["entity_type"] == "item"
    _, res = _op(admin, "receive", {"item_type_id": ref["type"]["Device"]["id"], "code": codes[0]})
    assert res["status"] == "error" and "already used" in res["error"]


def test_consumables_quantity(admin, ref):
    shelf = _loc(admin, "Cables", ref["ltype"]["Shelf"])
    other = _loc(admin, "Van stock", ref["ltype"]["Shelf"])
    cons = ref["type"]["Consumable"]
    _, a = _op(admin, "receive", {"item_type_id": cons["id"], "quantity": 10, "location": {"code": shelf["code"]},
                                   "attributes": {"part_number": "CAT6-2M"}})
    _, b = _op(admin, "receive", {"item_type_id": cons["id"], "quantity": 5, "location": {"code": shelf["code"]},
                                   "attributes": {"part_number": "CAT6-2M"}})
    assert b["result"]["merged"] is True and b["result"]["item"]["quantity"] == 15
    code = a["result"]["item"]["code"]
    _, res = _op(admin, "adjust", {"target": {"code": "CAT6-2M"}, "mode": "remove", "quantity": 4})
    assert res["status"] == "applied", res
    assert res["result"]["item"]["quantity"] == 11
    _, res = _op(admin, "adjust", {"target": {"code": code}, "mode": "remove", "quantity": 50})
    assert res["status"] == "error"
    _, res = _op(admin, "move", {"target": {"code": code}, "location": {"code": other["code"]}, "quantity": 3})
    assert res["status"] == "applied" and res["result"]["item"]["quantity"] == 3
    assert admin.get(f"/api/items/{a['result']['item']['id']}").json()["quantity"] == 8


def test_checkout_checkin(admin, ref):
    item = _device(admin, ref, "SN-LOAN-1")
    _, res = _op(admin, "transition", {"workflow_id": ref["workflow"]["Check out"]["id"], "target": {"code": item["code"]},
                                       "assignee": {"mode": "set", "name": "Taras"}})
    assert res["result"]["item"]["assignee"]["name"] == "Taras"
    assert any(i["id"] == item["id"] for i in admin.get("/api/items", params={"assigned": True}).json()["items"])
    _, res = _op(admin, "transition", {"workflow_id": ref["workflow"]["Check in"]["id"], "target": {"code": item["code"]},
                                       "assignee": {"mode": "clear"}})
    assert res["result"]["item"]["assignee"] is None


def test_audit(admin, ref):
    shelf = _loc(admin, "Audit shelf", ref["ltype"]["Shelf"])
    box = _loc(admin, "Audit box", ref["ltype"]["Box"], shelf["id"])
    elsewhere = _loc(admin, "Elsewhere", ref["ltype"]["Shelf"])
    a = _device(admin, ref, "SN-A1", location_id=shelf["id"])
    b = _device(admin, ref, "SN-A2", location_id=box["id"])
    c = _device(admin, ref, "SN-A3", location_id=elsewhere["id"])
    _, res = _op(admin, "audit", {"location": {"code": shelf["code"]}, "recursive": True,
                                  "codes": [a["code"], "SN-A3", "garbage-code", box["code"]], "move_unexpected": True,
                                  "missing_status_id": ref["status"]["RMA"]["id"]})
    r = res["result"]
    assert [x["item"]["id"] for x in r["found"]] == [a["id"]]
    assert [x["id"] for x in r["missing"]] == [b["id"]]
    assert [x["id"] for x in r["unexpected"]] == [c["id"]] and r["unknown"] == ["garbage-code"]
    assert admin.get(f"/api/items/{c['id']}").json()["location"]["id"] == shelf["id"]
    assert admin.get(f"/api/items/{b['id']}").json()["status"]["name"] == "RMA"


def test_bulk_actions_and_search(admin, ref):
    shelf = _loc(admin, "Bulk shelf", ref["ltype"]["Shelf"])
    ids = [_device(admin, ref, f"SN-BULK-{n}")["id"] for n in range(3)]
    r = admin.post("/api/items/bulk", json={"ids": ids, "action": "move", "location_id": shelf["id"]})
    assert r.json()["done"] == 3
    res = admin.get("/api/items", params={"location_id": shelf["id"]}).json()
    assert res["total"] == 3
    assert admin.get("/api/items", params={"q": "sn-bulk-1"}).json()["total"] == 1
    csv_text = admin.get("/api/items/export.csv").content.decode("utf-8-sig")
    assert "SN-BULK-2" in csv_text and csv_text.splitlines()[0].startswith("code,name,type")


def test_attachments_strip_metadata(admin, ref):
    import io

    from PIL import Image

    item = _device(admin, ref, "SN-PHOTO")
    buf = io.BytesIO()
    Image.new("RGB", (3000, 2000), (200, 30, 30)).save(buf, "JPEG")
    r = admin.post("/api/attachments", data={"entity_type": "item", "entity_id": str(item["id"])},
                   files={"file": ("label.jpeg", buf.getvalue(), "image/jpeg")})
    assert r.status_code == 200, r.text
    att = r.json()
    assert att["is_image"] and att["has_thumb"]
    img = Image.open(io.BytesIO(admin.get(att["url"]).content))
    assert max(img.size) == 2560
    assert admin.get(att["thumb_url"]).headers["content-type"] == "image/jpeg"
    assert admin.delete(f"/api/attachments/{att['id']}").status_code == 200


def test_sync_index_etag(admin, ref):
    _device(admin, ref, "SN-IDX")
    r = admin.get("/api/sync/index")
    body = r.json()
    assert any(row[3] == "serial" and row[0] == "SN-IDX" for row in body["identifiers"])
    assert admin.get("/api/sync/index", headers={"If-None-Match": r.headers["etag"]}).status_code == 304
