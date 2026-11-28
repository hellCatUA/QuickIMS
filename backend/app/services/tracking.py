"""Carrier tracking-number detection (USPS, UPS, FedEx, DHL, UPU S10).

Definitions come from jkeen/tracking_number_data (MIT), vendored in app/data/couriers.
The same JSON is bundled into the web app, which runs an identical detector offline
(frontend/src/lib/tracking.js) - keep both in sync.

Carrier labels often carry 2D codes (UPS MaxiCode, FedEx PDF417) in the ANSI MH10.8.3
"[)>" format; we split those on GS/RS separators and look for a tracking number inside.
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path
from typing import Any

DATA_DIR = Path(__file__).resolve().parent.parent / "data" / "couriers"
COURIER_FILES = ("ups", "usps", "fedex", "dhl", "s10")
CARRIER_KEYS = {"ups": "ups", "usps": "usps", "fedex": "fedex", "dhl": "dhl"}

# How distinctive a format is. "weak" formats (no checksum, generic shape) are only
# suggested when nothing else matched, because e.g. HP serial numbers start with "CN".
STRENGTH = {
    "ups": "strong",
    "usps_impb_n": "strong",
    "usps_impb_c": "strong",
    "usps_legacy": "strong",
    "fedex_34": "strong",
    "fedex_astra_32": "strong",
    "fedex_ground_gsn": "strong",
    "fedex_ground_96": "strong",
    "s10": "strong",
    "dhl_express_piece_id": "medium",
    "dhl_ecommerce": "weak",
    "dhl_ecommerce_14": "weak",
}
_RANK = {"strong": 0, "medium": 1, "weak": 2}
_PY_NAMED_GROUP = re.compile(r"\(\?<(?=[A-Za-z_])")
_SEPARATORS = re.compile(r"[\x1c\x1d\x1e\x04]")
_MAX_LEN = 200


@dataclass
class _Format:
    courier_code: str
    courier_name: str
    id: str
    name: str
    regex: re.Pattern
    validation: dict
    additional: list
    url: str | None


@lru_cache(maxsize=1)
def _formats() -> list[_Format]:
    out: list[_Format] = []
    for fname in COURIER_FILES:
        data = json.loads((DATA_DIR / f"{fname}.json").read_text(encoding="utf-8"))
        for t in data["tracking_numbers"]:
            rx = t["regex"] if isinstance(t["regex"], str) else "".join(t["regex"])
            fid = t.get("id") or re.sub(r"[^a-z0-9]+", "_", t["name"].lower()).strip("_")
            out.append(
                _Format(
                    courier_code=data["courier_code"],
                    courier_name=data["name"],
                    id=fid,
                    name=t["name"],
                    regex=re.compile(_PY_NAMED_GROUP.sub("(?P<", rx)),
                    validation=t.get("validation") or {},
                    additional=t.get("additional") or [],
                    url=t.get("tracking_url"),
                )
            )
    return out


# ---- checksum algorithms (see CHECKSUM_ALGORITHMS.md in tracking_number_data) ----------

def _mod10(seq: str, check: str, evens_multiplier=None, odds_multiplier=None, reverse=False, **_) -> bool:
    chars = list(seq)[::-1] if reverse else list(seq)
    total = 0
    for i, c in enumerate(chars):
        x = int(c) if c.isdigit() else (ord(c[0]) - 3) % 10
        if odds_multiplier is not None and i % 2 == 1:
            x *= int(odds_multiplier)
        elif evens_multiplier is not None and i % 2 == 0:
            x *= int(evens_multiplier)
        total += x
    digit = total % 10
    if digit:
        digit = 10 - digit
    return str(digit) == check


def _mod7(seq: str, check: str, **_) -> bool:
    return seq.isdigit() and int(seq) % 7 == int(check)


def _s10(seq: str, check: str, weightings=(8, 6, 4, 2, 3, 5, 9, 7), **_) -> bool:
    total = sum(int(a) * b for a, b in zip(seq, weightings) if a.isdigit())
    rem = total % 11
    digit = 0 if rem == 1 else 5 if rem == 0 else 11 - rem
    return str(digit) == check


def _sum_product(seq: str, check: str, weightings=(), modulo1=11, modulo2=10, **_) -> bool:
    total = sum(int(a) * b for a, b in zip(seq, weightings) if a.isdigit())
    return str(total % int(modulo1) % int(modulo2)) == check


def _luhn(seq: str, check: str, **_) -> bool:
    digits = [int(c) for c in seq + check if c.isdigit()]
    total = 0
    for i, d in enumerate(reversed(digits)):
        if i % 2 == 1:
            d *= 2
            if d > 9:
                d -= 9
        total += d
    return total % 10 == 0


_CHECKSUMS = {
    "mod10": _mod10,
    "mod7": _mod7,
    "s10": _s10,
    "sum_product_with_weightings_and_modulo": _sum_product,
    "luhn": _luhn,
}


def _lookup_match(entry: dict, value: str) -> bool:
    if "matches" in entry:
        return value == entry["matches"]
    if "matches_regex" in entry:
        return re.match(entry["matches_regex"], value) is not None
    return False


def _additional(fmt: _Format, groups: dict[str, str]) -> dict[str, dict]:
    found: dict[str, dict] = {}
    for add in fmt.additional:
        value = groups.get(add.get("regex_group_name", ""))
        if value is None:
            continue
        for entry in add.get("lookup", []):
            if _lookup_match(entry, value):
                found[add["name"]] = entry
                break
    return found


def _tracking_number(fmt: _Format, cleaned: str, groups: dict[str, str]) -> str:
    serial_check = groups.get("SerialNumber", "") + groups.get("CheckDigit", "")
    if fmt.id in ("fedex_34", "fedex_ground_gsn"):
        return cleaned[-12:]  # tracking number is in the last twelve digits
    if fmt.id == "fedex_astra_32":
        return serial_check  # positions 17-28 hold the Express tracking number
    if groups.get("RoutingApplicationId"):
        return serial_check  # USPS: drop "420" + ZIP routing prefix
    return cleaned


def _match_format(fmt: _Format, text: str) -> dict | None:
    m = fmt.regex.fullmatch(text)
    if not m:
        return None
    groups = {k: re.sub(r"\s+", "", v) for k, v in m.groupdict().items() if v is not None}
    serial = groups.get("SerialNumber", "")
    check = groups.get("CheckDigit", "")
    validation = fmt.validation
    snf = validation.get("serial_number_format") or {}
    prepend = snf.get("prepend_if")
    if prepend and re.match(prepend.get("matches_regex", "$^"), serial):
        serial = prepend.get("content", "") + serial
    checksum = validation.get("checksum")
    verified = False
    if checksum:
        func = _CHECKSUMS.get(checksum.get("name"))
        if func is None:
            return None
        params = {k: v for k, v in checksum.items() if k != "name"}
        if not check or not func(serial, check, **params):
            return None
        verified = True
    extra = _additional(fmt, groups)
    for needed in (validation.get("additional") or {}).get("exists", []):
        if needed not in extra:
            return None
    cleaned = re.sub(r"\s+", "", text)
    return {"groups": groups, "extra": extra, "verified": verified, "cleaned": cleaned}


def _url(fmt: _Format, number: str, groups: dict, cfg: Any | None) -> str | None:
    carrier = CARRIER_KEYS.get(fmt.courier_code)
    if fmt.courier_code == "s10" and groups.get("CountryCode") == "US":
        carrier = "usps"
    template = None
    if carrier and cfg is not None:
        template = cfg.get(f"tracking_url_{carrier}")
    if template:
        return template.replace("{n}", number)
    if fmt.url:
        return fmt.url.replace("%s", number).replace("http://", "https://", 1)
    if carrier == "fedex":
        return f"https://www.fedex.com/fedextrack/?trknbr={number}"
    return None


def detect(raw: str, cfg: Any | None = None) -> list[dict]:
    """Return possible tracking numbers in ``raw`` (best first)."""
    if not raw:
        return []
    text = raw.strip()
    if text.startswith("]") and len(text) > 3:  # AIM symbology identifier
        text = text[3:]
    candidates: list[str] = []
    if _SEPARATORS.search(text) or text.startswith("[)>"):
        candidates.extend(p.strip() for p in _SEPARATORS.split(text) if p.strip())
        candidates.append(_SEPARATORS.sub("", text))
    else:
        candidates.append(text)
    results: list[dict] = []
    seen: set[tuple[str, str]] = set()
    for cand in candidates:
        cand = cand.upper()[:_MAX_LEN]
        if len(cand) < 8:
            continue
        for fmt in _formats():
            hit = _match_format(fmt, cand)
            if hit is None:
                continue
            number = _tracking_number(fmt, hit["cleaned"], hit["groups"])
            key = (fmt.courier_code, number)
            if key in seen:
                continue
            seen.add(key)
            strength = STRENGTH.get(fmt.id, "medium" if hit["verified"] else "weak")
            service = hit["extra"].get("Service Type", {}).get("name")
            courier = hit["extra"].get("Courier", {})
            carrier = CARRIER_KEYS.get(fmt.courier_code) or ("usps" if courier.get("matches") == "US" else fmt.courier_code)
            results.append(
                {
                    "carrier": carrier,
                    "carrier_name": courier.get("courier") or fmt.courier_name,
                    "format": fmt.id,
                    "format_name": fmt.name,
                    "tracking_number": number,
                    "service": service,
                    "verified": hit["verified"],
                    "strength": strength,
                    "url": _url(fmt, number, hit["groups"], cfg),
                }
            )
    results.sort(key=lambda r: (_RANK[r["strength"]], not r["verified"]))
    return results


def normalize_tracking(value: str) -> str:
    return re.sub(r"\s+", "", value or "").upper()
