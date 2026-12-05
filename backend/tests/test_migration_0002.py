"""Migration 0002 on a database that already holds data: nothing is lost, rewritten or recreated.

The rows are written with raw SQL at revision 0001 (as an installed QuickIMS holds them), then the
database is upgraded with the same engine settings as the app (PRAGMA foreign_keys=ON).
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

import pytest
from alembic import command
from alembic.autogenerate import compare_metadata
from alembic.config import Config
from alembic.migration import MigrationContext
from fastapi.testclient import TestClient
from sqlalchemy import text

from app.auth.passwords import hash_password
from app.config import ENV_OVERRIDES, load_boot_settings
from app.db import MIGRATIONS_DIR, make_engine
from app.main import create_app
from app.models import Base

NOW = "2026-11-27 10:00:00.000000"
LATER = "2036-11-27 10:00:00.000000"
TOKEN = "session-token-for-the-migration-test"
OLD_TABLES = ("alembic_version", "attachments", "auth_sessions", "categories", "client_ops", "code_reservations",
              "code_sequences", "events", "identifiers", "item_types", "items", "label_templates", "location_types",
              "locations", "printers", "settings", "statuses", "users", "workflows")
ADDED = {
    "statuses": ["label_template_id INTEGER"],
    "categories": ["label_template_id INTEGER", "short_name VARCHAR(16) DEFAULT '' NOT NULL"],
    "item_types": ["naming JSON"],
}


@pytest.fixture
def data_dir(tmp_path, monkeypatch):
    for name in list(ENV_OVERRIDES) + ["DATA_DIR", "SECRET_KEY", "SETUP_TOKEN", "DATABASE_URL", "ADMIN_USERNAME",
                                       "ADMIN_PASSWORD", "STATIC_DIR", "SEED_PRESET"]:
        monkeypatch.delenv(name, raising=False)
    d = tmp_path / "data"
    d.mkdir()
    return d


def _engine(data_dir: Path):
    return make_engine(f"sqlite:///{data_dir / 'quickims.db'}")


def _migrate(engine, revision: str, *, down: bool = False, stamp: bool = False) -> None:
    cfg = Config()
    cfg.set_main_option("script_location", str(MIGRATIONS_DIR))
    cfg.set_main_option("sqlalchemy.url", str(engine.url).replace("%", "%%"))
    with engine.begin() as conn:  # as run_migrations does
        cfg.attributes["connection"] = conn
        if stamp:
            command.stamp(cfg, revision)
        elif down:
            command.downgrade(cfg, revision)
        else:
            command.upgrade(cfg, revision)


def _fill_0001(engine) -> None:
    j = json.dumps
    rows = [
        ("users", dict(id=1, subject="local:admin", username="admin", display_name="Admin", email=None, role="admin",
                       role_locked=0, groups=j([]), password_hash=hash_password("correct-horse-1"), is_active=1,
                       created_at=NOW, last_login_at=None)),
        ("users", dict(id=2, subject="nc:anna", username="anna", display_name="Anna", email="anna@example.com",
                       role="editor", role_locked=1, groups=j(["inventory"]), password_hash=None, is_active=1,
                       created_at=NOW, last_login_at=NOW)),
        ("auth_sessions", dict(id=1, token_hash=hashlib.sha256(TOKEN.encode()).hexdigest(), user_id=1, csrf_token="csrf-1",
                               created_at=NOW, expires_at=LATER, last_seen_at=LATER, user_agent="test")),
        ("auth_sessions", dict(id=2, token_hash="0" * 64, user_id=2, csrf_token="csrf-2", created_at=NOW,
                               expires_at=LATER, last_seen_at=NOW, user_agent="phone")),
        ("label_templates", dict(id=1, name="Item 50x25", target="item", width_mm=50, height_mm=25,
                                 elements=j([{"type": "text", "x": 1, "y": 1, "w": 40, "h": 5, "text": "{{name}} {{type}}"}]),
                                 is_default=1, created_at=NOW, updated_at=NOW)),
        ("statuses", dict(id=1, name="Received", color="#2563eb", icon="package-down", description="", sort_order=0,
                          is_default=1, is_closed=0)),
        ("statuses", dict(id=2, name="RMA", color="#ea580c", icon="wrench", description="To the vendor", sort_order=1,
                          is_default=0, is_closed=0)),
        ("categories", dict(id=1, parent_id=None, name="Equipment", description="", color="", icon="router-network",
                            fields=j([{"key": "asset_note", "label": "Asset note", "type": "text"}]), sort_order=0)),
        ("categories", dict(id=2, parent_id=1, name="Wi-Fi", description="Access points", color="#0891b2", icon="wifi",
                            fields=j([]), sort_order=1)),
        ("item_types", dict(id=1, name="Device", description="", icon="router-wireless", color="", category_id=1,
                            tracking="unit", unit="pcs",
                            fields=j([{"key": "serial", "label": "Serial number", "type": "code", "lookup": True}]),
                            default_status_id=2, label_template_id=1, code_prefix="", code_mode="random", code_length=7,
                            name_template="{{f.manufacturer}} {{f.model}}", min_quantity=None, sort_order=0, is_archived=0)),
        ("location_types", dict(id=1, name="Shelf", icon="bookshelf", color="", fields=j([]), label_template_id=1,
                                code_prefix="SH-", code_mode="random", code_length=6, can_hold_items=1, sort_order=0)),
        ("locations", dict(id=1, code="SH-QQ0001", name="Shelf A", location_type_id=1, parent_id=None, path="/1/",
                           description="", attributes=j({}), is_archived=0, search_text="shelf a", created_at=NOW,
                           updated_at=NOW)),
        ("items", dict(id=1, code="AAA1111", name="Ubiquiti U6-Lite", item_type_id=1, category_id=2, status_id=2,
                       location_id=1, quantity=1.0, attributes=j({"serial": "SN1", "manufacturer": "Ubiquiti"}),
                       notes="", assignee_name="Anna", assignee_user_id=2, assigned_at=NOW, due_at=None, is_archived=0,
                       search_text="ubiquiti", status_changed_at=NOW, created_at=NOW, updated_at=NOW, created_by_id=1,
                       updated_by_id=2)),
        ("identifiers", dict(id=1, entity_type="item", entity_id=1, kind="serial", value="SN1", value_norm="SN1",
                             source="field:serial", carrier=None, created_at=NOW)),
        ("identifiers", dict(id=2, entity_type="item", entity_id=1, kind="tracking", value="1Z999AA10123456784",
                             value_norm="1Z999AA10123456784", source="manual", carrier="ups", created_at=NOW)),
        ("workflows", dict(id=1, name="Receive", description="", icon="package-down", color="", kind="receive",
                           options=j({"status_id": 1, "location": {"mode": "ask"}, "code": "ask"}), is_active=1,
                           sort_order=0, created_at=NOW, updated_at=NOW)),
        ("client_ops", dict(id="op-1", user_id=2, type="receive", status="applied", result=j({"item": {"id": 1}}),
                            performed_at=NOW, created_at=NOW)),
        ("events", dict(id=1, entity_type="item", entity_id=1, action="created", summary="Created", data=j({"status_id": 2}),
                        user_id=2, workflow_id=1, op_id="op-1", occurred_at=NOW, created_at=NOW)),
        ("code_reservations", dict(code="RES0001", batch="b1", created_at=NOW)),
        ("printers", dict(id=1, name="SRP-S300", kind="escpos_tcp", host="printer.example.com", port=9100, dpi=203,
                          options=j({}), default_template_id=1, is_default=1, is_active=1, created_at=NOW)),
        ("settings", dict(key="sys.setup_completed", value=j(True))),
        ("settings", dict(key="sys.org_name", value=j("Example Org"))),
    ]
    with engine.begin() as conn:
        for table, row in rows:
            cols = ", ".join(row)
            conn.execute(text(f"INSERT INTO {table} ({cols}) VALUES ({', '.join(':' + c for c in row)})"), row)


def _snapshot(engine) -> dict:
    with engine.connect() as conn:
        out = {}
        for table in OLD_TABLES:
            cols = [c[1] for c in conn.exec_driver_sql(f"PRAGMA table_info({table})")]
            out[table] = {"cols": cols, "rows": [tuple(r) for r in conn.exec_driver_sql(
                f"SELECT {', '.join(cols)} FROM {table} ORDER BY 1")]}
        out["master"] = {r[0]: (r[1], r[2]) for r in conn.exec_driver_sql(
            "SELECT name, rootpage, sql FROM sqlite_master WHERE type = 'table'")}
        return out


def _columns(engine, table) -> dict:
    with engine.connect() as conn:
        return {c[1]: c for c in conn.exec_driver_sql(f"PRAGMA table_info({table})")}


def _without(sql: str, fragments: list[str]) -> str:
    for frag in fragments:
        for variant in (frag + ", ", ", " + frag):
            if variant in sql:
                sql = sql.replace(variant, "", 1)
                break
        else:
            raise AssertionError(f"{frag!r} not in {sql!r}")
    return sql


def test_upgrade_keeps_every_row_and_recreates_no_table(data_dir):
    engine = _engine(data_dir)
    _migrate(engine, "0001")
    _fill_0001(engine)
    before = _snapshot(engine)
    _migrate(engine, "head")
    after = _snapshot(engine)
    with engine.connect() as conn:
        assert conn.exec_driver_sql("SELECT version_num FROM alembic_version").scalar() == "0002"
        # every old column of every old row has its value (the foreign values included)
        for table in OLD_TABLES:
            if table == "alembic_version":
                continue
            cols = before[table]["cols"]
            assert after[table]["cols"][:len(cols)] == cols, table
            assert [r[:len(cols)] for r in after[table]["rows"]] == before[table]["rows"], table
        assert conn.exec_driver_sql("SELECT status_id, category_id, location_id, assignee_user_id FROM items").all() == [(2, 2, 1, 2)]
        assert conn.exec_driver_sql("SELECT default_status_id, label_template_id, category_id FROM item_types").all() == [(2, 1, 1)]
        assert conn.exec_driver_sql("SELECT count(*) FROM auth_sessions").scalar() == 2
        # the new columns have their defaults; the new table is empty
        assert conn.exec_driver_sql("SELECT label_template_id FROM statuses").all() == [(None,), (None,)]
        assert conn.exec_driver_sql("SELECT label_template_id, short_name FROM categories").all() == [(None, ""), (None, "")]
        assert conn.exec_driver_sql("SELECT naming FROM item_types").all() == [(None,)]
        assert conn.exec_driver_sql("SELECT count(*) FROM scan_rules").scalar() == 0
        assert conn.exec_driver_sql("PRAGMA foreign_key_check").all() == []
        assert conn.exec_driver_sql("PRAGMA integrity_check").scalar() == "ok"
    # no table was recreated: same root pages, same CREATE statements apart from the added columns
    for table in OLD_TABLES:
        old_root, old_sql = before["master"][table]
        new_root, new_sql = after["master"][table]
        assert new_root == old_root, table
        assert _without(new_sql, ADDED.get(table, [])) == old_sql, table
    short = _columns(engine, "categories")["short_name"]
    assert short[3] == 1 and short[4] == "''"  # NOT NULL DEFAULT ''


def test_upgrade_again_and_after_a_half_applied_upgrade(data_dir):
    engine = _engine(data_dir)
    _migrate(engine, "0001")
    _fill_0001(engine)
    # a start that stopped after the first step: one column there, the version still 0001
    with engine.begin() as conn:
        conn.exec_driver_sql("ALTER TABLE statuses ADD COLUMN label_template_id INTEGER")
    _migrate(engine, "head")
    assert {"label_template_id", "short_name"} <= set(_columns(engine, "categories"))
    assert "naming" in _columns(engine, "item_types")
    # every step checks first: running upgrade() once more on an upgraded database changes nothing
    snap = _snapshot(engine)
    _migrate(engine, "0001", stamp=True)
    _migrate(engine, "head")
    assert _snapshot(engine) == snap
    _migrate(engine, "head")
    with engine.connect() as conn:
        assert conn.exec_driver_sql("PRAGMA foreign_key_check").all() == []


def test_downgrade_drops_the_table_and_keeps_the_columns(data_dir):
    engine = _engine(data_dir)
    _migrate(engine, "0001")
    _fill_0001(engine)
    _migrate(engine, "head")
    before = _snapshot(engine)
    _migrate(engine, "0001", down=True)
    with engine.connect() as conn:
        assert conn.exec_driver_sql("SELECT version_num FROM alembic_version").scalar() == "0001"
        assert conn.exec_driver_sql("SELECT count(*) FROM sqlite_master WHERE name = 'scan_rules'").scalar() == 0
        assert conn.exec_driver_sql("PRAGMA foreign_key_check").all() == []
    assert {"label_template_id", "short_name"} <= set(_columns(engine, "categories"))
    after = _snapshot(engine)
    for table in OLD_TABLES:
        if table != "alembic_version":
            assert after[table] == before[table], table
    _migrate(engine, "head")  # and up again
    assert _snapshot(engine)["master"]["scan_rules"]


def test_the_app_starts_on_an_upgraded_database(data_dir):
    engine = _engine(data_dir)
    _migrate(engine, "0001")
    _fill_0001(engine)
    engine.dispose()
    boot = load_boot_settings(data_dir, env={})
    boot.static_dir = None
    app = create_app(boot)  # runs the migrations, as at every start
    with TestClient(app) as client:
        client.cookies.set("qims_session", TOKEN)
        r = client.get("/api/bootstrap")
        assert r.status_code == 200, r.text
        data = r.json()
        assert data["me"]["username"] == "admin"
        assert [s["name"] for s in data["statuses"]] == ["Received", "RMA"]
        assert [c["name"] for c in data["categories"]] == ["Equipment", "Wi-Fi"]
        assert data["item_types"][0]["name_template"] == "{{f.manufacturer}} {{f.model}}"
        assert data["workflows"][0]["options"]["status_id"] == 1
        # v2 keys on old data: Quick scan options from the defaults, no scan rules (nothing seeded)
        assert data["workflows"][0]["options"]["quick"] == {"enabled": True, "default": "one", "key_ref": ""}
        assert data["scan_rules"] == []
        assert data["statuses"][0]["label_template_id"] is None
        assert {c["name"]: c["short_name"] for c in data["categories"]} == {"Equipment": "", "Wi-Fi": ""}
        assert data["item_types"][0]["naming"] == {"inputs": []}
        item = client.get("/api/items/1").json()
        assert (item["status"]["name"], item["location"]["code"], item["category"]["name"]) == ("RMA", "SH-QQ0001", "Wi-Fi")
        # nothing was seeded into the existing database
        assert len(client.get("/api/label-templates").json()) == 1


def test_a_fresh_database_has_no_drift_from_the_models(data_dir):
    engine = _engine(data_dir)
    _migrate(engine, "head")
    with engine.connect() as conn:
        ctx = MigrationContext.configure(conn, opts={"compare_type": True, "compare_server_default": True})
        assert compare_metadata(ctx, Base.metadata) == []
