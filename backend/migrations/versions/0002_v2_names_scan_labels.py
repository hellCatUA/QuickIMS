"""v2: automatic names, scan rules, label templates per status and category

Revision ID: 0002
Revises: 0001
Create Date: 2026-11-30

Written by hand, additive only: plain ADD COLUMN (nullable or with a server default) and one new
table. Existing rows keep every value; nothing is converted.
"""
from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "0002"
down_revision = "0001"
branch_labels = None
depends_on = None


def _cols(table):
    return {c["name"] for c in sa.inspect(op.get_bind()).get_columns(table)}


def upgrade() -> None:
    # Plain ALTER TABLE ... ADD COLUMN only, never batch_alter_table: recreating `statuses` or `categories`
    # under PRAGMA foreign_keys=ON (db.py:27) would fire ON DELETE SET NULL on items.status_id/category_id.
    # No FOREIGN KEY on the new link columns (adding one needs a recreate); the API validates the ids and
    # DELETE /api/label-templates/{id} clears them. Every step checks first, because SQLite DDL is not reliably
    # transactional here: a start after a half-applied upgrade finishes the job.
    if "label_template_id" not in _cols("statuses"):
        op.add_column("statuses", sa.Column("label_template_id", sa.Integer(), nullable=True))
    if "label_template_id" not in _cols("categories"):
        op.add_column("categories", sa.Column("label_template_id", sa.Integer(), nullable=True))
    if "short_name" not in _cols("categories"):
        op.add_column("categories", sa.Column("short_name", sa.String(16), nullable=False, server_default=""))
    if "naming" not in _cols("item_types"):
        op.add_column("item_types", sa.Column("naming", sa.JSON(), nullable=True))
    if not sa.inspect(op.get_bind()).has_table("scan_rules"):
        op.create_table(
            "scan_rules",
            sa.Column("id", sa.Integer(), primary_key=True),
            sa.Column("name", sa.String(150), nullable=False),
            sa.Column("enabled", sa.Boolean(), nullable=False, server_default=sa.text("1")),
            sa.Column("sort_order", sa.Integer(), nullable=False, server_default=sa.text("0")),
            sa.Column("type_ids", sa.JSON(), nullable=False),
            sa.Column("outputs", sa.JSON(), nullable=False),
            sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
            sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
        )
        op.create_index("ix_scan_rules_sort", "scan_rules", ["sort_order"])


def downgrade() -> None:
    # Development only. The added columns stay: dropping a column on SQLite recreates the table (see above),
    # and code at 0001 ignores nullable or defaulted columns. PRAGMA foreign_keys cannot be changed inside the
    # transaction that run_migrations opens (db.py:39-48), so a recreate would fire the foreign key actions.
    op.drop_index("ix_scan_rules_sort", table_name="scan_rules")
    op.drop_table("scan_rules")
