"""Scan rules (design F3a): which part of a scanned code goes into which field.

The device runs the rules (frontend/src/lib/scan/rules.js) in ``sort_order``; the first rule that fits a
scan fills its fields. The server only stores, checks and serves them (``GET /api/scan-rules`` and the
bootstrap): it never parses scans. A rule::

    {"name": "Serial number after S/N", "enabled": true, "type_ids": [],   # [] = every item type
     "outputs": [                                                          # 1-10 values
       {"ref": "ident.serial",                                             # f.<key> | ident.<kind> | ignore
        "from": {"kind": "after", "texts": ["S/N", "SN", "Serial"], "stop": "end", "ai": "", "key": "",
                 "index": 1, "sep": "auto", "pattern": "", "case": false},
        "check": {"kind": "any", "text": "", "min": 0, "max": 0},
        "clean": {"nospace": true, "upper": false, "nosep": false, "mac": ""},
        "optional": false}]}

``normalize_rule()`` fills missing keys with these defaults, drops unknown keys and raises RuleError
with one message per value ({"Value 2": "choose a GS1 element"}).
"""

from __future__ import annotations

import copy
import re
from typing import Any

from ..models import ScanRule

REF_RE = re.compile(r"^(f\.[a-z][a-z0-9_]{0,63}|ident\.[a-z][a-z0-9_]{0,31}|ignore)$")
AI_RE = re.compile(r"^\d{2,4}$")
FROM_KINDS = ("all", "after", "gs1", "key", "part", "regex")
STOPS = ("end", "space")
SEPARATORS = ("auto", "newline", ";", ",", "|", "tab", "space", "/")
CHECK_KINDS = ("any", "mac", "digits", "alnum", "prefix")
MAC_FORMATS = ("", "colon", "plain", "dot")
MAX_NAME = 150
MAX_OUTPUTS = 10
MAX_TEXTS = 5
MAX_TEXT = 40
MAX_PATTERN = 200
MAX_LENGTH = 255
MAX_PART = 20

DEFAULT_OUTPUT = {
    "ref": "ident.serial",
    "from": {"kind": "all", "texts": [], "stop": "end", "ai": "", "key": "", "index": 1, "sep": "auto",
             "pattern": "", "case": False},
    "check": {"kind": "any", "text": "", "min": 0, "max": 0},
    "clean": {"nospace": True, "upper": False, "nosep": False, "mac": ""},
    "optional": False,
}


class RuleError(ValueError):
    def __init__(self, errors: dict[str, str]):
        super().__init__("; ".join(f"{k}: {v}" for k, v in errors.items()))
        self.errors = errors


class _Bad(ValueError):
    pass


def _dict(v: Any) -> dict:
    return v if isinstance(v, dict) else {}


def _str(v: Any, default: str = "") -> str:
    if v is None:
        return default
    if isinstance(v, (dict, list)):
        raise _Bad("invalid value")
    return str(v)


def _int(v: Any, default: int, what: str) -> int:
    if v is None or v == "":
        return default
    if isinstance(v, bool):
        raise _Bad(what)
    try:
        f = float(v)
    except (TypeError, ValueError):
        raise _Bad(what)
    if not f.is_integer():
        raise _Bad(what)
    return int(f)


def _choice(v: Any, choices: tuple[str, ...], default: str, what: str) -> str:
    if v is None:
        return default
    if v not in choices:
        raise _Bad(what)
    return v


def _texts(v: Any) -> list[str]:
    if v is None:
        return []
    items = v if isinstance(v, list) else [v]
    out: list[str] = []
    for t in items:
        t = _str(t).strip()
        if not t:
            continue
        if len(t) > MAX_TEXT:
            raise _Bad(f"texts are at most {MAX_TEXT} characters")
        if t not in out:
            out.append(t)
    if len(out) > MAX_TEXTS:
        raise _Bad(f"at most {MAX_TEXTS} texts")
    return out


