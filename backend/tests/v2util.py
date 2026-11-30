"""Small helpers shared by the v2 API tests."""

from __future__ import annotations

import uuid

from fastapi.testclient import TestClient

from .conftest import PASSWORD


def ok(r):
    assert r.status_code == 200, r.text
    return r.json()


def role_client(app, admin, username: str, role: str) -> TestClient:
    """A signed-in client of a new user with this role (viewer, editor or admin)."""
    ok(admin.post("/api/admin/users", json={"username": username, "password": PASSWORD, "role": role}))
    c = TestClient(app)
    ok(c.post("/api/auth/login", json={"username": username, "password": PASSWORD}))
    c.headers["X-CSRF-Token"] = c.get("/api/me").json()["csrf_token"]
    return c


def post_ops(client, *ops):
    """POST /api/ops with (type, payload) or (id, type, payload) tuples; returns the results."""
    body = []
    for op in ops:
        op_id, op_type, payload = op if len(op) == 3 else (str(uuid.uuid4()), *op)
        body.append({"id": op_id, "type": op_type, "payload": payload, "performed_at": "2026-11-30T10:00:00Z"})
    return ok(client.post("/api/ops", json={"ops": body}))["results"]


def device_type(ref) -> dict:
    return ref["type"]["Device"]


def put_type(admin, t: dict, **changes) -> dict:
    """PUT an item type with changes (the body as the app sends it: the stored type plus changes)."""
    return ok(admin.put(f"/api/item-types/{t['id']}", json={**t, **changes}))
