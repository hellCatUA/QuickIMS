"""Sending ESC/POS jobs to BIXOLON SRP printers: raw TCP (port 9100) and a USB device file.

TCP: the Ethernet/WLAN cards (IFJ-E, IFJ-EL, IFJ-WDa) take raw jobs on port 9100 and serve one host
at a time - "Other host devices are restricted to use a printer if one host device keep connecting
to a printer" [Network Connection Manual V1.04 p.55]. The factory Inactivity Time is 0 on LAN (the
IFJ-EL never closes an idle connection itself) and 10 s on WLAN [same manual p.51; seconds, 0 = off:
BIXOLON Utility for Windows V1.10 p.21, p.26]; it is not stated for the IFJ-E. So: one short
connection per job, a couple of connect retries while another computer is printing, and always close.

Status (real-time, answered even while the printer is offline) [Command Manual V1.02 p.13-15]:
  DLE EOT n = 10 04 n, one byte back. Bits 1 and 4 are fixed 1, bits 0 and 7 fixed 0, so a valid
  reply has (b & 0x93) == 0x12.
  n=2 (off-line status): 0x04 cover open, 0x08 paper fed by the FEED button, 0x20 printing stopped
      at paper end, 0x40 error.
  n=3 (error status): 0x08 autocutter error.
  n=4 (paper roll sensor): 0x60 paper end (0x0C "near end" - that sensor is on receipt models only).
Printer ID [Command Manual V1.02 p.99-100]: GS I n = 1D 49 n with n=65 firmware version,
  66 manufacturer, 67 printer model; reply 0x5F + 0..15 bytes + 0x00.
BIXOLON does not say that the network cards send these replies back on the 9100 socket, so no reply
means "status unknown" (we print anyway), never an error.
A job counts as delivered only once the printer has acknowledged every byte (TCP ACK, read on Linux
with TIOCOUTQ): a printer that hangs up or stops reading in the middle of a job is an error, not a print.
"""

from __future__ import annotations

import errno
import logging
import os
import re
import select
import socket
import struct
import time

from . import escpos

try:  # Linux: TIOCOUTQ on a TCP socket (= SIOCOUTQ) gives the bytes the peer has not acknowledged yet
    import fcntl
    import termios

    _OUTQ = termios.TIOCOUTQ
except (ImportError, AttributeError):  # pragma: no cover - not a POSIX system
    fcntl = None
    _OUTQ = None

log = logging.getLogger("quickims.printing")

CONNECT_TIMEOUT = 5.0  # per try; the job timeout applies once connected
RETRY_DELAYS = (1.0, 2.0)  # 2 more tries: the printer may be busy with another host
STATUS_BUDGET = 1.5  # seconds for all three DLE EOT replies
ID_BUDGET = 1.5
DRAIN_QUIET = 1.0
DRAIN_MAX = 5.0
ACK_POLL = 0.02  # seconds between looks at the send queue while the printer acknowledges the job
CHUNK = 4096

COVER_OPEN = "The printer cover is open. Close it and try again."
PAPER_END = "The printer is out of paper. Load a new roll and try again."
CUTTER_ERROR = ("The printer reports a cutter error. Switch it off and on again; if paper is jammed, "
                "remove it as described under 'Paper Jam' in the printer manual (do not force the cover open).")
GENERAL_ERROR = "The printer reports an error (cover, paper or cutter). Check the printer and try again."


class PrinterStatusError(Exception):
    """The printer answered, and it is not ready (cover open, out of paper, cutter error)."""

    def __init__(self, message: str, status: dict | None = None):
        super().__init__(message)
        self.message = message
        self.status = status


class PrinterTransportError(Exception):
    """The job could not be delivered (no connection, device missing, timeout ...)."""

    def __init__(self, message: str):
        super().__init__(message)
        self.message = message


# ---- status bytes (pure) ------------------------------------------------------------------

def valid_status_byte(b: int) -> bool:
    return (b & 0x93) == 0x12


def parse_status(replies: dict[int, int]) -> dict:
    """{2: byte, 3: byte, 4: byte} -> flags; a flag is None when that query got no answer."""
    b2, b3, b4 = replies.get(2), replies.get(3), replies.get(4)
    st: dict = {
        "cover_open": None if b2 is None else bool(b2 & 0x04),
        "feed_button": None if b2 is None else bool(b2 & 0x08),
        "paper_end": None,
        "cutter_error": None if b3 is None else bool(b3 & 0x08),
        "error": None if b2 is None else bool(b2 & 0x40),
        "raw": " ".join("--" if b is None else f"{b:02X}" for b in (b2, b3, b4)),
    }
    if b2 is not None or b4 is not None:
        st["paper_end"] = bool((b2 or 0) & 0x20) or bool((b4 or 0) & 0x60)
    return st


