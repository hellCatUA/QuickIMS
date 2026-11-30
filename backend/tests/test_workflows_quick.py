"""The receive option "quick" (Quick scan): defaults for stored workflows, coercion that never raises,
and a PUT from an older app that keeps it."""

from __future__ import annotations

from app.models import Workflow
from app.services.workflows import normalize_options, quick_options

from .v2util import ok

DEFAULT = {"enabled": True, "default": "one", "key_ref": ""}


def _receive(ref):
    return ref["workflow"]["Receive"]


def _store_options(app, wid, options):
    with app.state.SessionLocal() as db:
        db.get(Workflow, wid).options = options
        db.commit()


def test_quick_defaults_on_read_for_a_workflow_stored_without_it(app, admin, ref):
    wf = _receive(ref)
    stored = {k: v for k, v in wf["options"].items() if k != "quick"}
    _store_options(app, wf["id"], stored)
    data = ok(admin.get("/api/bootstrap"))
    got = next(w for w in data["workflows"] if w["id"] == wf["id"])
    assert got["options"]["quick"] == DEFAULT
    assert got["options"]["status_id"] == wf["options"]["status_id"]
    # other kinds have no quick options
    assert all("quick" not in w["options"] for w in data["workflows"] if w["kind"] != "receive")


def test_garbage_is_coerced_and_never_breaks_the_bootstrap(app, admin, ref):
    wf = _receive(ref)
    for garbage, want in (
        ({"enabled": "yes", "default": "x", "key_ref": "ignore"}, {"enabled": True, "default": "one", "key_ref": ""}),
        ({"enabled": "off", "default": "quick", "key_ref": "f.sn"}, {"enabled": False, "default": "quick", "key_ref": "f.sn"}),
        ({"enabled": 0, "default": None, "key_ref": "ident.serial", "extra": 1},
         {"enabled": False, "default": "one", "key_ref": "ident.serial"}),
        ({"enabled": [1], "default": 3, "key_ref": "ident.Serial"}, DEFAULT),
        ({"key_ref": {"a": 1}}, DEFAULT),
        ("nonsense", DEFAULT),
        (None, DEFAULT),
        (["quick"], DEFAULT),
    ):
        _store_options(app, wf["id"], {**wf["options"], "quick": garbage})
        r = admin.get("/api/bootstrap")
        assert r.status_code == 200, (garbage, r.text)
        got = next(w for w in r.json()["workflows"] if w["id"] == wf["id"])
        assert got["options"]["quick"] == want, garbage
        assert quick_options(garbage) == want
    assert normalize_options("receive", {"quick": {"enabled": "maybe"}})["quick"] == DEFAULT


def test_a_put_without_quick_keeps_the_stored_quick(admin, ref):
    wf = _receive(ref)
    quick = {"enabled": False, "default": "quick", "key_ref": "ident.mac"}
    body = {k: wf[k] for k in ("name", "description", "icon", "color", "kind", "is_active", "sort_order")}
    w = ok(admin.put(f"/api/workflows/{wf['id']}", json={**body, "options": {**wf["options"], "quick": quick}}))
    assert w["options"]["quick"] == quick
    old_options = {k: v for k, v in w["options"].items() if k != "quick"}
    w = ok(admin.put(f"/api/workflows/{wf['id']}", json={**body, "description": "Older tab", "options": old_options}))
    assert w["options"]["quick"] == quick and w["description"] == "Older tab"
    # a new workflow gets the defaults; a receive workflow turned into another kind drops them
    new = ok(admin.post("/api/workflows", json={"name": "Dock 2", "kind": "receive", "options": {}}))
    assert new["options"]["quick"] == DEFAULT
    other = ok(admin.put(f"/api/workflows/{new['id']}", json={"name": "Dock 2", "kind": "move", "options": {}}))
    assert "quick" not in other["options"]


def test_defaults_endpoint_lists_quick(admin):
    d = ok(admin.get("/api/workflows/defaults"))
    assert d["defaults"]["receive"]["quick"] == DEFAULT
