"""Import items from CSV / XLSX.

1. ``parse_file`` reads the upload and returns columns, sample rows and a suggested mapping.
2. ``run_import`` applies a column mapping. With ``dry_run`` everything is validated and then
   rolled back, so the user sees exactly what would happen.

Mapping targets: code, name, type, category, status, location, location_code, quantity,
notes, assignee, field:<key>, ident:<kind>, ignore.
"""

from __future__ import annotations

import csv
import io
import json
import re
import secrets
import time
from datetime import date, datetime
from pathlib import Path
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from ..models import Category, Item, ItemType, Location, Status, User
from .codes import normalize_code
from .fields import FieldError, slugify
from .items import ItemError, create_item, update_item
from .locations import LocationError, create_location
from .refs import Refs

MAX_ROWS = 20000
TOKEN_TTL = 3600

_HINTS = [
    ("code", ("code", "qr", "qr code", "internal code", "label", "inventory code")),
    ("name", ("name", "title", "item", "item name", "description", "назва", "найменування")),
    ("type", ("type", "item type", "model type", "kind", "тип")),
    ("category", ("category", "group", "категорія")),
    ("status", ("status", "state", "стан", "статус")),
    ("location", ("location", "place", "where", "shelf", "box", "site", "розташування", "місце")),
    ("location_code", ("location code", "location qr")),
    ("quantity", ("qty", "quantity", "count", "amount", "кількість", "к-сть")),
    ("notes", ("notes", "note", "comment", "comments", "remarks", "примітка", "коментар")),
    ("assignee", ("assignee", "assigned to", "owner", "user", "holder", "issued to", "видано")),
    ("ident:serial", ("serial", "serial number", "sn", "s/n", "serial no", "серійний номер", "серійник")),
    ("ident:gtin", ("ean", "upc", "gtin", "barcode", "ean13", "штрихкод", "штрих-код")),
    ("ident:mac", ("mac", "mac address")),
    ("ident:asset", ("asset", "asset tag", "inventory number", "inv no", "інвентарний номер")),
    ("ident:mpn", ("mpn", "part number", "p/n", "pn")),
    ("ident:tracking", ("tracking", "tracking number", "ttn", "ттн")),
    ("ident:imei", ("imei",)),
]


def _decode(data: bytes) -> str:
    for enc in ("utf-8-sig", "cp1251", "latin-1"):
        try:
            return data.decode(enc)
        except UnicodeDecodeError:
            continue
    return data.decode("utf-8", errors="replace")


def _cell(v: Any) -> str:
    if v is None:
        return ""
    if isinstance(v, datetime):
        return v.date().isoformat() if v.time() == datetime.min.time() else v.isoformat(sep=" ")
    if isinstance(v, date):
        return v.isoformat()
    if isinstance(v, float) and v.is_integer():
        return str(int(v))
    return str(v).strip()


def _read_rows(filename: str, data: bytes) -> list[list[str]]:
    name = (filename or "").lower()
    if name.endswith((".xlsx", ".xlsm")) or data[:2] == b"PK":
        from openpyxl import load_workbook

        wb = load_workbook(io.BytesIO(data), read_only=True, data_only=True)
        ws = wb.worksheets[0]
        rows = [[_cell(c) for c in row] for row in ws.iter_rows(values_only=True)]
        wb.close()
        return rows
    text = _decode(data)
    sample = text[:20000]
    try:
        dialect = csv.Sniffer().sniff(sample, delimiters=",;\t|")
        delimiter = dialect.delimiter
    except csv.Error:
        delimiter = ";" if sample.count(";") > sample.count(",") else ","
    return [[c.strip() for c in row] for row in csv.reader(io.StringIO(text), delimiter=delimiter)]


def suggest(column: str, field_keys: set[str]) -> str:
    c = column.strip().lower()
    for target, names in _HINTS:
        if c in names:
            return target
    slug = slugify(column)
    if slug in field_keys:
        return f"field:{slug}"
    return f"field:{slug}" if c else "ignore"