def status_problem(st: dict | None) -> str | None:
    if not st:
        return None
    if st.get("cover_open"):
        return COVER_OPEN
    if st.get("paper_end"):
        return PAPER_END
    if st.get("cutter_error"):
        return CUTTER_ERROR
    if st.get("error"):
        return GENERAL_ERROR
    return None


# ---- TCP ----------------------------------------------------------------------------------

def connect(host: str, port: int, *, timeout: float = 15.0, retry_delays=None, sleep=None) -> socket.socket:
    """Connect, retrying (after 1 s and 2 s) only when refused or timed out (busy with another host)."""
    delays = RETRY_DELAYS if retry_delays is None else retry_delays
    sleep = sleep or time.sleep
    last: OSError | None = None
    for attempt, delay in enumerate((0.0, *delays)):
        if delay:
            sleep(delay)
        try:
            sock = socket.create_connection((host, int(port)), timeout=min(timeout, CONNECT_TIMEOUT))
        except (ConnectionRefusedError, TimeoutError) as exc:
            last = exc
            log.info("Printer %s:%s: connect attempt %d failed (%s)", host, port, attempt + 1, exc)
            continue
        sock.settimeout(timeout)
        return sock
    assert last is not None
    raise last


def _read_valid_byte(sock: socket.socket, deadline: float) -> int | None:
    while True:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return None
        sock.settimeout(remaining)
        try:
            data = sock.recv(1)
        except (TimeoutError, BlockingIOError):
            return None
        if not data:
            raise PrinterTransportError("The printer closed the connection - it may be busy with another computer")
        if valid_status_byte(data[0]):
            return data[0]
        # anything else (e.g. stray Automatic Status Back bytes) is skipped


def query_status(sock: socket.socket, budget: float | None = None) -> dict | None:
    """Ask DLE EOT 2, 3, 4 one after the other. None when the printer does not answer at all."""
    deadline = time.monotonic() + (STATUS_BUDGET if budget is None else budget)
    replies: dict[int, int] = {}
    for n in (2, 3, 4):
        sock.sendall(bytes([0x10, 0x04, n]))
        b = _read_valid_byte(sock, deadline if n == 2 else max(deadline, time.monotonic() + 0.5))
        if b is None:
            break
        replies[n] = b
    if not replies:
        return None
    return parse_status(replies)


def query_id(sock: socket.socket, n: int, budget: float | None = None) -> str | None:
    """GS I n -> text between the 0x5F header and the terminating 0x00."""
    sock.sendall(bytes([0x1D, 0x49, n]))
    deadline = time.monotonic() + (ID_BUDGET if budget is None else budget)
    started, text = False, bytearray()
    while True:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return None
        sock.settimeout(remaining)
        try:
            data = sock.recv(1)
        except (TimeoutError, BlockingIOError):
            return None
        if not data:
            return None
        b = data[0]
        if not started:
            started = b == 0x5F
            continue
        if b == 0x00:
            return text.decode("ascii", "replace").strip() or None
        text.append(b)
        if len(text) > 32:
            return None


def _unacked(sock: socket.socket) -> int | None:
    """Bytes of what we sent that the printer has not acknowledged (TCP ACK) yet; None where the
    system cannot tell (not Linux). Linux keeps this count after a reset as well."""
    if _OUTQ is None:
        return None
    try:
        return struct.unpack("i", fcntl.ioctl(sock.fileno(), _OUTQ, b"\0\0\0\0"))[0]
    except OSError:
        return None


def _wait_delivered(sock: socket.socket, where: str, size: int, timeout: float) -> None:
    """Wait until the printer has acknowledged the whole job.

    sendall() returns as soon as the job is in our own send buffer, which holds a label-sized job
    completely; a printer that resets the connection or stops reading after that would otherwise look
    like a successful print. The printer acknowledges bytes as it takes them into its buffer, so
    ``timeout`` is the longest time without progress (like the USB path). A reset after everything
    was acknowledged is harmless (the job arrived). Where the count is unavailable, nothing is checked.
    """
    left = _unacked(sock)
    if left is None:
        return
    last, since = left, time.monotonic()
    while left > 0:
        err = sock.getsockopt(socket.SOL_SOCKET, socket.SO_ERROR)
        done = max(0, size - left)
        if err:
            raise PrinterTransportError(
                f"The printer at {where} closed the connection before the whole job arrived ({done} of {size} bytes, "
                f"{os.strerror(err).lower()}) - check what was printed before trying again"
            )
        now = time.monotonic()
        if left < last:
            last, since = left, now
        elif now - since >= timeout:
            raise PrinterTransportError(
                f"The printer at {where} stopped taking data after {done} of {size} bytes for {timeout:g} s - is it "
                "out of paper or is the cover open? Check what was printed before trying again"
            )
        time.sleep(ACK_POLL)
        left = _unacked(sock)
        if left is None:
            return


