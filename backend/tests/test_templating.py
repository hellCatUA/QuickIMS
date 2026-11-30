"""The template renderer against the shared vectors (tests/data/template_cases.json).

frontend/scripts/test-fields.mjs runs the same file against the browser renderer.
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from app.services.templating import render

CASES = json.loads((Path(__file__).resolve().parent / "data" / "template_cases.json").read_text(encoding="utf-8"))


def _ctx(case: dict) -> dict:
    return {**CASES["base"], **(case.get("ctx") or {})}


@pytest.mark.parametrize("case", [c for c in CASES["cases"] if c["id"].startswith("legacy-")], ids=lambda c: c["id"])
def test_legacy_cases_render_as_before(case):
    assert case["mode"] == "label"
    assert render(case["t"], _ctx(case)) == case["out"]
