"""Full backup: a .tar streamed while it is produced, so a reverse proxy's read timeout (NPM: 90 s
without a byte) never fires however large the attachments folder is."""

from __future__ import annotations

import io
import os
import socket
import sqlite3
import tarfile
import threading
import time

import httpx
import pytest
import uvicorn

from app.routers import admin as admin_router

from .conftest import PASSWORD


def _attachments(app) -> dict[str, bytes]:
    root = app.state.boot.attachments_dir
    files = {
        "ab/photo-1.jpg": os.urandom(300_000),
        "ab/cd/manual.pdf": os.urandom(1_234_567),
        "empty.txt": b"",
        "odd name ü.png": os.urandom(513),
    }
    for rel, data in files.items():
        path = root / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
    (root / "ab" / "link.jpg").symlink_to(root / "ab" / "photo-1.jpg")  # not followed, not stored
    return files


def _read_tar(data: bytes) -> dict[str, tarfile.TarInfo | bytes]:
    out = {}
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:") as tar:
        for m in tar.getmembers():
            out[m.name] = tar.extractfile(m).read() if m.isfile() else m
    return out


def test_full_backup_is_a_tar_of_database_and_attachments(admin, app, tmp_path):
    files = _attachments(app)
    r = admin.get("/api/admin/backup")
    assert r.status_code == 200, r.text
    assert r.headers["content-type"] == "application/x-tar"
    assert r.headers["content-length"] == str(len(r.content))
    assert len(r.content) % tarfile.RECORDSIZE == 0
    assert r.headers["content-disposition"].startswith('attachment; filename="quickims-backup-')
    assert r.headers["content-disposition"].endswith('.tar"')
    assert "content-encoding" not in r.headers  # photos and PDFs do not compress: no gzip

    members = _read_tar(r.content)
    assert set(members) == {"quickims.db", "attachments", "attachments/ab", "attachments/ab/cd",
                            *(f"attachments/{rel}" for rel in files)}
    for rel, data in files.items():
        assert members[f"attachments/{rel}"] == data
    db = tmp_path / "restored.db"
    db.write_bytes(members["quickims.db"])
    with sqlite3.connect(db) as con:
        assert con.execute("select username from users").fetchall() == [("admin",)]
    assert not any(app.state.boot.tmp_dir.iterdir())  # no leftovers in data/tmp


def test_database_only_backup(admin, app):
    _attachments(app)
    r = admin.get("/api/admin/backup", params={"include_files": "false"})
    assert r.status_code == 200
    assert 'filename="quickims-database-' in r.headers["content-disposition"]
    assert set(_read_tar(r.content)) == {"quickims.db"}


def test_backup_needs_an_administrator(client):
    assert client.get("/api/admin/backup").status_code == 401


def test_first_bytes_leave_before_the_attachments_are_read(admin, app, monkeypatch):
    _attachments(app)
    opened = []
    real_open = open

    def tracking_open(path, *args, **kwargs):
        opened.append(str(path))
        return real_open(path, *args, **kwargs)

    monkeypatch.setattr(admin_router, "open", tracking_open, raising=False)
    members, workdir = _members_for(app)
    total = admin_router._archive_size(members)
    stream = admin_router._stream_tar(members, workdir, total)
    first = next(stream)
    assert first.startswith(b"quickims.db") and not [p for p in opened if "attachments" in p]
    rest = b"".join(stream)
    assert len(first) + len(rest) == total
    assert len([p for p in opened if "attachments" in p]) == 4


def _members_for(app):
    import tempfile

    workdir = tempfile.mkdtemp(dir=app.state.boot.tmp_dir)
    snapshot = os.path.join(workdir, "quickims.db")
    with sqlite3.connect(app.state.boot.data_dir / "quickims.db") as src, sqlite3.connect(snapshot) as dst:
        src.backup(dst)
    f = open(snapshot, "rb")  # noqa: SIM115 - closed by the stream
    info = admin_router._info("quickims.db", os.fstat(f.fileno()), tarfile.REGTYPE)
    return [admin_router._Member(info, fileobj=f), *admin_router._attachment_members(str(app.state.boot.attachments_dir))], workdir


def test_files_that_change_while_streaming_keep_the_archive_valid(admin, app):
    files = _attachments(app)
    members, workdir = _members_for(app)
    total = admin_router._archive_size(members)
    root = app.state.boot.attachments_dir
    (root / "ab" / "cd" / "manual.pdf").unlink()  # deleted after the listing
    (root / "ab" / "photo-1.jpg").write_bytes(b"short")  # shrank after the listing
    data = b"".join(admin_router._stream_tar(members, workdir, total))
    assert len(data) == total
    got = _read_tar(data)
    assert got["attachments/ab/cd/manual.pdf"] == bytes(len(files["ab/cd/manual.pdf"]))
    assert got["attachments/ab/photo-1.jpg"] == b"short" + bytes(len(files["ab/photo-1.jpg"]) - 5)
    assert not os.path.exists(workdir)


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def test_backup_streams_through_a_real_server(app, monkeypatch):
    """uvicorn sends the first bytes at once although reading the attachments takes a while."""
    _attachments(app)
    real_open = open

    def slow_open(path, *args, **kwargs):
        if "attachments" in str(path):
            time.sleep(0.4)  # a slow disk: 4 files, 1.6 s
        return real_open(path, *args, **kwargs)

    monkeypatch.setattr(admin_router, "open", slow_open, raising=False)
    port = _free_port()
    server = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=port, log_level="warning", lifespan="off"))
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    try:
        deadline = time.monotonic() + 10
        while not server.started and time.monotonic() < deadline:
            time.sleep(0.05)
        base = f"http://127.0.0.1:{port}"
        with httpx.Client(base_url=base, timeout=20) as c:
            r = c.post("/api/setup/admin", json={"token": app.state.boot.setup_token, "username": "admin",
                                                 "password": PASSWORD})
            assert r.status_code == 200, r.text
            started = time.monotonic()
            with c.stream("GET", "/api/admin/backup") as resp:
                assert resp.status_code == 200
                chunks = resp.iter_raw()
                next(chunks)
                first_byte = time.monotonic() - started
                body_len = 0
                for chunk in chunks:
                    body_len += len(chunk)
                total = time.monotonic() - started
            assert first_byte < 1.0 < total, (first_byte, total)
            assert body_len > 1_500_000
    finally:
        server.should_exit = True
        thread.join(10)


@pytest.mark.parametrize("include_files", [True, False])
def test_head_of_backup_sends_no_archive(admin, app, include_files):
    _attachments(app)
    r = admin.head("/api/admin/backup", params={"include_files": str(include_files).lower()})
    assert r.status_code == 200 and r.content == b""
    assert int(r.headers["content-length"]) > 0
    assert not any(app.state.boot.tmp_dir.iterdir())
