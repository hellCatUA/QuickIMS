"""Internal codes (what our QR labels encode) and normalization of scanned values."""

from __future__ import annotations

import re
import secrets

from sqlalchemy import exists, select
from sqlalchemy.orm import Session

from ..models import CodeReservation, CodeSequence, Item, Location

CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"  # no I, L, O, U: easy to read aloud
PREFIX_RE = re.compile(r"^[A-Z0-9][A-Z0-9_.\-]{0,15}$")
CODE_RE = re.compile(r"^[A-Z0-9][A-Z0-9_.\-]{1,63}$")
AIM_RE = re.compile(r"^\][A-Za-z][0-9A-Za-z]")
_CONTROL_RE = re.compile(r"[\x00-\x1f\x7f]")
_MAC_RE = re.compile(r"^[0-9A-F]{2}([:\-.]?[0-9A-F]{2}){5}$")
_GS = "\x1d"

# AIM symbology identifiers that mean "GS1 data follows"
_GS1_AIM = {"]C1", "]e0", "]d2", "]Q3", "]J1"}

# GS1 application identifiers we understand: AI -> fixed length (None = variable, ends at GS)
_GS1_AIS = {
    "00": 18, "01": 14, "02": 14, "10": None, "11": 6, "12": 6, "13": 6, "15": 6, "16": 6,
    "17": 6, "20": 2, "21": None, "22": None, "240": None, "241": None, "250": None,
    "251": None, "30": None, "37": None, "400": None, "401": None, "402": 17, "403": None,
    "410": 13, "411": 13, "412": 13, "413": 13, "414": 13, "420": None, "421": None,
    "422": 3, "8004": None, "8005": 6, "8008": None, "90": None, "91": None, "92": None,
    "93": None, "94": None, "95": None, "96": None, "97": None, "98": None, "99": None,
}
GS1_NAMES = {"00": "SSCC", "01": "GTIN", "10": "Batch/lot", "11": "Production date", "17": "Expiry date",
             "21": "Serial number", "240": "Additional product id", "250": "Secondary serial", "400": "Order number",
             "420": "Ship-to postal code", "8004": "GIAI (asset id)"}


def normalize_code(value: str) -> str:
    return re.sub(r"\s+", "", value or "").upper()


def valid_prefix(prefix: str) -> bool:
    return prefix == "" or bool(PREFIX_RE.match(prefix))


def valid_code(code: str) -> bool:
    return bool(CODE_RE.match(code))


def code_in_use(db: Session, code: str) -> bool:
    return bool(
        db.scalar(select(exists().where(Item.code == code)))
        or db.scalar(select(exists().where(Location.code == code)))
    )


def is_reserved(db: Session, code: str) -> bool:
    return db.get(CodeReservation, code) is not None


def generate_code(db: Session, prefix: str = "", mode: str = "random", length: int = 7) -> str:
    prefix = (prefix or "").upper()
    length = max(3, min(int(length or 7), 16))
    if mode == "sequential":
        seq = db.get(CodeSequence, prefix)
        if seq is None:
            seq = CodeSequence(prefix=prefix, next_value=1)
            db.add(seq)
            db.flush()
        for _ in range(100000):
            value = f"{prefix}{seq.next_value:0{length}d}"
            seq.next_value += 1
            if not code_in_use(db, value) and not is_reserved(db, value):
                db.flush()
                return value
        raise RuntimeError("Could not allocate a sequential code")
    for _ in range(64):
        value = prefix + "".join(secrets.choice(CROCKFORD) for _ in range(length))
        if not code_in_use(db, value) and not is_reserved(db, value):
            return value
    raise RuntimeError("Could not allocate a unique code; increase the code length")


