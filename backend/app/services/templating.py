"""Safe ``{{ placeholder }}`` templates for labels and automatic names (no code execution).

Grammar (a strict superset of the path-only tokens of earlier versions)::

    token   = "{{" ws path { ws "|" ws filter } ws "}}"
    path    = [A-Za-z0-9_.-]+
    filter  = "or:" ( quoted | path ) | "upper" | "lower" | "required" | "before:" quoted | "after:" quoted
    quoted  = '"' { any character except '"', '\\', '{', '}' | '\\"' | '\\\\' } '"'
    ws      = { " " | "\\t" }   (any whitespace is accepted around "|", as around the path)

Candidates are found with ``TOKEN``; for path-only tokens it matches exactly what earlier versions
matched (``{{ code }}``, ``{{{f.serial}}}`` -> ``{`` + value + ``}``). A token whose filter part does not
parse is left as literal text, as before; ``check()`` names the problem.

Values: a path walks the context by ``.``; a missing key gives ``""``, a dict gives its ``_`` entry
(``{{type}}`` = ``type._``), a list its items joined with ", ", true/false "Yes"/"No", null ``""``.
Filters apply left to right: ``or:`` replaces an empty value (a path is resolved, a quoted text is
literal), ``upper``/``lower`` change the case, ``required`` on an empty value makes the whole template
render ``""``, ``before:``/``after:`` add their text to a non-empty value only.

Modes: ``label`` trims the result; ``name`` turns every run of whitespace into one space, then trims.

frontend/src/lib/fields/template.js is the same renderer for the browser; both run the shared vectors in
backend/tests/data/template_cases.json.
"""

from __future__ import annotations

import re
from functools import lru_cache
from typing import Any

from .fields import display_value

# The same expression is used in template.js. \s is Python's (Unicode) whitespace, as before v2.
TOKEN = re.compile(r"\{\{\s*([A-Za-z0-9_.\-]+(?:\s*\|[^{}]*)?)\s*\}\}")
_PATH = re.compile(r"[A-Za-z0-9_.\-]+")
_FILTER_NAME = re.compile(r"[^\s|:]+")
_WORD = re.compile(r"[^\s|]+")
_WS_RUN = re.compile(r"\s+")
ASKED_KEY = re.compile(r"^[a-z][a-z0-9_]{0,31}$")
MAX_ASKED = 3
FILTERS = ("or", "upper", "lower", "required", "before", "after")
MODES = ("label", "name")


class _Required(Exception):
    """A ``required`` filter met an empty value: the whole template renders empty."""


def lookup_path(ctx: dict[str, Any], path: str) -> Any:
    cur: Any = ctx
    for part in path.split("."):
        if isinstance(cur, dict) and part in cur:
            cur = cur[part]
        else:
            return ""
    return cur


def format_value(value: Any) -> str:
    """How a resolved value prints: a dict by its ``_`` entry, everything else by ``display_value``."""
    while isinstance(value, dict):
        if "_" not in value:
            return ""
        value = value["_"]
    return display_value(value)


def _skip_ws(s: str, i: int) -> int:
    while i < len(s) and s[i].isspace():
        i += 1
    return i


def _quoted(s: str, i: int, name: str, token: str) -> tuple[str, int]:
    """The quoted text starting at s[i] == '"' -> (text, index after the closing quote)."""
    out = []
    i += 1
    while i < len(s):
        c = s[i]
        if c == '"':
            return "".join(out), i + 1
        if c == "\\":
            if i + 1 >= len(s):
                break
            nxt = s[i + 1]
            if nxt not in ('"', "\\"):
                raise ValueError(f"Unknown escape “\\{nxt}” in {token}")
            out.append(nxt)
            i += 2
            continue
        out.append(c)
        i += 1
    raise ValueError(f"Missing closing quote after “{name}:” in {token}")


