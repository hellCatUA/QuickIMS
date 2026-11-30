"""Label output must not change: golden image hashes made with the renderer of the v2 base commit.

``tests/data/label_golden.json`` holds the SHA-256 of ``render_label(...).tobytes()`` for every seeded
and ``roll40`` template, at 203 and 300 dpi, as printed in 1-bit ("mono", the PDF/PNG/ZPL path) and as
the anti-aliased drawing the ESC/POS output thresholds itself ("gray"), with the sample context of
``sample_context()`` and with fixed fixtures created through the API (two items, a location, a blank
code). The file was written once, on the base commit, with the unchanged renderer:

    QIMS_WRITE_GOLDEN=1 python -m pytest -p no:cacheprovider tests/test_labels_regression.py

(it refuses to overwrite an existing file unless QIMS_WRITE_GOLDEN=force). Never regenerate it to make
this test pass: a difference means that printed labels look different.

The hashes depend on the fonts and the rasterizer (FreeType, Pillow). The file records them; on a machine
with other fonts or versions the comparison cannot mean anything and the test is skipped, saying why.
"""

from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path

import pytest

GOLDEN = Path(__file__).resolve().parent / "data" / "label_golden.json"
DPIS = (203, 300)
FIXED_DATE = "2026-11-30"
ORG = "QuickIMS Golden"
BLANK_CODE = "QGBLANK01"


def _fingerprint() -> dict:
    import barcode
    import PIL
    import segno
    from PIL import features

    from app.labels.render import _FONT_CANDIDATES, _font_path

    fonts = {}
    for name in sorted(_FONT_CANDIDATES):
        path = _font_path(name)
        fonts[name] = (
            [Path(path).name, hashlib.sha256(Path(path).read_bytes()).hexdigest()] if path else None
        )
    return {
        "pillow": PIL.__version__,
        "freetype": features.version("freetype2"),
        "segno": segno.__version__,
        "python_barcode": getattr(barcode, "version", ""),
        "fonts": fonts,
    }


def _definition_hash(t: dict) -> str:
    spec = {"width_mm": t["width_mm"], "height_mm": t["height_mm"], "target": t["target"], "elements": t["elements"]}
    return hashlib.sha256(json.dumps(spec, sort_keys=True, ensure_ascii=True).encode()).hexdigest()


def _fixtures(admin, ref) -> dict:
    """Fixed data created through the API: a category tree, a location tree, two items."""
    def ok(r):
        assert r.status_code == 200, r.text
        return r.json()

    net = ok(admin.post("/api/categories", json={"name": "Network"}))
    wifi = ok(admin.post("/api/categories", json={"name": "Wi-Fi", "parent_id": net["id"]}))
    lt = ref["ltype"]
    site = ok(admin.post("/api/locations", json={"name": "Main warehouse", "location_type_id": lt["Site"]["id"],
                                                 "code": "S-QG0001"}))
    rack = ok(admin.post("/api/locations", json={"name": "Rack A", "location_type_id": lt["Rack"]["id"],
                                                 "parent_id": site["id"], "code": "RK-QG0002"}))
    shelf = ok(admin.post("/api/locations", json={"name": "Shelf A-3", "location_type_id": lt["Shelf"]["id"],
                                                  "parent_id": rack["id"], "code": "SH-QG0003"}))
    device = ref["type"]["Device"]["id"]
    item1 = ok(admin.post("/api/items", json={
        "item_type_id": device, "code": "QG7K3M9", "name": "AP-2236K0012345 Ubiquiti U6-Lite access point",
        "category_id": wifi["id"], "location_id": shelf["id"], "notes": "Fragile",
        "attributes": {"manufacturer": "Ubiquiti", "model": "U6-Lite", "serial": "2236K0012345",
                       "mac": "00:11:22:AA:BB:CC"},
        "identifiers": [{"kind": "tracking", "value": "1Z999AA10123456784"}, {"kind": "asset", "value": "ASSET-0042"}],
    }))
    item2 = ok(admin.post("/api/items", json={
        "item_type_id": device, "code": "QG-CYR-2", "name": "Точка доступу Київ – склад №3",
        "attributes": {"manufacturer": "Ubiquiti", "model": "U7-Pro"},
    }))
    return {"items": [item1["id"], item2["id"]], "location": shelf["id"]}


def _renders(app, admin, ref) -> dict:
    from app.labels.context import blank_context, item_context, location_context, sample_context
    from app.labels.render import render_label
    from app.models import Item, Location
    from app.services.refs import Refs

    ids = _fixtures(admin, ref)
    templates = admin.get("/api/label-templates").json()
    db = app.state.SessionLocal()
    try:
        refs = Refs(db)
        item_ctx = [item_context(db, refs, db.get(Item, i), ORG) for i in ids["items"]]
        loc_ctx = location_context(refs, db.get(Location, ids["location"]), ORG)
    finally:
        db.close()
    contexts = {
        "item": [("sample", sample_context("item", ORG)), ("item-1", item_ctx[0]), ("item-2", item_ctx[1])],
        "location": [("sample", sample_context("location", ORG)), ("location", loc_ctx)],
        "blank": [("sample", sample_context("blank", ORG)), ("blank", blank_context(BLANK_CODE, ORG))],
    }
    contexts["any"] = [("sample", sample_context("item", ORG)), ("item-1", item_ctx[0]), ("item-2", item_ctx[1]),
                       ("location", loc_ctx), ("blank", blank_context(BLANK_CODE, ORG))]
    out = {}
    for t in sorted(templates, key=lambda x: x["name"]):
        renders = {}
        for ctx_name, ctx in contexts[t["target"]]:
            ctx = {**ctx, "date": FIXED_DATE}
            for dpi in DPIS:
                for mode, threshold in (("mono", 140), ("gray", None)):
                    img = render_label(t["width_mm"], t["height_mm"], t["elements"], ctx, dpi, threshold=threshold)
                    renders[f"{ctx_name}@{dpi}/{mode}"] = {
                        "size": list(img.size), "sha256": hashlib.sha256(img.tobytes()).hexdigest()}
        out[t["name"]] = {"definition": _definition_hash(t), "renders": renders}
    return out


def test_seeded_and_preset_labels_render_like_the_base_commit(app, admin, ref):
    write = os.environ.get("QIMS_WRITE_GOLDEN", "")
    if write:
        if GOLDEN.exists() and write != "force":
            pytest.fail(f"{GOLDEN.name} exists - it is made once, on the base commit (QIMS_WRITE_GOLDEN=force overwrites)")
        data = {"about": "SHA-256 of render_label(...).tobytes(); see tests/test_labels_regression.py",
                "date": FIXED_DATE, "org": ORG, "environment": _fingerprint(), "templates": _renders(app, admin, ref)}
        GOLDEN.write_text(json.dumps(data, indent=1, ensure_ascii=False, sort_keys=True) + "\n", encoding="utf-8")
        return
    golden = json.loads(GOLDEN.read_text(encoding="utf-8"))
    env = _fingerprint()
    if env != golden["environment"]:
        pytest.skip(f"fonts or renderer libraries differ from the golden file's: {env} != {golden['environment']}")
    got = _renders(app, admin, ref)
    assert sorted(got) == sorted(golden["templates"]), "the seeded and roll40 templates changed"
    problems = []
    for name, want in golden["templates"].items():
        if got[name]["definition"] != want["definition"]:
            problems.append(f"{name}: the template definition changed")
            continue
        for key, r in want["renders"].items():
            if got[name]["renders"].get(key) != r:
                problems.append(f"{name} [{key}]: the image differs")
    assert not problems, "\n".join(problems)
