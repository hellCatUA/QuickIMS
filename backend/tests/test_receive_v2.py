"""Receive ops of v2: the server duplicate guard (unique_check), allow_duplicate, the lock, and the
identifiers in the result."""

from __future__ import annotations

import threading
import time
import uuid

import pytest
from fastapi.testclient import TestClient

from app.services import ops as ops_service

from .v2util import ok, post_ops, put_type, role_client


@pytest.fixture
def device(ref):
    return ref["type"]["Device"]


def _receive(device, serial=None, mac=None, *, check=True, **extra):
    attrs = {"manufacturer": "Ubiquiti", "model": "U6-Lite"}
    if serial is not None:
        attrs["serial"] = serial
    if mac is not None:
        attrs["mac"] = mac
    p = {"item_type_id": device["id"], "attributes": attrs, "merge": False}
    if check:
        p["unique_check"] = True
    p.update(extra)
    return p


def _one(client, payload, op_id=None):
    return post_ops(client, (op_id or str(uuid.uuid4()), "receive", payload))[0]


def _existing(admin, device, **attrs):
    body = {"item_type_id": device["id"], "attributes": {"manufacturer": "Ubiquiti", "model": "U6-Lite", **attrs}}
    return ok(admin.post("/api/items", json=body))


def test_a_serial_on_another_item_is_refused(admin, device):
    first = _existing(admin, device, serial="2236K0012345")
    res = _one(admin, _receive(device, "2236K0012345"))
    assert res["status"] == "error"
    assert res["error"] == f"Serial number 2236K0012345 is already on {first['name']} ({first['code']})"
    # identifier-sourced on both sides, case and spaces normalized
    other = ok(admin.post("/api/items", json={"item_type_id": device["id"], "attributes": {"model": "X"},
                                              "identifiers": [{"kind": "serial", "value": "FOC111"}]}))
    res = _one(admin, _receive(device, identifiers=[{"kind": "serial", "value": " foc111 "}]))
    assert res["status"] == "error" and res["error"].endswith(f"is already on {other['name']} ({other['code']})")
    res = _one(admin, _receive(device, "foc 111"))
    assert res["status"] == "error" and res["error"].startswith("Serial number foc 111 is already on")
    # a MAC address with other separators
    _existing(admin, device, serial="SN-MAC-1", mac="00:11:22:AA:BB:CC")
    res = _one(admin, _receive(device, "SN-MAC-2", "00-11-22-aa-bb-cc"))
    assert res["status"] == "error" and res["error"].startswith("MAC address 00-11-22-aa-bb-cc is already on")
    # nothing was created
    assert ok(admin.get("/api/items", params={"q": "SN-MAC-2"}))["total"] == 0
    # a new serial is received
    res = _one(admin, _receive(device, "2236K0099999", "00:11:22:AA:BB:CD"))
    assert res["status"] == "applied", res


def test_cross_kind_and_archived(admin, device):
    owner = _existing(admin, device, serial="SN-X1", mac="00:11:22:3A:4B:5C")
    # a serial that equals another device's MAC address is a hit (values compared normalized by kind)
    res = _one(admin, _receive(device, "0011223a4b5c"))
    assert res["status"] == "error" and "is already on" in res["error"] and owner["code"] in res["error"]
    # an archived item no longer counts
    ok(admin.patch(f"/api/items/{owner['id']}", json={"is_archived": True}))
    assert _one(admin, _receive(device, "0011223a4b5c"))["status"] == "applied"
    assert _one(admin, _receive(device, "SN-X1"))["status"] == "applied"