@lru_cache(maxsize=2048)
def _parse(token: str, inner: str) -> tuple[str, tuple] | str:
    """(path, filters) for a token, or the message saying why its filter part does not parse.

    filters: ("or", ("path", p) | ("text", t)), ("upper", None), ("lower", None), ("required", None),
    ("before", t), ("after", t).
    """
    path = _PATH.match(inner).group(0)
    s = inner[len(path):].rstrip()
    i, filters = 0, []
    while True:
        i = _skip_ws(s, i)
        if i >= len(s):
            return path, tuple(filters)
        if s[i] != "|":
            return f"Unexpected “{_WORD.match(s, i).group(0)}” in {token}"
        i = _skip_ws(s, i + 1)
        m = _FILTER_NAME.match(s, i)
        if m is None:
            if i >= len(s) or s[i] == "|":
                return f"Missing filter after “|” in {token}"
            m_name, j = s[i], i + 1
        else:
            m_name, j = m.group(0), m.end()
        if m_name not in FILTERS:
            return f"Unknown filter “{m_name}” in {token}"
        try:
            if m_name in ("upper", "lower", "required"):
                filters.append((m_name, None))
                i = j
            elif m_name in ("before", "after"):
                if s[j:j + 2] != ':"':
                    return f"Missing text after “{m_name}:” in {token}"
                text, i = _quoted(s, j + 1, m_name, token)
                filters.append((m_name, text))
            else:  # or
                if s[j:j + 1] != ":":
                    return f"Missing field or text after “or:” in {token}"
                if s[j + 1:j + 2] == '"':
                    text, i = _quoted(s, j + 1, "or", token)
                    filters.append(("or", ("text", text)))
                else:
                    pm = _PATH.match(s, j + 1)
                    if pm is None:
                        return f"Missing field or text after “or:” in {token}"
                    filters.append(("or", ("path", pm.group(0))))
                    i = pm.end()
        except ValueError as exc:
            return str(exc)


def _tokens(template: str):
    """(match, parsed) for every candidate token; parsed is (path, filters) or an error message."""
    for m in TOKEN.finditer(template or ""):
        yield m, _parse(m.group(0), m.group(1))


def _apply(path: str, filters: tuple, ctx: dict) -> str:
    value = format_value(lookup_path(ctx, path))
    for name, arg in filters:
        if name == "or":
            if value == "":
                value = arg[1] if arg[0] == "text" else format_value(lookup_path(ctx, arg[1]))
        elif name == "upper":
            value = value.upper()
        elif name == "lower":
            value = value.lower()
        elif name == "required":
            if value == "":
                raise _Required
        elif name == "before":
            if value != "":
                value = arg + value
        elif name == "after":
            if value != "":
                value = value + arg
    return value


def finish(text: str, mode: str = "label") -> str:
    """The mode's whitespace rule: label trims, name also turns each run of whitespace into one space."""
    if mode == "name":
        return _WS_RUN.sub(" ", text).strip()
    return text.strip()


def render(template: str, ctx: dict[str, Any], mode: str = "label") -> str:
    if not template:
        return ""
    required_empty = False

    def sub(m: re.Match) -> str:
        nonlocal required_empty
        parsed = _parse(m.group(0), m.group(1))
        if isinstance(parsed, str):  # does not parse: literal text, as before v2
            return m.group(0)
        try:
            return _apply(parsed[0], parsed[1], ctx)
        except _Required:
            required_empty = True
            return ""

    out = TOKEN.sub(sub, template)
    if required_empty:
        return ""
    return finish(out, mode)


def refs(template: str) -> list[str]:
    """The paths a template reads, ``or:`` paths included, in order of appearance (each once)."""
    out: list[str] = []
    for _m, parsed in _tokens(template):
        if isinstance(parsed, str):
            continue
        path, filters = parsed
        for p in [path] + [arg[1] for name, arg in filters if name == "or" and arg[0] == "path"]:
            if p not in out:
                out.append(p)
    return out


def asked_keys(template: str) -> list[str]:
    """The keys of the values asked when scanning (``{{input.<key>}}``, also in ``or:``), each once."""
    return [p[len("input."):] for p in refs(template) if p.startswith("input.") and ASKED_KEY.match(p[len("input."):])]


def check(template: str, mode: str = "label") -> list[str]:
    """Messages for tokens that contain "|" but do not parse; in name mode also for asked values."""
    messages: list[str] = []
    asked: list[str] = []
    for m, parsed in _tokens(template):
        if isinstance(parsed, str):
            if parsed not in messages:
                messages.append(parsed)
            continue
        if mode != "name":
            continue
        path, filters = parsed
        for p in [path] + [arg[1] for name, arg in filters if name == "or" and arg[0] == "path"]:
            if not p.startswith("input."):
                continue
            key = p[len("input."):]
            if not ASKED_KEY.match(key):
                msg = f"Use a-z, 0-9 and _ after “input.” in {m.group(0)}"
                if msg not in messages:
                    messages.append(msg)
            elif key not in asked:
                asked.append(key)
    if len(asked) > MAX_ASKED:
        messages.append(f"At most {MAX_ASKED} values can be asked when scanning")
    return messages