def claim_code(db: Session, code: str) -> str:
    """Validate a code supplied by the user (e.g. a pre-printed label)."""
    code = normalize_code(code)
    if not valid_code(code):
        raise ValueError("Codes may only contain A-Z, 0-9 and . _ - (max 64 characters)")
    if code_in_use(db, code):
        raise ValueError(f"Code {code} is already used")
    reservation = db.get(CodeReservation, code)
    if reservation is not None:
        db.delete(reservation)
    return code


# ---- scanned value handling -------------------------------------------------------------

def strip_aim(value: str) -> tuple[str | None, str]:
    if AIM_RE.match(value):
        return value[:3], value[3:]
    return None, value


def gtin_ok(digits: str) -> bool:
    if not digits.isdigit() or len(digits) not in (8, 12, 13, 14):
        return False
    body, check = digits[:-1], int(digits[-1])
    total = sum(int(d) * (3 if i % 2 == 0 else 1) for i, d in enumerate(reversed(body)))
    return (10 - total % 10) % 10 == check


def gtin14(value: str) -> str | None:
    v = value.strip()
    return v.zfill(14) if gtin_ok(v) else None


def parse_gs1(value: str, aim: str | None = None) -> dict[str, str]:
    """Parse a GS1 element string ("01...21..." with GS separators, or "(01)...(21)...")."""
    text = value.strip()
    if text.startswith("("):
        out: dict[str, str] = {}
        for ai, data in re.findall(r"\((\d{2,4})\)([^(]*)", text):
            out[ai] = data.strip()
        return out
    if aim not in _GS1_AIM and _GS not in text:
        return {}
    out = {}
    i = 0
    text = text.lstrip(_GS)
    while i < len(text):
        ai = next((text[i:i + n] for n in (2, 3, 4) if text[i:i + n] in _GS1_AIS), None)
        if ai is None:
            break
        i += len(ai)
        length = _GS1_AIS[ai]
        if length is None:
            end = text.find(_GS, i)
            end = len(text) if end == -1 else end
            out[ai] = text[i:end]
            i = end + 1
        else:
            out[ai] = text[i:i + length]
            i += length
            if i < len(text) and text[i] == _GS:
                i += 1
    return out


def normalize_identifier(value: str, kind: str = "other") -> str:
    """Canonical form used to store and match identifiers.

    - MAC addresses: 12 hex digits without separators
    - valid GTIN/EAN/UPC numbers: zero-padded to 14 digits (UPC-A == EAN-13 == GTIN-14)
    - everything else: upper case without whitespace
    """
    v = re.sub(r"\s+", "", value or "").upper()
    if kind == "mac":
        compact = re.sub(r"[:\-.]", "", v)
        return compact if re.fullmatch(r"[0-9A-F]{12}", compact) else v
    if v.isdigit():
        return gtin14(v) or v
    if _MAC_RE.match(v):
        compact = re.sub(r"[:\-.]", "", v)
        if re.fullmatch(r"[0-9A-F]{12}", compact):
            return compact
    return v


def identifier_variants(value: str) -> list[str]:
    """All canonical forms a scanned value may have been stored under."""
    v = re.sub(r"\s+", "", value or "").upper()
    out = [normalize_identifier(v), normalize_identifier(v, "mac"), v]
    return [x for i, x in enumerate(out) if x and x not in out[:i]]


def scan_candidates(raw: str) -> dict:
    """Everything a scanned string could mean, for lookup."""
    text = (raw or "").strip("\r\n\t ")
    aim, body = strip_aim(text)
    gs1 = parse_gs1(body, aim)
    plain = _CONTROL_RE.sub("", body).strip()
    values: list[str] = []

    def add(v: str | None):
        if v:
            for n in identifier_variants(v):
                if n not in values:
                    values.append(n)

    add(plain)
    if gs1:
        add(gs1.get("01"))
        add(gs1.get("21"))
        add(gs1.get("8004"))
        add(gs1.get("00"))
    if " " in plain:
        add(plain.replace(" ", ""))
    return {"raw": raw, "aim": aim, "text": plain, "gs1": gs1, "values": values, "internal": normalize_code(plain)}
