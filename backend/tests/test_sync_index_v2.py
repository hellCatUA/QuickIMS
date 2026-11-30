"""GET /api/sync/index gains the reserved pre-printed codes (the offline index knows them)."""

from __future__ import annotations

from .v2util import ok


def test_reserved_codes_and_the_etag(admin, ref):
    first = admin.get("/api/sync/index")
    data = first.json()
    assert data["reserved"] == []
    assert isinstance(data["items"], list) and isinstance(data["identifiers"], list)
    etag = first.headers["etag"]
    assert admin.get("/api/sync/index", headers={"If-None-Match": etag}).status_code == 304

    r = admin.post("/api/labels/blank", json={"count": 2, "format": "zpl"})
    assert r.status_code == 200
    second = admin.get("/api/sync/index", headers={"If-None-Match": etag})
    assert second.status_code == 200 and second.headers["etag"] != etag
    codes = second.json()["reserved"]
    assert len(codes) == 2 and codes == sorted(codes)

    # claiming one (an item gets the pre-printed code) removes it and changes the ETag
    etag = second.headers["etag"]
    item = ok(admin.post("/api/items", json={"item_type_id": ref["type"]["Device"]["id"], "code": codes[0].lower()}))
    assert item["code"] == codes[0]
    third = admin.get("/api/sync/index", headers={"If-None-Match": etag})
    assert third.status_code == 200 and third.json()["reserved"] == [codes[1]]
    # positional arrays as before: items [id, code, name, type, status, location, category, quantity]
    row = next(r for r in third.json()["items"] if r[1] == codes[0])
    assert row[0] == item["id"] and len(row) == 8
