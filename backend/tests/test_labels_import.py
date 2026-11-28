from __future__ import annotations

import json
import re
import socket
import threading

import pytest
from PIL import Image

from app.services import tracking


class FakePrinter:
    """Accepts raw jobs like a BIXOLON/Zebra printer on TCP 9100."""

    def __init__(self):
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self.sock.bind(("127.0.0.1", 0))
        self.sock.listen(5)
        self.port = self.sock.getsockname()[1]
        self.jobs: list[bytes] = []
        self._thread = threading.Thread(target=self._serve, daemon=True)
        self._thread.start()

    def _serve(self):
        while True:
            try:
                conn, _ = self.sock.accept()
            except OSError:
                return
            data = b""
            with conn:
                while chunk := conn.recv(65536):
                    data += chunk
            self.jobs.append(data)

    def close(self):
        self.sock.close()


@pytest.fixture
def printer():
    p = FakePrinter()
    yield p
    p.close()


def zpl_to_images(zpl: bytes) -> list[Image.Image]:
    out = []
    for m in re.finditer(rb"\^PW(\d+).*?\^LL(\d+).*?\^GFA,(\d+),\d+,(\d+),([0-9A-F]+)\^FS", zpl, re.S):
        width, height, total, per_row, hexdata = int(m[1]), int(m[2]), int(m[3]), int(m[4]), m[5]
        raw = bytes.fromhex(hexdata.decode())
        assert len(raw) == total == per_row * height
        img = Image.frombytes("1", (per_row * 8, height), bytes(b ^ 0xFF for b in raw)).crop((0, 0, width, height))
        out.append(img)
    return out


def test_print_item_label_over_tcp(admin, ref, printer):
    zxing = pytest.importorskip("zxingcpp")
    loc = admin.post("/api/locations", json={"name": "Shelf Z", "location_type_id": ref["ltype"]["Shelf"]["id"]}).json()
    item = admin.post("/api/items", json={"item_type_id": ref["type"]["Device"]["id"], "location_id": loc["id"],
                                          "attributes": {"manufacturer": "Cisco", "model": "C9200", "serial": "FOC1234X"}}).json()
    p = admin.post("/api/printers", json={"name": "Bixolon XD5", "kind": "zpl_tcp", "host": "127.0.0.1",
                                          "port": printer.port, "dpi": 203, "options": {"media": "gap"}}).json()
    assert admin.post(f"/api/printers/{p['id']}/check").json()["ok"] is True
    r = admin.post("/api/labels/print", json={"printer_id": p["id"], "copies": 2,
                                              "targets": [{"type": "item", "id": item["id"]}, {"type": "location", "id": loc["id"]}]})
    assert r.status_code == 200, r.text
    assert r.json()["labels"] == 4
    for _ in range(50):
        if any(printer.jobs):
            break
        threading.Event().wait(0.05)
    job = next(j for j in printer.jobs if j)  # the connectivity check sends an empty connection
    assert job.startswith(b"^XA") and b"^MNY" in job and job.count(b"^PQ2") == 2
    images = zpl_to_images(job)
    assert [im.size for im in images] == [(400, 200), (400, 200)]
    decoded = {r.text for im in images for r in zxing.read_barcodes(im.convert("L"))}
    assert item["code"] in decoded and loc["code"] in decoded
    hist = admin.get("/api/history", params={"entity_type": "item", "entity_id": item["id"]}).json()
    assert hist[0]["action"] == "printed"


def test_printer_unreachable(admin):
    p = admin.post("/api/printers", json={"name": "Gone", "kind": "zpl_tcp", "host": "127.0.0.1", "port": 1}).json()
    assert admin.post(f"/api/printers/{p['id']}/check").json()["ok"] is False
    r = admin.post("/api/labels/blank", json={"count": 1, "printer_id": p["id"]})
    assert r.status_code == 502


