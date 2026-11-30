"""The template renderer against the shared vectors (tests/data/template_cases.json).

frontend/scripts/test-fields.mjs runs the same file against the browser renderer, so the two renderers
print the same names and labels.
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from app.services.templating import asked_keys, check, finish, refs, render

CASES = json.loads((Path(__file__).resolve().parent / "data" / "template_cases.json").read_text(encoding="utf-8"))


def _ctx(case: dict) -> dict:
    return {**CASES["base"], **(case.get("ctx") or {})}


@pytest.mark.parametrize("case", [c for c in CASES["cases"] if c["id"].startswith("legacy-")], ids=lambda c: c["id"])
def test_legacy_cases_render_as_before(case):
    assert case["mode"] == "label"
    assert render(case["t"], _ctx(case)) == case["out"]  # the two-argument call of earlier versions
    assert render(case["t"], _ctx(case), mode="label") == case["out"]


@pytest.mark.parametrize("case", [c for c in CASES["cases"] if not c["id"].startswith("legacy-")], ids=lambda c: c["id"])
def test_v2_cases(case):
    assert render(case["t"], _ctx(case), mode=case["mode"]) == case["out"]


@pytest.mark.parametrize("case", CASES["checks"], ids=lambda c: f"{c['mode']}:{c['t'][:40]}")
def test_check_messages(case):
    assert check(case["t"], mode=case["mode"]) == case["messages"]


@pytest.mark.parametrize("case", CASES["refs"], ids=lambda c: c["t"][:40] or "empty")
def test_refs(case):
    assert refs(case["t"]) == case["refs"]


def test_every_token_that_does_not_parse_is_reported_and_left_as_typed():
    for case in CASES["checks"]:
        if case["mode"] == "label" and case["messages"]:
            assert render(case["t"], CASES["base"]) == case["t"].strip()


def test_name_mode_and_helpers():
    ctx = {"f": {"a": " x  y "}, "input": {"prefix": "LOT7", "Bad": "z"}}
    assert render("{{f.a}}", ctx, mode="name") == "x y"
    assert render("{{f.a}}", ctx) == "x  y"
    assert finish("  a \n\t b  ", "name") == "a b" and finish("  a \n b  ") == "a \n b"
    assert asked_keys("{{input.prefix}}{{f.x|or:input.lot}}{{input.Bad}}{{input.prefix}}") == ["prefix", "lot"]
    assert render(None, ctx) == "" and render("", ctx, mode="name") == ""


def test_label_renderer_reads_dict_sources_like_flat_ones():
    """Label element strings keep printing the same when a source becomes a dict with a "_" entry."""
    flat = {"type": "Device", "category": "Network / Wi-Fi", "status": "RMA", "location": "Shelf A-3"}
    shaped = {k: {"_": v, "name": v} for k, v in flat.items()}
    for t in ("{{type}}", "{{category}}", "{{status}}", "{{location}}", "{{ type }} / {{status}}"):
        assert render(t, shaped) == render(t, flat) != ""