def _finish(sock: socket.socket) -> None:
    """Half-close, then read until EOF or 1 s of quiet: closing with unread bytes in our receive
    buffer would make the stack send RST, which can drop what the printer has not processed yet."""
    try:
        sock.shutdown(socket.SHUT_WR)
    except OSError:
        return
    end = time.monotonic() + DRAIN_MAX
    while time.monotonic() < end:
        sock.settimeout(DRAIN_QUIET)
        try:
            if not sock.recv(4096):
                return
        except (TimeoutError, BlockingIOError):
            return
        except OSError:
            return


def _sendall(sock: socket.socket, payload: bytes, timeout: float) -> None:
    # Chunked so the timeout means "no progress for that long": a long job drains slowly through
    # the printer's 4 KB receive buffer and must not time out just because it is long.
    view = memoryview(payload)
    for pos in range(0, len(view), CHUNK):
        sock.settimeout(timeout)
        sock.sendall(view[pos:pos + CHUNK])


def send_tcp(host: str, port: int, payload: bytes, *, timeout: float = 15.0, status_check: bool = True,
             retry_delays=None, sleep=None) -> dict:
    """Send one job. Returns {"status": dict | None}. Raises PrinterStatusError (printer not ready,
    nothing was sent) or PrinterTransportError. Never retries once job bytes went out."""
    where = f"{host}:{port}"
    try:
        sock = connect(host, port, timeout=timeout, retry_delays=retry_delays, sleep=sleep)
    except OSError as exc:
        raise PrinterTransportError(f"Could not connect to the printer at {where} {_connect_error(exc)}") from exc
    status = None
    try:
        if status_check:
            try:
                status = query_status(sock)
            except OSError as exc:
                raise PrinterTransportError(f"Connection to {where} failed while asking for the status ({_reason(exc)})") from exc
            if status is None:
                log.info("Printer %s did not answer the status request; printing anyway (status unknown)", where)
            problem = status_problem(status)
            if problem:
                raise PrinterStatusError(problem, status)
        try:
            _sendall(sock, payload, timeout)
        except OSError as exc:
            raise PrinterTransportError(
                f"Sending to {where} failed after the job had started ({_reason(exc)}) - check what was printed before trying again"
            ) from exc
        _wait_delivered(sock, where, len(payload), timeout)
        _finish(sock)
    finally:
        sock.close()
    return {"status": status}


def check_tcp(host: str, port: int, *, timeout: float = 15.0, retry_delays=None, sleep=None) -> dict:
    """Connect, ask the status and the model/firmware (GS I 67 / GS I 65). Prints nothing."""
    where = f"{host}:{port}"
    base = {"ok": False, "reachable": False, "status": None, "model": None, "firmware": None}
    try:
        sock = connect(host, port, timeout=timeout, retry_delays=retry_delays, sleep=sleep)
    except OSError as exc:
        return {**base, "message": f"Cannot connect to {where} {_connect_error(exc)}"}
    try:
        try:
            status = query_status(sock)
            model = firmware = None
            if status is not None and not status_problem(status):
                # GS I is not a real-time command: an offline printer would not answer it
                model = query_id(sock, 67)
                firmware = query_id(sock, 65)
        except (OSError, PrinterTransportError) as exc:
            reason = exc.message if isinstance(exc, PrinterTransportError) else _reason(exc)
            return {**base, "reachable": True, "message": f"Connected to {where}, but the connection failed ({reason})"}
        _finish(sock)
    finally:
        sock.close()
    out = {**base, "reachable": True, "status": status, "model": model, "firmware": firmware}
    if status is None:
        return {**out, "ok": True, "message": f"Connected to {where}. The printer did not answer the status request, "
                                              "so its status is unknown (printing still works)."}
    problem = status_problem(status)
    if problem:
        return {**out, "message": problem}
    name = model or "The printer"
    fw = f", firmware {firmware}" if firmware else ""
    return {**out, "ok": True, "message": f"{name} at {where} is ready{fw}"}


# Nothing answers at that address: no reply in time, or no route (the host is down or the address is
# not in use). Linux reports EHOSTUNREACH once its ARP requests for a host on the same network get no answer.
NO_ANSWER = (errno.EHOSTUNREACH, errno.ENETUNREACH, getattr(errno, "EHOSTDOWN", errno.EHOSTUNREACH))
NO_ANSWER_ADVICE = (". Is the printer switched on, does it have a network (Ethernet or Wi-Fi) card, and is the address "
                    "right? Print its network settings (see \"SRP-S300 setup\") and compare.")


def _reason(exc: BaseException) -> str:
    if isinstance(exc, TimeoutError):
        return "timed out"
    if isinstance(exc, ConnectionRefusedError):
        return "connection refused - is another computer printing, or is it the wrong port or address?"
    if isinstance(exc, OSError) and exc.strerror:
        return exc.strerror
    return str(exc) or exc.__class__.__name__