def normalize_output(raw: Any) -> dict:
    """One value of a rule, in the canonical shape. Raises _Bad with the reason."""
    if not isinstance(raw, dict):
        raise _Bad("invalid value")
    out = copy.deepcopy(DEFAULT_OUTPUT)
    ref = _str(raw.get("ref"), "").strip()
    if not REF_RE.match(ref):
        raise _Bad("choose where to save it")
    out["ref"] = ref

    src = _dict(raw.get("from"))
    f = out["from"]
    f["kind"] = _choice(src.get("kind"), FROM_KINDS, "all", "choose where the value is")
    f["texts"] = _texts(src.get("texts"))
    f["stop"] = _choice(src.get("stop"), STOPS, "end", "choose where the value ends")
    f["ai"] = _str(src.get("ai")).strip()
    f["key"] = _str(src.get("key")).strip()
    f["index"] = _int(src.get("index"), 1, "choose a part")
    f["sep"] = _choice(src.get("sep"), SEPARATORS, "auto", "choose a separator")
    f["pattern"] = _str(src.get("pattern"))
    f["case"] = bool(src.get("case", False))
    if f["ai"] and not AI_RE.match(f["ai"]):
        raise _Bad("choose a GS1 element")
    if len(f["key"]) > MAX_TEXT:
        raise _Bad(f"names are at most {MAX_TEXT} characters")
    if not (-MAX_PART <= f["index"] <= MAX_PART) or f["index"] == 0:
        raise _Bad(f"choose a part from 1 to {MAX_PART}, counted from the start or the end")
    if len(f["pattern"]) > MAX_PATTERN:
        raise _Bad(f"patterns are at most {MAX_PATTERN} characters")
    kind = f["kind"]
    if kind == "after" and not f["texts"]:
        raise _Bad("enter the text before the value")
    if kind == "gs1" and not f["ai"]:
        raise _Bad("choose a GS1 element")
    if kind == "key" and not f["key"]:
        raise _Bad("enter the name of the value")
    if kind == "regex" and not f["pattern"].strip():
        raise _Bad("enter a pattern")

    chk = _dict(raw.get("check"))
    c = out["check"]
    c["kind"] = _choice(chk.get("kind"), CHECK_KINDS, "any", "choose what it must look like")
    c["text"] = _str(chk.get("text")).strip()
    c["min"] = _int(chk.get("min"), 0, f"lengths are 0 to {MAX_LENGTH}")
    c["max"] = _int(chk.get("max"), 0, f"lengths are 0 to {MAX_LENGTH}")
    if len(c["text"]) > MAX_TEXT:
        raise _Bad(f"texts are at most {MAX_TEXT} characters")
    if c["kind"] == "prefix" and not c["text"]:
        raise _Bad("enter the text it starts with")
    if not (0 <= c["min"] <= MAX_LENGTH and 0 <= c["max"] <= MAX_LENGTH):
        raise _Bad(f"lengths are 0 to {MAX_LENGTH}")
    if c["max"] > 0 and c["max"] < c["min"]:
        raise _Bad("the longest length is shorter than the shortest")

    cl = _dict(raw.get("clean"))
    out["clean"] = {
        "nospace": bool(cl.get("nospace", True)),
        "upper": bool(cl.get("upper", False)),
        "nosep": bool(cl.get("nosep", False)),
        "mac": _choice(cl.get("mac") or "", MAC_FORMATS, "", "choose a MAC format"),
    }
    out["optional"] = bool(raw.get("optional", False))
    return out


def normalize_rule(body: dict, type_ids_known: set[int]) -> dict:
    """{name, enabled, type_ids, outputs} to store, or RuleError. Unknown type ids are dropped."""
    errors: dict[str, str] = {}
    name = str(body.get("name") or "").strip()
    if not name:
        errors["Name"] = "enter a name"
    elif len(name) > MAX_NAME:
        errors["Name"] = f"at most {MAX_NAME} characters"
    type_ids: list[int] = []
    given = body.get("type_ids")
    for v in given if isinstance(given, list) else []:
        if isinstance(v, bool):
            continue
        try:
            i = int(v)
        except (TypeError, ValueError):
            continue
        if i in type_ids_known and i not in type_ids:
            type_ids.append(i)
    raw_outputs = body.get("outputs")
    outputs: list[dict] = []
    if not isinstance(raw_outputs, list) or not raw_outputs:
        errors["Values"] = "add a value"
    elif len(raw_outputs) > MAX_OUTPUTS:
        errors["Values"] = f"at most {MAX_OUTPUTS} values"
    else:
        for n, raw in enumerate(raw_outputs, start=1):
            try:
                outputs.append(normalize_output(raw))
            except _Bad as exc:
                errors[f"Value {n}"] = str(exc)
    if errors:
        raise RuleError(errors)
    return {"name": name, "enabled": bool(body.get("enabled", True)), "type_ids": type_ids, "outputs": outputs}


def rule_dict(r: ScanRule) -> dict:
    return {"id": r.id, "name": r.name, "enabled": bool(r.enabled), "sort_order": r.sort_order,
            "type_ids": list(r.type_ids or []), "outputs": list(r.outputs or [])}


# The rule fresh installs start with (seed.py; installs upgraded from earlier versions get none, so
# their scans route as before).
GS1_SERIAL_RULE = {
    "name": "Serial number in GS1 codes (AI 21)",
    "enabled": True,
    "type_ids": [],
    "outputs": [normalize_output({"ref": "ident.serial", "from": {"kind": "gs1", "ai": "21"}})],
}
