"""Per-request cache of small reference tables and the location tree."""

from __future__ import annotations

from dataclasses import dataclass

from sqlalchemy import select
from sqlalchemy.orm import Session

from ..models import Category, ItemType, Location, LocationType, Status
from .fields import merge_fields


@dataclass
class LocRow:
    id: int
    parent_id: int | None
    name: str
    code: str
    type_id: int | None
    path: str
    is_archived: bool


class LocationIndex:
    def __init__(self, db: Session):
        rows = db.execute(
            select(
                Location.id,
                Location.parent_id,
                Location.name,
                Location.code,
                Location.location_type_id,
                Location.path,
                Location.is_archived,
            )
        ).all()
        self.rows: dict[int, LocRow] = {r[0]: LocRow(*r) for r in rows}

    def get(self, loc_id: int | None) -> LocRow | None:
        return self.rows.get(loc_id) if loc_id else None

    def chain(self, loc_id: int | None) -> list[LocRow]:
        out: list[LocRow] = []
        seen: set[int] = set()
        cur = self.get(loc_id)
        while cur is not None and cur.id not in seen:
            seen.add(cur.id)
            out.append(cur)
            cur = self.get(cur.parent_id)
        return list(reversed(out))

    def path_str(self, loc_id: int | None, sep: str = " / ") -> str:
        return sep.join(r.name for r in self.chain(loc_id))

    def breadcrumb(self, loc_id: int | None) -> list[dict]:
        return [{"id": r.id, "name": r.name, "code": r.code} for r in self.chain(loc_id)]

    def subtree_ids(self, loc_id: int) -> set[int]:
        root = self.get(loc_id)
        if root is None:
            return set()
        return {r.id for r in self.rows.values() if r.path.startswith(root.path)}

    def short(self, loc_id: int | None) -> dict | None:
        r = self.get(loc_id)
        if r is None:
            return None
        return {"id": r.id, "name": r.name, "code": r.code, "path": self.path_str(r.id), "type_id": r.type_id}


class Refs:
    def __init__(self, db: Session):
        self.db = db
        self.statuses: dict[int, Status] = {s.id: s for s in db.scalars(select(Status))}
        self.types: dict[int, ItemType] = {t.id: t for t in db.scalars(select(ItemType))}
        self.categories: dict[int, Category] = {c.id: c for c in db.scalars(select(Category))}
        self.location_types: dict[int, LocationType] = {t.id: t for t in db.scalars(select(LocationType))}
        self._locations: LocationIndex | None = None

    @property
    def locations(self) -> LocationIndex:
        if self._locations is None:
            self._locations = LocationIndex(self.db)
        return self._locations

    def reset_locations(self) -> None:
        self._locations = None

    # ---- statuses -------------------------------------------------------------------
    def sorted_statuses(self) -> list[Status]:
        return sorted(self.statuses.values(), key=lambda s: (s.sort_order, s.id))

    def default_status_id(self, item_type: ItemType | None = None) -> int | None:
        if item_type and item_type.default_status_id in self.statuses:
            return item_type.default_status_id
        ordered = self.sorted_statuses()
        for s in ordered:
            if s.is_default:
                return s.id
        return ordered[0].id if ordered else None

    def status_short(self, status_id: int | None) -> dict | None:
        s = self.statuses.get(status_id) if status_id else None
        if s is None:
            return None
        return {"id": s.id, "name": s.name, "color": s.color, "icon": s.icon, "is_closed": s.is_closed}

    # ---- categories -----------------------------------------------------------------
    def category_chain(self, category_id: int | None) -> list[Category]:
        out: list[Category] = []
        seen: set[int] = set()
        cur = self.categories.get(category_id) if category_id else None
        while cur is not None and cur.id not in seen:
            seen.add(cur.id)
            out.append(cur)
            cur = self.categories.get(cur.parent_id) if cur.parent_id else None
        return list(reversed(out))

    def category_path(self, category_id: int | None) -> str:
        return " / ".join(c.name for c in self.category_chain(category_id))

    def category_descendants(self, category_id: int) -> set[int]:
        out = {category_id}
        changed = True
        while changed:
            changed = False
            for c in self.categories.values():
                if c.parent_id in out and c.id not in out:
                    out.add(c.id)
                    changed = True
        return out

    def category_short_name(self, category_id: int | None) -> str:
        """The nearest non-empty short name, walking up from this category ("" if none)."""
        for c in reversed(self.category_chain(category_id)):
            if c.short_name:
                return c.short_name
        return ""

    def category_template_id(self, category_id: int | None) -> int | None:
        """The nearest label template chosen for this category or one of its parents."""
        for c in reversed(self.category_chain(category_id)):
            if c.label_template_id is not None:
                return c.label_template_id
        return None

    def category_short(self, category_id: int | None) -> dict | None:
        c = self.categories.get(category_id) if category_id else None
        if c is None:
            return None
        return {"id": c.id, "name": c.name, "path": self.category_path(c.id), "color": c.color}

    # ---- types ----------------------------------------------------------------------
    def type_short(self, type_id: int | None) -> dict | None:
        t = self.types.get(type_id) if type_id else None
        if t is None:
            return None
        return {"id": t.id, "name": t.name, "icon": t.icon, "color": t.color, "tracking": t.tracking, "unit": t.unit}

    def item_fields(self, type_id: int | None, category_id: int | None) -> list[dict]:
        t = self.types.get(type_id) if type_id else None
        groups = [c.fields or [] for c in self.category_chain(category_id if category_id else (t.category_id if t else None))]
        groups.append((t.fields or []) if t else [])
        return merge_fields(*groups)

    def location_fields(self, location_type_id: int | None) -> list[dict]:
        lt = self.location_types.get(location_type_id) if location_type_id else None
        return list(lt.fields or []) if lt else []

    def location_type_short(self, type_id: int | None) -> dict | None:
        lt = self.location_types.get(type_id) if type_id else None
        if lt is None:
            return None
        return {"id": lt.id, "name": lt.name, "icon": lt.icon, "color": lt.color}