def parse_file(db: Session, tmp_dir: Path, filename: str, data: bytes) -> dict:
    rows = [r for r in _read_rows(filename, data) if any(cell.strip() for cell in r)]
    if not rows:
        raise ValueError("The file has no rows")
    header = [h or f"Column {i + 1}" for i, h in enumerate(rows[0])]
    body = rows[1:]
    if len(body) > MAX_ROWS:
        raise ValueError(f"Too many rows ({len(body)}); split the file into parts of {MAX_ROWS}")
    width = len(header)
    body = [(r + [""] * width)[:width] for r in body]
    field_keys: set[str] = set()
    for t in db.scalars(select(ItemType)):
        field_keys |= {f["key"] for f in (t.fields or [])}
    for c in db.scalars(select(Category)):
        field_keys |= {f["key"] for f in (c.fields or [])}
    token = secrets.token_urlsafe(16)
    for old in tmp_dir.glob("import-*.json"):
        if time.time() - old.stat().st_mtime > TOKEN_TTL:
            old.unlink(missing_ok=True)
    (tmp_dir / f"import-{token}.json").write_text(json.dumps({"header": header, "rows": body}), encoding="utf-8")
    return {
        "token": token,
        "columns": header,
        "row_count": len(body),
        "sample": body[:8],
        "mapping": {h: suggest(h, field_keys) for h in header},
    }


def _load(tmp_dir: Path, token: str) -> dict:
    if not re.fullmatch(r"[A-Za-z0-9_\-]{10,64}", token or ""):
        raise ValueError("Invalid import token")
    path = tmp_dir / f"import-{token}.json"
    if not path.exists():
        raise ValueError("The uploaded file expired - upload it again")
    return json.loads(path.read_text(encoding="utf-8"))


def _split_path(value: str) -> list[str]:
    return [p.strip() for p in re.split(r"\s*(?:/|>|\\)\s*", value) if p.strip()]


class _Resolver:
    def __init__(self, db: Session, refs: Refs, user: User | None, options: dict):
        self.db, self.refs, self.user, self.o = db, refs, user, options
        self.types = {t.name.lower(): t for t in refs.types.values()}
        self.statuses = {s.name.lower(): s for s in refs.statuses.values()}

    def item_type(self, name: str) -> ItemType:
        if not name:
            tid = self.o.get("default_type_id")
            if tid and tid in self.refs.types:
                return self.refs.types[tid]
            raise ValueError("No item type (add a type column or choose a default type)")
        t = self.types.get(name.lower())
        if t is None:
            if not self.o.get("create_types"):
                raise ValueError(f"Unknown item type '{name}'")
            t = ItemType(name=name[:150], tracking="unit", unit="pcs", fields=[])
            self.db.add(t)
            self.db.flush()
            self.types[name.lower()] = t
            self.refs.types[t.id] = t
        return t

    def category(self, value: str) -> int | None:
        if not value:
            return None
        parent_id = None
        for part in _split_path(value):
            found = next((c for c in self.refs.categories.values() if c.parent_id == parent_id and c.name.lower() == part.lower()), None)
            if found is None:
                if not self.o.get("create_categories"):
                    raise ValueError(f"Unknown category '{value}'")
                found = Category(name=part[:150], parent_id=parent_id, fields=[])
                self.db.add(found)
                self.db.flush()
                self.refs.categories[found.id] = found
            parent_id = found.id
        return parent_id

    def status(self, value: str) -> int | None:
        if not value:
            return self.o.get("default_status_id")
        s = self.statuses.get(value.lower())
        if s is None:
            if not self.o.get("create_statuses"):
                raise ValueError(f"Unknown status '{value}'")
            s = Status(name=value[:100], color="#64748b", sort_order=len(self.statuses) + 1)
            self.db.add(s)
            self.db.flush()
            self.statuses[value.lower()] = s
            self.refs.statuses[s.id] = s
        return s.id

    def location(self, path_value: str, code_value: str) -> int | None:
        if code_value:
            loc = self.db.scalar(select(Location).where(Location.code == normalize_code(code_value)))
            if loc is None:
                raise ValueError(f"Unknown location code '{code_value}'")
            return loc.id
        if not path_value:
            return self.o.get("default_location_id")
        parent_id = None
        for part in _split_path(path_value):
            loc = self.db.scalar(
                select(Location).where(
                    Location.name == part,
                    Location.parent_id.is_(None) if parent_id is None else Location.parent_id == parent_id,
                )
            )
            if loc is None:
                if not self.o.get("create_locations"):
                    raise ValueError(f"Unknown location '{path_value}'")
                loc = create_location(self.db, self.refs, self.user, name=part, location_type_id=self.o.get("location_type_id"),
                                      parent_id=parent_id)
            parent_id = loc.id
        return parent_id


