"""A fake BIXOLON SRP printer on raw TCP (127.0.0.1) for the ESC/POS tests."""

from __future__ import annotations

import socket
import threading
import time

import pytest

from app.labels import escpos_transport


@pytest.fixture
def fast(monkeypatch):
    """Shorter status / ID / drain waits (the transport reads these at call time)."""
    monkeypatch.setattr(escpos_transport, "STATUS_BUDGET", 0.4)
    monkeypatch.setattr(escpos_transport, "ID_BUDGET", 0.4)
    monkeypatch.setattr(escpos_transport, "DRAIN_QUIET", 0.3)


class FakeSRP:
    """Raw TCP 'BIXOLON SRP' on 127.0.0.1: records what each connection sends, answers DLE EOT and
    GS I that arrive before the job (ESC @) or stays silent, can hang up mid-job (close_after; with
    reset_delay it first stops reading for that long, like a printer on a real network whose reset
    arrives after the sender has handed the whole job to its own send buffer), can stop reading for
    good (stall_after: bytes read before it stops; the connection stays open until the client closes
    it or ``release()``), and can send unsolicited bytes while the job arrives (late_reply, for the
    drain test); reset_at_end answers the client's FIN with a reset. Its receive buffer is small (4 KB, like the printer's), so a label-sized job does
    not fit into what the kernel acknowledges without the "printer" reading."""

    def __init__(self, status=(0x12, 0x12, 0x12), silent=False, model=b"SRP-S300", firmware=b"V01.02",
                 close_after=None, reset_delay=0.0, stall_after=None, reset_at_end=False, late_reply=b"", port=0):
        self.status = dict(zip((2, 3, 4), status))
        self.silent, self.model, self.firmware = silent, model, firmware
        self.close_after, self.reset_delay, self.late_reply = close_after, reset_delay, late_reply
        self.stall_after, self.reset_at_end = stall_after, reset_at_end
        self.released = threading.Event()
        self.received: list[bytes] = []
        self.clean_close: list[bool] = []
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self.sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.sock.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 4096)
        self.sock.bind(("127.0.0.1", port))
        self.sock.listen(5)
        self.port = self.sock.getsockname()[1]
        self.done = threading.Event()
        threading.Thread(target=self._serve, daemon=True).start()

    def _serve(self):
        while True:
            try:
                conn, _ = self.sock.accept()
            except OSError:
                return
            threading.Thread(target=self._handle, args=(conn,), daemon=True).start()

    def _handle(self, conn):
        data = bytearray()
        scanned = 0
        replied_late = False
        conn.settimeout(10)
        try:
            while True:
                if self.stall_after is not None and len(data) >= self.stall_after:
                    # stop reading (paper out, cover open, hung printer): wait until the client gives up
                    self.released.wait(15)
                    break
                limit = min(x - len(data) for x in (65536 + len(data), self.stall_after, self.close_after) if x is not None)
                chunk = conn.recv(max(1, limit))  # stop exactly at stall_after / close_after
                if not chunk:
                    if self.reset_at_end:  # the client's FIN: hang up with a reset instead of a normal close
                        conn.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, b"\x01\x00\x00\x00\x00\x00\x00\x00")
                    break
                data += chunk
                if self.late_reply and not replied_late and b"\x1b\x40" in data:
                    # unsolicited bytes while the job arrives (e.g. a status reply): they sit
                    # unread in the client's buffer unless the client drains before closing
                    conn.sendall(self.late_reply)
                    replied_late = True
                if self.close_after is not None and len(data) >= self.close_after:
                    # hang up mid-job with unread data: the client sees a reset
                    if self.reset_delay:
                        time.sleep(self.reset_delay)
                    conn.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, b"\x01\x00\x00\x00\x00\x00\x00\x00")
                    return
                # answer real-time status / ID requests that arrive before the job (ESC @)
                while scanned + 3 <= len(data) and not data[:scanned].count(b"\x1b\x40"):
                    cmd = bytes(data[scanned:scanned + 3])
                    if cmd[:2] == b"\x10\x04" and not self.silent:
                        conn.sendall(bytes([self.status[cmd[2]]]))
                        scanned += 3
                    elif cmd[:2] == b"\x1d\x49" and not self.silent:
                        text = {67: self.model, 65: self.firmware, 66: b"BIXOLON"}.get(cmd[2], b"")
                        conn.sendall(b"\x5f" + text + b"\x00")
                        scanned += 3
                    elif cmd[:2] in (b"\x10\x04", b"\x1d\x49"):
                        scanned += 3
                    else:
                        break
            # after the client's FIN: give it time to close, then see whether it reset the
            # connection (close() with unread data sends RST instead of a normal close)
            if self.late_reply:
                time.sleep(escpos_transport.DRAIN_QUIET + 0.4)
                self.clean_close.append(conn.getsockopt(socket.SOL_SOCKET, socket.SO_ERROR) == 0)
        except OSError:
            pass
        finally:
            conn.close()
            self.received.append(bytes(data))
            self.done.set()

    def wait(self):
        assert self.done.wait(10)

    def release(self):
        """End a stalled connection (stall_after)."""
        self.released.set()

    def close(self):
        self.release()
        try:
            self.sock.shutdown(socket.SHUT_RDWR)  # wakes the accept() thread and stops listening
        except OSError:
            pass
        self.sock.close()
