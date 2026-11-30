"""The context builders against the shared vectors (tests/data/context_cases.json).

frontend/scripts/test-fields.mjs runs the same file against frontend/src/lib/fields/context.js.
"""

from __future__ import annotations

import json
from datetime import date, datetime, timezone
from pathlib import Path

import pytest

from app.services.fieldctx import (
    ItemValues,
    LocationValues,
    Lookups,
    build_item_context,
    build_location_context,
    sample_context,
)
from app.services.templating import render

DATA = json.loads((Path(__file__).resolve().parent / "data" / "context_cases.json").read_text(encoding="utf-8"))
LOOK = Lookups(DATA["look"]["types"], DATA["look"]["statuses"], DATA["look"]["categories"], DATA["look"]["location_types"])


@pytest.mark.parametrize("case", DATA["items"], ids=lambda c: c["id"])
def test_item_contexts(case):
    values = case["values"]
    ctx = build_item_context(ItemValues.from_dict(values), LOOK, org=case["org"], today=case["today"],
                             input=values.get("input"))
    assert list(ctx) == DATA["item_keys"]
    if "context" in case:
        assert ctx == case["context"]
    for path, want in case["expect"].items():
        assert render("{{" + path + "}}", ctx) == want, path


@pytest.mark.parametrize("case", DATA["locations"], ids=lambda c: c["id"])
def test_location_contexts(case):
    ctx = build_location_context(LocationValues.from_dict(case["values"]), LOOK, org=case["org"], today=case["today"])
    assert list(ctx) == DATA["location_keys"]
    if "context" in case:
        assert ctx == case["context"]
    for path, want in case["expect"].items():
        assert render("{{" + path + "}}", ctx) == want, path


def test_sample_contexts():
    for target, want in DATA["samples"].items():
        ctx = sample_context(target, org="Org", today=date(2026, 11, 30))
        assert ctx.pop("date") == "2026-11-30" and ctx.pop("org") == "Org"
        if target == "item":
            assert ctx["item"] == {"created": "2026-11-30"}
            ctx["item"] = {"created": ""}
        assert ctx == want
    assert sample_context("any", org="", today="2026-11-30")["code"] == "7K3M9QX"


def test_created_dates_are_utc_dates_and_rows_work_as_lookups():
    class Row:
        def __init__(self, **kw):
            self.__dict__.update(kw)

    look = Lookups({3: Row(id=3, name="Device", unit="pcs")}, {}, {
        1: Row(id=1, name="Network", parent_id=None, short_name="NET"),
        2: Row(id=2, name="Wi-Fi", parent_id=1, short_name=""),
    })
    late = datetime(2026, 11, 29, 23, 30, tzinfo=timezone.utc)
    ctx = build_item_context(ItemValues(code="A", type_id=3, category_id=2, created=late), look, org="", today="2026-11-30")
    assert ctx["item"]["created"] == "2026-11-29"
    assert ctx["category"] == {"_": "Network / Wi-Fi", "name": "Wi-Fi", "path": "Network / Wi-Fi", "short": "NET"}
    assert ctx["unit"] == "pcs" and ctx["type"] == {"_": "Device", "name": "Device"}


def test_the_context_of_a_stored_item(app, admin, ref):
    """fieldctx.item_context() reads a stored item: identifiers by id (the field mirrors included; ident =
    the oldest of a kind, ident_new = the newest), the short name inherited from the parent category, the
    location; labels read the same context without asked values."""
    from app.labels.context import item_context as label_context
    from app.labels.context import location_context
    from app.models import Item, Location
    from app.services import fieldctx
    from app.services.refs import Refs

    net = admin.post("/api/categories", json={"name": "Network", "short_name": "NET"}).json()
    wifi = admin.post("/api/categories", json={"name": "Wi-Fi", "parent_id": net["id"]}).json()
    rack = admin.post("/api/locations", json={"name": "Rack A", "location_type_id": ref["ltype"]["Rack"]["id"]}).json()
    shelf = admin.post("/api/locations", json={"name": "Shelf A-3", "parent_id": rack["id"],
                                               "location_type_id": ref["ltype"]["Shelf"]["id"]}).json()
    item = admin.post("/api/items", json={
        "item_type_id": ref["type"]["Device"]["id"], "category_id": wifi["id"], "location_id": shelf["id"],
        "code": "CTX-1", "attributes": {"manufacturer": "Ubiquiti", "model": "U6-Lite", "serial": "SN-CTX"},
        "identifiers": [{"kind": "tracking", "value": "1Z999AA10123456784"}]}).json()
    added = admin.post(f"/api/items/{item['id']}/identifiers", json={"kind": "tracking",
                                                                    "value": "9400111899223197428490"})
    assert added.status_code == 200, added.text
    with app.state.SessionLocal() as db:
        refs = Refs(db)
        row = db.get(Item, item["id"])
        ctx = fieldctx.item_context(db, refs, row, "Org", input={"prefix": "LOT7"}, today=date(2026, 11, 30))
        label = label_context(db, refs, row, "Org")
        loc = location_context(refs, db.get(Location, shelf["id"]), "Org")
        assert refs.category_short_name(wifi["id"]) == "NET" and refs.category_short_name(None) == ""
        assert refs.category_template_id(wifi["id"]) is None
    assert ctx["ident"] == {"tracking": "1Z999AA10123456784", "serial": "SN-CTX"}
    assert ctx["ident_new"] == {"tracking": "9400111899223197428490", "serial": "SN-CTX"}
    assert ctx["category"] == {"_": "Network / Wi-Fi", "name": "Wi-Fi", "path": "Network / Wi-Fi", "short": "NET"}
    assert ctx["location"] == {"_": "Shelf A-3", "name": "Shelf A-3", "path": "Rack A / Shelf A-3", "code": shelf["code"]}
    assert (ctx["location_path"], ctx["location_code"]) == ("Rack A / Shelf A-3", shelf["code"])
    assert ctx["type"] == {"_": "Device", "name": "Device"} and ctx["status"]["_"] == "Received"
    assert (ctx["code"], ctx["qr"], ctx["name"], ctx["unit"]) == ("CTX-1", "CTX-1", "Ubiquiti U6-Lite", "pcs")
    assert ctx["input"] == {"prefix": "LOT7"} and ctx["date"] == "2026-11-30" and ctx["org"] == "Org"
    assert ctx["item"]["created"] == item["created_at"][:10]  # the UTC date it was added
    assert render('{{category.short|after:"-"}}{{ident.serial}} {{ident_new.tracking}}', ctx, mode="name") == (
        "NET-SN-CTX 9400111899223197428490")
    # the label context: today's date, no asked values, the same identifiers
    assert label["input"] == {} and label["ident"] == ctx["ident"] and label["date"] == date.today().isoformat()
    assert render("{{type}} | {{category}} | {{status}} | {{location}}", label) == (
        "Device | Network / Wi-Fi | Received | Shelf A-3")
    # the location context: its type as a dict, printing as before through "_"
    assert loc["type"] == {"_": "Shelf", "name": "Shelf"} and render("{{type}}", loc) == "Shelf"
    assert (loc["path"], loc["full_path"], loc["parent"]) == ("Rack A", "Rack A / Shelf A-3", "Rack A")