def run_import(db: Session, user: User | None, tmp_dir: Path, token: str, mapping: dict[str, str], options: dict, dry_run: bool) -> dict:
    data = _load(tmp_dir, token)
    header: list[str] = data["header"]
    refs = Refs(db)
    res = _Resolver(db, refs, user, options)
    created = updated = 0
    errors: list[dict] = []
    for idx, row in enumerate(data["rows"], start=2):
        values: dict[str, str] = {}
        fields: dict[str, Any] = {}
        idents: list[dict] = []
        for col, cell in zip(header, row):
            target = mapping.get(col, "ignore")
            if not cell or target in ("", "ignore"):
                continue
            if target.startswith("field:"):
                fields[target[6:]] = cell
            elif target.startswith("ident:"):
                for part in re.split(r"\s*;\s*", cell):
                    if part:
                        idents.append({"kind": target[6:], "value": part})
            else:
                values[target] = cell
        if not values and not fields and not idents:
            continue
        try:
            qty = None
            if values.get("quantity"):
                qty = float(values["quantity"].replace(",", "."))
            existing = None
            if values.get("code"):
                existing = db.scalar(select(Item).where(Item.code == normalize_code(values["code"])))
            loc_id = res.location(values.get("location", ""), values.get("location_code", ""))
            if existing is not None:
                if not options.get("update_existing"):
                    raise ValueError(f"Code {existing.code} already exists (enable 'update existing')")
                changes: dict[str, Any] = {}
                if values.get("name"):
                    changes["name"] = values["name"]
                if values.get("status"):
                    changes["status_id"] = res.status(values["status"])
                if values.get("location") or values.get("location_code"):
                    changes["location_id"] = loc_id
                if values.get("category"):
                    changes["category_id"] = res.category(values["category"])
                if qty is not None:
                    changes["quantity"] = qty
                if values.get("notes"):
                    changes["notes"] = values["notes"]
                if values.get("assignee"):
                    changes["assignee_name"] = values["assignee"]
                if fields:
                    changes["attributes_merge"] = fields
                update_item(db, refs, user, existing, changes, note="Import")
                from .identifiers import add_identifier

                for ident in idents:
                    add_identifier(db, "item", existing.id, ident["kind"], ident["value"])
                updated += 1
            else:
                t = res.item_type(values.get("type", ""))
                create_item(
                    db, refs, user, item_type_id=t.id, name=values.get("name"), code=values.get("code"),
                    category_id=res.category(values.get("category", "")), status_id=res.status(values.get("status", "")),
                    location_id=loc_id, quantity=qty, attributes=fields, notes=values.get("notes", ""),
                    identifiers=idents, assignee_name=values.get("assignee"), event_note="Import",
                )
                created += 1
            db.flush()
        except (ValueError, ItemError, LocationError, FieldError) as exc:
            msg = "; ".join(f"{k}: {v}" for k, v in exc.errors.items()) if isinstance(exc, FieldError) else str(exc)
            errors.append({"row": idx, "error": msg})
            if len(errors) >= 200:
                errors.append({"row": None, "error": "Too many errors - stopped"})
                break
    if dry_run or errors and not options.get("skip_errors"):
        db.rollback()
        committed = False
    else:
        db.commit()
        committed = True
    return {"created": created, "updated": updated, "errors": errors, "committed": committed, "dry_run": dry_run}