def _no_answer(exc: BaseException) -> bool:
    return isinstance(exc, TimeoutError) or (isinstance(exc, OSError) and exc.errno in NO_ANSWER)


def _connect_error(exc: BaseException) -> str:
    """Why connecting failed, with the next steps when nothing answers at the printer's address."""
    if isinstance(exc, TimeoutError):
        return "(no answer)" + NO_ANSWER_ADVICE
    return f"({_reason(exc)})" + (NO_ANSWER_ADVICE if _no_answer(exc) else "")


# ---- USB device file (usblp: /dev/usb/lp0) --------------------------------------------------

def usb_error_message(path: str, exc: OSError) -> str:
    code = exc.errno
    if code == errno.ENOENT:
        return (f"No printer at {path} - is it plugged in and switched on, and passed into the container "
                "(USB_PRINTER in docker-compose.yml, see docs/printing.md)?")
    if code == errno.EACCES:
        return f"No permission to write to {path} - add the device's group with EXTRA_GIDS (see docs/printing.md)"
    if code == errno.EPERM:  # the container's device rules (cgroup) do not include this device
        m = re.fullmatch(r"/dev/(usb/)?lp(\d+)", path)  # USB printers: char 180, N; parallel ports: char 6, N
        rule = f'add "c {180 if m[1] else 6}:{m[2]} rmw" to' if m else "allow it with"
        return f"The container may not use {path} - {rule} device_cgroup_rules in docker-compose.yml (see docs/printing.md)"
    if code == errno.EBUSY:
        return f"{path} is busy - another program (for example CUPS) is using the printer"
    if code in (errno.ENODEV, errno.ENXIO):  # the device file is there, no printer behind it
        return f"No printer is connected at {path} - is it switched on and plugged into the QuickIMS server?"
    if code == errno.ENOSPC:
        return f"The printer at {path} is out of paper"
    if code == errno.EIO:
        return f"Write error on {path} - check the cable and that the printer is switched on"
    return f"Could not write to {path} ({exc.strerror or exc})"


def _usb_path(path: str) -> str:
    if not escpos.valid_device_path(path):
        raise PrinterTransportError(f"{path!r} is not a printer device (use /dev/usb/lp0 or similar)")
    return path


def send_usb(path: str, payload: bytes, *, timeout: float = 15.0) -> None:
    """Write a job to a printer device file without ever blocking for good.

    O_NONBLOCK + select(): usblp makes a writer wait while the printer does not take data (paper
    out, cover open), so ``timeout`` is the longest time without progress. After the last chunk we
    wait until the device is writable again: usblp cancels a still-running transfer on close, which
    would lose the end of the job (with the cut command).
    """
    _usb_path(path)
    try:
        fd = os.open(path, os.O_WRONLY | os.O_NONBLOCK | getattr(os, "O_CLOEXEC", 0))
    except OSError as exc:
        raise PrinterTransportError(usb_error_message(path, exc)) from exc
    try:
        view = memoryview(payload)
        pos = 0
        last_progress = time.monotonic()
        while True:
            remaining = timeout - (time.monotonic() - last_progress)
            if remaining <= 0:
                where = "while finishing the job" if pos >= len(view) else f"after {pos} of {len(view)} bytes"
                raise PrinterTransportError(
                    f"The printer at {path} stopped taking data {where} for {timeout:g} s - is it out of paper or is the cover open?"
                )
            _, writable, _ = select.select([], [fd], [], remaining)
            if not writable:
                continue
            if pos >= len(view):
                return  # the last transfer has completed
            try:
                n = os.write(fd, view[pos:pos + CHUNK])
            except (BlockingIOError, InterruptedError):
                continue
            except OSError as exc:
                raise PrinterTransportError(usb_error_message(path, exc)) from exc
            if n > 0:
                pos += n
                last_progress = time.monotonic()
    finally:
        os.close(fd)


def check_usb(path: str) -> dict:
    """The device exists, we may write to it and nobody else has it open. Prints nothing."""
    try:
        _usb_path(path)
    except PrinterTransportError as exc:
        return {"ok": False, "message": exc.message}
    if not os.path.exists(path):
        return {"ok": False, "message": usb_error_message(path, FileNotFoundError(errno.ENOENT, "No such file"))}
    if not os.access(path, os.W_OK):
        return {"ok": False, "message": usb_error_message(path, PermissionError(errno.EACCES, "Permission denied"))}
    try:
        fd = os.open(path, os.O_WRONLY | os.O_NONBLOCK | getattr(os, "O_CLOEXEC", 0))
    except OSError as exc:
        return {"ok": False, "message": usb_error_message(path, exc)}
    os.close(fd)
    return {"ok": True, "message": f"{path} is present and writable"}
