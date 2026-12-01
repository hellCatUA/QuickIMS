"""Database models.

Design notes
- Everything user-configurable (statuses, categories, item/location types, their custom
  fields, workflows, label templates, printers) is data, not code.
- Custom field *definitions* live on categories, item types and location types (JSON list);
  the *values* live in ``attributes`` (JSON object) on items and locations. Keys that are not
  defined anywhere are kept as ad-hoc per-object fields.
- Every item and location has an internal ``code`` (what our QR labels encode). Extra codes
  (serial numbers, EAN/GTIN, asset tags, tracking numbers, ...) are rows in ``identifiers``
  and can belong to an item, a location or an item type (EAN of a product model).
"""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

from sqlalchemy import (
    JSON,
    Boolean,
    DateTime,
    Float,
    ForeignKey,
    Index,
    Integer,
    String,
    Text,
    text,
)
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column
from sqlalchemy.types import TypeDecorator


def utcnow() -> datetime:
    return datetime.now(timezone.utc)


class UTCDateTime(TypeDecorator):
    """Stores UTC, always returns timezone-aware UTC datetimes (SQLite drops tzinfo)."""

    impl = DateTime(timezone=True)
    cache_ok = True

    def process_bind_param(self, value, dialect):
        if value is None:
            return None
        if value.tzinfo is None:
            value = value.replace(tzinfo=timezone.utc)
        return value.astimezone(timezone.utc).replace(tzinfo=None)

    def process_result_value(self, value, dialect):
        if value is None:
            return None
        if value.tzinfo is None:
            return value.replace(tzinfo=timezone.utc)
        return value.astimezone(timezone.utc)


class Base(DeclarativeBase):
    pass


class User(Base):
    __tablename__ = "users"

    id: Mapped[int] = mapped_column(primary_key=True)
    # "local:<username>", "oidc:<sub>", "nc:<uid>"
    subject: Mapped[str] = mapped_column(String(255), unique=True)
    username: Mapped[str] = mapped_column(String(255), index=True)
    display_name: Mapped[str] = mapped_column(String(255), default="")
    email: Mapped[str | None] = mapped_column(String(255))
    role: Mapped[str] = mapped_column(String(16), default="viewer")  # viewer|editor|admin
    # When an admin sets the role by hand, group mapping no longer overrides it on login.
    role_locked: Mapped[bool] = mapped_column(Boolean, default=False)
    groups: Mapped[list[Any]] = mapped_column(JSON, default=list)
    password_hash: Mapped[str | None] = mapped_column(String(255))
    is_active: Mapped[bool] = mapped_column(Boolean, default=True)
    created_at: Mapped[datetime] = mapped_column(UTCDateTime(), default=utcnow)
    last_login_at: Mapped[datetime | None] = mapped_column(UTCDateTime())


class AuthSession(Base):
    __tablename__ = "auth_sessions"

    id: Mapped[int] = mapped_column(primary_key=True)
    token_hash: Mapped[str] = mapped_column(String(64), unique=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    csrf_token: Mapped[str] = mapped_column(String(64))
    created_at: Mapped[datetime] = mapped_column(UTCDateTime(), default=utcnow)
    expires_at: Mapped[datetime] = mapped_column(UTCDateTime())
    last_seen_at: Mapped[datetime] = mapped_column(UTCDateTime(), default=utcnow)
    user_agent: Mapped[str] = mapped_column(String(255), default="")


class Status(Base):
    __tablename__ = "statuses"

    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(100))
    color: Mapped[str] = mapped_column(String(16), default="#64748b")
    icon: Mapped[str] = mapped_column(String(64), default="")
    description: Mapped[str] = mapped_column(Text, default="")
    sort_order: Mapped[int] = mapped_column(Integer, default=0)
    is_default: Mapped[bool] = mapped_column(Boolean, default=False)
    # "Closed" statuses (e.g. Shipped, Written off) are hidden from default item lists.
    is_closed: Mapped[bool] = mapped_column(Boolean, default=False)
    # Items with this status print this label template (e.g. an RMA label). A plain integer without
    # a database foreign key (migration 0002 adds columns only, see there); the API checks the id
    # and deleting a template clears it.
    label_template_id: Mapped[int | None] = mapped_column(Integer, nullable=True)


