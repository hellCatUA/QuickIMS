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