def test_shared_codes_never_count(admin, ref, device):
    """Tracking numbers, part numbers and product barcodes are shared by many items."""
    track = "1Z999AA10123456784"
    ok(admin.post("/api/items", json={"item_type_id": device["id"], "attributes": {"serial": "SN-T1"},
                                      "identifiers": [{"kind": "tracking", "value": track},
                                                      {"kind": "mpn", "value": "UAP-AC-PRO"},
                                                      {"kind": "gtin", "value": "0036000291452"}]}))
    res = _one(admin, _receive(device, "SN-T2", identifiers=[{"kind": "tracking", "value": track},
                                                             {"kind": "mpn", "value": "UAP-AC-PRO"},
                                                             {"kind": "gtin", "value": "036000291452"}]))
    assert res["status"] == "applied", res
    cons = ref["type"]["Consumable"]
    ok(admin.post("/api/items", json={"item_type_id": cons["id"], "quantity": 3, "attributes": {"part_number": "PN-1"}}))
    res = _one(admin, {"item_type_id": cons["id"], "quantity": 2, "attributes": {"part_number": "PN-1"},
                       "unique_check": True, "merge": False})
    assert res["status"] == "applied", res
    # mpn named as an extra kind is still not an identity
    res = _one(admin, _receive(device, "SN-T3", identifiers=[{"kind": "mpn", "value": "UAP-AC-PRO"}],
                               unique_kinds=["mpn", "tracking"]))
    assert res["status"] == "applied", res


def test_unique_fields_and_extra_kinds(admin, device):
    fields = device["fields"] + [
        {"key": "asset_no", "label": "Asset number", "type": "code", "lookup": True, "unique": True},
        {"key": "sn", "label": "Vendor serial", "type": "code", "lookup": True},
    ]
    t = put_type(admin, device, fields=fields)
    owner = _existing(admin, t, serial="SN-U1", asset_no="A-0001", sn="VS-1")
    res = _one(admin, _receive(t, "SN-U2", attributes={"asset_no": "a-0001"}))
    assert res["status"] == "error" and res["error"] == f"Asset number a-0001 is already on {owner['name']} ({owner['code']})"
    # sn is not unique: only as the batch's key kind (unique_kinds), and only with unique_check
    assert _one(admin, _receive(t, "SN-U3", attributes={"sn": "VS-1"}, unique_kinds=["sn"], unique_check=False))["status"] == "applied"
    assert _one(admin, _receive(t, "SN-U4", attributes={"sn": "VS-1"}))["status"] == "applied"
    res = _one(admin, _receive(t, "SN-U5", attributes={"sn": "VS-1"}, unique_kinds=["sn", "Bad Kind", 7]))
    assert res["status"] == "error" and res["error"].startswith("Vendor serial VS-1 is already on")
    # an identifier of a kind marked unique elsewhere (a category field) counts as well
    cat = ok(admin.post("/api/categories", json={"name": "Phones", "fields": [
        {"key": "imei2", "label": "Second IMEI", "type": "code", "lookup": True, "unique": True}]}))
    ok(admin.post("/api/items", json={"item_type_id": t["id"], "category_id": cat["id"], "attributes": {"imei2": "3569"}}))
    res = _one(admin, _receive(t, "SN-U6", identifiers=[{"kind": "imei2", "value": "3569"}]))
    assert res["status"] == "error" and res["error"].startswith("Second IMEI 3569 is already on")


def test_allow_duplicate_is_for_administrators(app, admin, device):
    _existing(admin, device, serial="SN-DUP")
    res = _one(admin, _receive(device, "SN-DUP", allow_duplicate=True))
    assert res["status"] == "applied", res
    editor = role_client(app, admin, "editor-dup", "editor")
    res = _one(editor, _receive(device, "SN-DUP", allow_duplicate=True))
    assert res["status"] == "error" and res["error"] == "Only an administrator can receive a duplicate serial number"
    res = _one(editor, _receive(device, "SN-DUP"))
    assert res["status"] == "error" and "is already on" in res["error"]
    # without unique_check (ops of earlier versions) nothing is checked
    assert _one(editor, _receive(device, "SN-DUP", check=False))["status"] == "applied"
    assert ok(admin.get("/api/items", params={"q": "SN-DUP"}))["total"] == 3