class Category(Base):
    __tablename__ = "categories"

    id: Mapped[int] = mapped_column(primary_key=True)
    parent_id: Mapped[int | None] = mapped_column(
        ForeignKey("categories.id", ondelete="SET NULL"), index=True
    )
    name: Mapped[str] = mapped_column(String(150))
    description: Mapped[str] = mapped_column(Text, default="")
    color: Mapped[str] = mapped_column(String(16), default="")
    icon: Mapped[str] = mapped_column(String(64), default="")
    # Field definitions inherited by every item in this category and its subcategories.
    fields: Mapped[list[Any]] = mapped_column(JSON, default=list)
    sort_order: Mapped[int] = mapped_column(Integer, default=0)
    # For automatic names and labels ({{category.short}}); sub-categories without one use the
    # nearest parent's.
    short_name: Mapped[str] = mapped_column(String(16), default="", server_default=text("''"))
    # Items in this category and its sub-categories print this template unless their status has
    # one. No database foreign key (migration 0002), like Status.label_template_id.
    label_template_id: Mapped[int | None] = mapped_column(Integer, nullable=True)


class LabelTemplate(Base):
    __tablename__ = "label_templates"

    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(150))
    target: Mapped[str] = mapped_column(String(16), default="item")  # item|location|blank|any
    width_mm: Mapped[float] = mapped_column(Float, default=50)
    height_mm: Mapped[float] = mapped_column(Float, default=25)
    elements: Mapped[list[Any]] = mapped_column(JSON, default=list)
    is_default: Mapped[bool] = mapped_column(Boolean, default=False)
    created_at: Mapped[datetime] = mapped_column(UTCDateTime(), default=utcnow)
    updated_at: Mapped[datetime] = mapped_column(
        UTCDateTime(), default=utcnow, onupdate=utcnow
    )


class ItemType(Base):
    __tablename__ = "item_types"

    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(150))
    description: Mapped[str] = mapped_column(Text, default="")
    icon: Mapped[str] = mapped_column(String(64), default="")
    color: Mapped[str] = mapped_column(String(16), default="")
    category_id: Mapped[int | None] = mapped_column(
        ForeignKey("categories.id", ondelete="SET NULL")
    )
    tracking: Mapped[str] = mapped_column(String(8), default="unit")  # unit|bulk
    unit: Mapped[str] = mapped_column(String(32), default="pcs")
    fields: Mapped[list[Any]] = mapped_column(JSON, default=list)
    default_status_id: Mapped[int | None] = mapped_column(
        ForeignKey("statuses.id", ondelete="SET NULL")
    )
    label_template_id: Mapped[int | None] = mapped_column(
        ForeignKey("label_templates.id", ondelete="SET NULL")
    )
    code_prefix: Mapped[str] = mapped_column(String(16), default="")
    code_mode: Mapped[str] = mapped_column(String(12), default="random")  # random|sequential
    code_length: Mapped[int] = mapped_column(Integer, default=7)
    # e.g. "{{f.model}} {{ident.serial}}" - used when an item is created without a name
    name_template: Mapped[str] = mapped_column(String(255), default="")
    # Settings of the automatic name: {"inputs": [{"key": "prefix", "label": "Name prefix"}]} -
    # the questions of the values asked when scanning ({{input.<key>}}). NULL = none.
    naming: Mapped[dict[str, Any] | None] = mapped_column(JSON, nullable=True)
    min_quantity: Mapped[float | None] = mapped_column(Float)
    sort_order: Mapped[int] = mapped_column(Integer, default=0)
    is_archived: Mapped[bool] = mapped_column(Boolean, default=False)


class LocationType(Base):
    __tablename__ = "location_types"

    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(150))
    icon: Mapped[str] = mapped_column(String(64), default="")
    color: Mapped[str] = mapped_column(String(16), default="")
    fields: Mapped[list[Any]] = mapped_column(JSON, default=list)
    label_template_id: Mapped[int | None] = mapped_column(
        ForeignKey("label_templates.id", ondelete="SET NULL")
    )
    code_prefix: Mapped[str] = mapped_column(String(16), default="L-")
    code_mode: Mapped[str] = mapped_column(String(12), default="random")
    code_length: Mapped[int] = mapped_column(Integer, default=6)
    can_hold_items: Mapped[bool] = mapped_column(Boolean, default=True)
    sort_order: Mapped[int] = mapped_column(Integer, default=0)


class Location(Base):
    __tablename__ = "locations"

    id: Mapped[int] = mapped_column(primary_key=True)
    code: Mapped[str] = mapped_column(String(64), unique=True)
    name: Mapped[str] = mapped_column(String(200))
    location_type_id: Mapped[int | None] = mapped_column(
        ForeignKey("location_types.id", ondelete="SET NULL")
    )
    parent_id: Mapped[int | None] = mapped_column(
        ForeignKey("locations.id", ondelete="RESTRICT"), index=True
    )
    # Materialized path of ids including self: "/1/7/12/"
    path: Mapped[str] = mapped_column(String(1000), default="/", index=True)
    description: Mapped[str] = mapped_column(Text, default="")
    attributes: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    is_archived: Mapped[bool] = mapped_column(Boolean, default=False)
    search_text: Mapped[str] = mapped_column(Text, default="")
    created_at: Mapped[datetime] = mapped_column(UTCDateTime(), default=utcnow)
    updated_at: Mapped[datetime] = mapped_column(
        UTCDateTime(), default=utcnow, onupdate=utcnow, index=True
    )