def test_template_validation_and_preview(admin):
    bad = admin.post("/api/label-templates", json={"name": "x", "width_mm": 50, "height_mm": 25, "elements": [{"type": "nope"}]})
    assert bad.status_code == 400
    tpl = {"name": "Tiny", "target": "item", "width_mm": 25, "height_mm": 15,
           "elements": [{"type": "qr", "x": 1, "y": 1, "size": 13, "data": "{{code}}"},
                        {"type": "text", "x": 15, "y": 1, "w": 9, "h": 13, "text": "{{name}}", "size": 6}]}
    r = admin.post("/api/labels/preview", json={"template": tpl, "dpi": 300})
    assert r.status_code == 200 and r.headers["content-type"] == "image/png"
    img = Image.open(__import__("io").BytesIO(r.content))
    assert img.size == (295, 177)
    too_small = dict(tpl, elements=[{"type": "qr", "x": 0, "y": 0, "size": 2, "data": "x" * 200}])
    assert admin.post("/api/labels/preview", json={"template": too_small}).status_code == 400


def test_import_csv_cp1251_semicolon(admin, ref):
    csv_text = (
        "Назва;Тип;Статус;Розташування;Серійний номер;Колір\n"
        "Комутатор 1;Device;Received;Склад / Полиця 1;SN-IMP-1;сірий\n"
        "Комутатор 2;Device;Installed;Склад / Полиця 2;SN-IMP-2;\n"
        "Bad row;NoSuchType;Received;Склад;SN-IMP-3;\n"
    ).encode("cp1251")
    r = admin.post("/api/admin/import/preview", files={"file": ("items.csv", csv_text, "text/csv")})
    assert r.status_code == 200, r.text
    prev = r.json()
    assert prev["row_count"] == 3 and prev["columns"][0] == "Назва"
    mapping = prev["mapping"]
    assert mapping["Назва"] == "name" and mapping["Тип"] == "type" and mapping["Серійний номер"] == "ident:serial"
    assert mapping["Колір"].startswith("field:")
    opts = {"create_locations": True, "location_type_id": ref["ltype"]["Shelf"]["id"]}
    dry = admin.post("/api/admin/import/run", json={"token": prev["token"], "mapping": mapping, "options": opts, "dry_run": True}).json()
    assert dry["created"] == 2 and dry["errors"][0]["row"] == 4 and dry["committed"] is False
    assert admin.get("/api/items", params={"q": "SN-IMP-1"}).json()["total"] == 0
    real = admin.post("/api/admin/import/run", json={"token": prev["token"], "mapping": mapping,
                                                     "options": {**opts, "skip_errors": True}, "dry_run": False}).json()
    assert real["committed"] is True and real["created"] == 2
    found = admin.get("/api/lookup", params={"code": "SN-IMP-2"}).json()["matches"][0]["item"]
    assert found["status"]["name"] == "Installed" and found["location"]["path"] == "Склад / Полиця 2"


def test_tracking_dataset_numbers():
    """Every valid/invalid sample shipped with tracking_number_data behaves as documented."""
    fails = []
    for fname in tracking.COURIER_FILES:
        data = json.loads((tracking.DATA_DIR / f"{fname}.json").read_text(encoding="utf-8"))
        for t in data["tracking_numbers"]:
            fid = t.get("id") or re.sub(r"[^a-z0-9]+", "_", t["name"].lower()).strip("_")
            for v in t.get("test_numbers", {}).get("valid", []):
                if not any(r["format"] == fid for r in tracking.detect(v)):
                    fails.append(("valid", fid, v))
            for v in t.get("test_numbers", {}).get("invalid", []):
                if any(r["format"] == fid for r in tracking.detect(v)):
                    fails.append(("invalid", fid, v))
    assert fails == []


def test_tracking_inside_maxicode_payload():
    payload = "[)>\x1e01\x1d96841706672\x1d840\x1d003\x1d1Z5R89390357567127\x1dUPSN\x1d12345E\x1d"
    res = tracking.detect(payload)
    assert res[0]["carrier"] == "ups" and res[0]["tracking_number"] == "1Z5R89390357567127"