def test_result_identifiers_and_category_required_fields(admin, device):
    res = _one(admin, _receive(device, "2236K0012345", "00:11:22:AA:BB:CC",
                               identifiers=[{"kind": "tracking", "value": "1z999aa10123456784"}]))
    assert res["status"] == "applied", res
    assert res["result"]["identifiers"] == [["1Z999AA10123456784", "tracking"], ["2236K0012345", "serial"],
                                            ["001122AABBCC", "mac"]]
    # an old-shaped op gets them too
    res = _one(admin, _receive(device, "SN-OLD-1", check=False))
    assert res["result"]["identifiers"] == [["SN-OLD-1", "serial"]]
    cat = ok(admin.post("/api/categories", json={"name": "Warranty", "fields": [
        {"key": "warranty", "label": "Warranty until", "type": "date", "required": True}]}))
    res = _one(admin, _receive(device, "SN-CAT-1", category_id=cat["id"]))
    assert res["status"] == "error" and "Warranty until is required" in res["error"]
    res = _one(admin, _receive(device, "SN-CAT-1", category_id=cat["id"],
                               attributes={"serial": "SN-CAT-1", "warranty": "2027-01-31"}))
    assert res["status"] == "applied" and res["result"]["item"]["category"]["id"] == cat["id"]


def test_thirty_ops_with_one_bad_row(admin, device):
    ops = [(str(uuid.uuid4()), "receive", _receive(device, f"SN-BATCH-{n:02d}")) for n in range(30)]
    ops[17] = (ops[17][0], "receive", {**ops[17][2], "item_type_id": None})
    results = post_ops(admin, *ops)
    assert [r["status"] for r in results].count("applied") == 29
    assert results[17] == {"id": ops[17][0], "status": "error", "error": "Choose an item type"}
    again = post_ops(admin, *ops)
    assert [r["status"] for r in again].count("duplicate") == 29 and again[17]["status"] == "error"
    assert again[3]["result"] == results[3]["result"]
    assert ok(admin.get("/api/items", params={"q": "SN-BATCH"}))["total"] == 29


def _twin(app, admin) -> TestClient:
    c = TestClient(app)
    c.cookies.update(admin.cookies)
    c.headers["X-CSRF-Token"] = admin.headers["X-CSRF-Token"]
    return c


def _race(clients, bodies):
    barrier = threading.Barrier(len(clients))
    out = [None] * len(clients)

    def run(i):
        barrier.wait()
        out[i] = clients[i].post("/api/ops", json={"ops": [bodies[i]]}).json()["results"][0]

    threads = [threading.Thread(target=run, args=(i,)) for i in range(len(clients))]
    for t in threads:
        t.start()
    for t in threads:
        t.join(30)
    return out


@pytest.fixture
def slow_guard(monkeypatch):
    """Hold the window between the duplicate check and the commit open, as a slow disk would."""
    original = ops_service._guard_duplicates

    def slow(*args, **kwargs):
        original(*args, **kwargs)
        time.sleep(0.3)

    monkeypatch.setattr(ops_service, "_guard_duplicates", slow)


def test_two_requests_with_the_same_serial_at_once(app, admin, device, slow_guard):
    clients = [_twin(app, admin), _twin(app, admin)]
    bodies = [{"id": str(uuid.uuid4()), "type": "receive", "payload": _receive(device, "SN-RACE-1"),
               "performed_at": "2026-11-30T10:00:00Z"} for _ in clients]
    out = _race(clients, bodies)
    assert sorted(r["status"] for r in out) == ["applied", "error"], out
    assert "is already on" in next(r for r in out if r["status"] == "error")["error"]
    assert ok(admin.get("/api/items", params={"q": "SN-RACE-1"}))["total"] == 1


def test_two_requests_with_the_same_op_id_at_once(app, admin, device, slow_guard):
    clients = [_twin(app, admin), _twin(app, admin)]
    body = {"id": str(uuid.uuid4()), "type": "receive", "payload": _receive(device, "SN-RACE-2"),
            "performed_at": "2026-11-30T10:00:00Z"}
    out = _race(clients, [body, body])
    assert sorted(r["status"] for r in out) == ["applied", "duplicate"], out
    assert out[0]["result"] == out[1]["result"]
    assert ok(admin.get("/api/items", params={"q": "SN-RACE-2"}))["total"] == 1