class Item(Base):
    __tablename__ = "items"

    id: Mapped[int] = mapped_column(primary_key=True)
    code: Mapped[str] = mapped_column(String(64), unique=True)
    name: Mapped[str] = mapped_column(String(255))
    item_type_id: Mapped[int | None] = mapped_column(
        ForeignKey("item_types.id", ondelete="RESTRICT"), index=True
    )
    category_id: Mapped[int | None] = mapped_column(
        ForeignKey("categories.id", ondelete="SET NULL"), index=True
    )
    status_id: Mapped[int | None] = mapped_column(
        ForeignKey("statuses.id", ondelete="SET NULL"), index=True
    )
    location_id: Mapped[int | None] = mapped_column(
        ForeignKey("locations.id", ondelete="SET NULL"), index=True
    )
    quantity: Mapped[float] = mapped_column(Float, default=1)
    attributes: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    notes: Mapped[str] = mapped_column(Text, default="")
    # Check-out / hand-over to a person
    assignee_name: Mapped[str | None] = mapped_column(String(255))
    assignee_user_id: Mapped[int | None] = mapped_column(
        ForeignKey("users.id", ondelete="SET NULL")
    )
    assigned_at: Mapped[datetime | None] = mapped_column(UTCDateTime())
    due_at: Mapped[datetime | None] = mapped_column(UTCDateTime())
    is_archived: Mapped[bool] = mapped_column(Boolean, default=False)
    search_text: Mapped[str] = mapped_column(Text, default="")
    status_changed_at: Mapped[datetime | None] = mapped_column(UTCDateTime())
    created_at: Mapped[datetime] = mapped_column(UTCDateTime(), default=utcnow)
    updated_at: Mapped[datetime] = mapped_column(
        UTCDateTime(), default=utcnow, onupdate=utcnow, index=True
    )
    created_by_id: Mapped[int | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"))
    updated_by_id: Mapped[int | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"))


class Identifier(Base):
    """Additional codes that identify an item, a location or an item type."""

    __tablename__ = "identifiers"
    __table_args__ = (Index("ix_identifiers_entity", "entity_type", "entity_id"),)

    id: Mapped[int] = mapped_column(primary_key=True)
    entity_type: Mapped[str] = mapped_column(String(16))  # item|location|item_type
    entity_id: Mapped[int] = mapped_column(Integer)
    # serial|gtin|asset|mpn|mac|tracking|other (free text allowed)
    kind: Mapped[str] = mapped_column(String(32), default="other")
    value: Mapped[str] = mapped_column(String(255))
    value_norm: Mapped[str] = mapped_column(String(255), index=True)
    # "manual" or "field:<key>" when mirrored from a custom field marked as lookup
    source: Mapped[str] = mapped_column(String(80), default="manual")
    carrier: Mapped[str | None] = mapped_column(String(32))  # for tracking numbers
    created_at: Mapped[datetime] = mapped_column(UTCDateTime(), default=utcnow)


class CodeReservation(Base):
    """Codes printed in advance on blank labels, waiting to be assigned."""

    __tablename__ = "code_reservations"

    code: Mapped[str] = mapped_column(String(64), primary_key=True)
    batch: Mapped[str] = mapped_column(String(64), default="")
    created_at: Mapped[datetime] = mapped_column(UTCDateTime(), default=utcnow)


class CodeSequence(Base):
    __tablename__ = "code_sequences"

    prefix: Mapped[str] = mapped_column(String(32), primary_key=True)
    next_value: Mapped[int] = mapped_column(Integer, default=1)


class Attachment(Base):
    __tablename__ = "attachments"
    __table_args__ = (Index("ix_attachments_entity", "entity_type", "entity_id"),)

    id: Mapped[int] = mapped_column(primary_key=True)
    entity_type: Mapped[str] = mapped_column(String(16))
    entity_id: Mapped[int] = mapped_column(Integer)
    filename: Mapped[str] = mapped_column(String(255))
    content_type: Mapped[str] = mapped_column(String(100))
    size: Mapped[int] = mapped_column(Integer, default=0)
    storage_name: Mapped[str] = mapped_column(String(100), unique=True)
    has_thumb: Mapped[bool] = mapped_column(Boolean, default=False)
    note: Mapped[str] = mapped_column(Text, default="")
    created_by_id: Mapped[int | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"))
    created_at: Mapped[datetime] = mapped_column(UTCDateTime(), default=utcnow)


class Event(Base):
    """Audit trail: every change to items and locations."""

    __tablename__ = "events"
    __table_args__ = (Index("ix_events_entity", "entity_type", "entity_id", "occurred_at"),)

    id: Mapped[int] = mapped_column(primary_key=True)
    entity_type: Mapped[str] = mapped_column(String(16))
    entity_id: Mapped[int] = mapped_column(Integer)
    action: Mapped[str] = mapped_column(String(32))
    summary: Mapped[str] = mapped_column(String(500), default="")
    data: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    user_id: Mapped[int | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"))
    workflow_id: Mapped[int | None] = mapped_column(Integer)
    op_id: Mapped[str | None] = mapped_column(String(64))
    # When it happened on the device (offline queue) vs when the server stored it.
    occurred_at: Mapped[datetime] = mapped_column(UTCDateTime(), default=utcnow, index=True)
    created_at: Mapped[datetime] = mapped_column(UTCDateTime(), default=utcnow)


class Printer(Base):
    __tablename__ = "printers"

    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(150))
    kind: Mapped[str] = mapped_column(String(16), default="zpl_tcp")  # zpl_tcp|browser
    host: Mapped[str] = mapped_column(String(255), default="")
    port: Mapped[int] = mapped_column(Integer, default=9100)
    dpi: Mapped[int] = mapped_column(Integer, default=203)
    options: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    default_template_id: Mapped[int | None] = mapped_column(
        ForeignKey("label_templates.id", ondelete="SET NULL")
    )
    is_default: Mapped[bool] = mapped_column(Boolean, default=False)
    is_active: Mapped[bool] = mapped_column(Boolean, default=True)
    created_at: Mapped[datetime] = mapped_column(UTCDateTime(), default=utcnow)


class Workflow(Base):
    __tablename__ = "workflows"

    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(150))
    description: Mapped[str] = mapped_column(Text, default="")
    icon: Mapped[str] = mapped_column(String(64), default="")
    color: Mapped[str] = mapped_column(String(16), default="")
    # receive|transition|move|audit|adjust
    kind: Mapped[str] = mapped_column(String(16))
    options: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    is_active: Mapped[bool] = mapped_column(Boolean, default=True)
    sort_order: Mapped[int] = mapped_column(Integer, default=0)
    created_at: Mapped[datetime] = mapped_column(UTCDateTime(), default=utcnow)
    updated_at: Mapped[datetime] = mapped_column(
        UTCDateTime(), default=utcnow, onupdate=utcnow
    )


class ClientOp(Base):
    """Operations sent by devices (online or from the offline queue). Makes retries idempotent."""

    __tablename__ = "client_ops"

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    user_id: Mapped[int | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"))
    type: Mapped[str] = mapped_column(String(32))
    status: Mapped[str] = mapped_column(String(16))  # applied|error
    result: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    performed_at: Mapped[datetime | None] = mapped_column(UTCDateTime())
    created_at: Mapped[datetime] = mapped_column(UTCDateTime(), default=utcnow)


class ScanRule(Base):
    """Which part of a scanned code goes into which field (Administration -> Scan rules).

    Rules run in ``sort_order``, on the device; the first that fits a scan fills its fields.
    ``type_ids`` [] = every item type. ``outputs``: 1-10 values, see services/scan_rules.py.
    """

    __tablename__ = "scan_rules"
    # Named like migration 0002 creates it (index=True would name it ix_scan_rules_sort_order).
    __table_args__ = (Index("ix_scan_rules_sort", "sort_order"),)

    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(150))
    enabled: Mapped[bool] = mapped_column(Boolean, default=True, server_default=text("1"))
    sort_order: Mapped[int] = mapped_column(Integer, default=0, server_default=text("0"))
    type_ids: Mapped[list[Any]] = mapped_column(JSON, default=list)
    outputs: Mapped[list[Any]] = mapped_column(JSON, default=list)
    created_at: Mapped[datetime] = mapped_column(UTCDateTime(), default=utcnow)
    updated_at: Mapped[datetime] = mapped_column(UTCDateTime(), default=utcnow, onupdate=utcnow)


class Setting(Base):
    __tablename__ = "settings"

    key: Mapped[str] = mapped_column(String(100), primary_key=True)
    value: Mapped[Any] = mapped_column(JSON)
