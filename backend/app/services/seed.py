"""Starter data for a fresh database. Everything here is ordinary data - edit freely in the app.

Preset "lifecycle" (default) models equipment that moves through
Received -> Installed -> RMA -> Shipped, plus hand-over to people and consumables.
"""

from __future__ import annotations

import copy
import logging

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from ..labels.presets import PRESETS
from ..models import Category, ItemType, LabelTemplate, LocationType, ScanRule, Status, Workflow
from .scan_rules import GS1_SERIAL_RULE
from .workflows import normalize_options

log = logging.getLogger("quickims.seed")

ITEM_LABEL = [
    {"type": "qr", "x": 1.5, "y": 1.5, "size": 22, "data": "{{qr}}", "ecc": "M", "quiet": 1},
    {"type": "text", "x": 25, "y": 1.6, "w": 23.5, "h": 9.4, "text": "{{name}}", "size": 9, "bold": True, "max_lines": 2},
    {"type": "text", "x": 25, "y": 11.2, "w": 23.5, "h": 3.6, "text": "{{type}}", "size": 6.5},
    {"type": "text", "x": 25, "y": 15.2, "w": 23.5, "h": 5, "text": "{{code}}", "size": 11, "bold": True, "font": "mono"},
    {"type": "text", "x": 25, "y": 20.4, "w": 23.5, "h": 3.4, "text": "{{ident.serial}}", "size": 6, "font": "mono"},
]
LOCATION_LABEL = [
    {"type": "qr", "x": 1.5, "y": 1.5, "size": 22, "data": "{{qr}}", "ecc": "M", "quiet": 1},
    {"type": "text", "x": 25, "y": 1.6, "w": 23.5, "h": 11.5, "text": "{{name}}", "size": 14, "bold": True, "max_lines": 2},
    {"type": "text", "x": 25, "y": 14, "w": 23.5, "h": 5, "text": "{{code}}", "size": 10, "bold": True, "font": "mono"},
    {"type": "text", "x": 25, "y": 19.6, "w": 23.5, "h": 3.8, "text": "{{path}}", "size": 6},
]
BLANK_LABEL = [
    {"type": "qr", "x": 1.5, "y": 1.5, "size": 22, "data": "{{qr}}", "ecc": "M", "quiet": 1},
    {"type": "text", "x": 25, "y": 7.5, "w": 23.5, "h": 7, "text": "{{code}}", "size": 13, "bold": True, "font": "mono"},
    {"type": "text", "x": 25, "y": 16.5, "w": 23.5, "h": 4, "text": "{{org}}", "size": 7},
]
SMALL_LABEL = [
    {"type": "qr", "x": 1, "y": 1, "size": 18, "data": "{{qr}}", "ecc": "M", "quiet": 1},
    {"type": "text", "x": 19.5, "y": 2, "w": 10, "h": 16, "text": "{{code}}", "size": 7, "bold": True, "font": "mono", "valign": "middle"},
]


def _prompt(key, label, ptype="text", target="attribute", required=False, scope="batch", kind="", options=None):
    return {"key": key, "label": label, "type": ptype, "target": target, "required": required, "scope": scope,
            "identifier_kind": kind, "options": options or []}


def seed_if_empty(db: Session, preset: str = "lifecycle") -> bool:
    has_data = any(
        db.scalar(select(func.count()).select_from(model)) for model in (Status, ItemType, Workflow, LocationType)
    )
    if has_data or preset == "none":
        return False

    # Label templates
    t_item = LabelTemplate(name="Item 50x25", target="item", width_mm=50, height_mm=25, elements=ITEM_LABEL, is_default=True)
    t_loc = LabelTemplate(name="Location 50x25", target="location", width_mm=50, height_mm=25, elements=LOCATION_LABEL, is_default=True)
    t_blank = LabelTemplate(name="Blank QR 50x25", target="blank", width_mm=50, height_mm=25, elements=BLANK_LABEL, is_default=True)
    t_small = LabelTemplate(name="Small 30x20", target="any", width_mm=30, height_mm=20, elements=SMALL_LABEL)
    db.add_all([t_item, t_loc, t_blank, t_small])
    # 32 mm wide templates for a 40 mm roll (BIXOLON SRP-S300); not default - Settings -> Labels
    # or the setup wizard can make them the defaults (POST /api/label-templates/presets).
    db.add_all([
        LabelTemplate(name=t["name"], target=t["target"], width_mm=t["width_mm"], height_mm=t["height_mm"],
                      elements=copy.deepcopy(t["elements"]), is_default=False)
        for t in PRESETS["roll40"]["templates"]
    ])

    # Location types
    lt = {}
    for i, (name, icon, prefix) in enumerate(
        [("Site", "office-building", "S-"), ("Room", "door", "RM-"), ("Rack", "server", "RK-"),
         ("Shelf", "bookshelf", "SH-"), ("Box", "package-variant", "BX-")]
    ):
        lt[name] = LocationType(name=name, icon=icon, code_prefix=prefix, code_mode="random", code_length=6,
                                sort_order=i, fields=[])
    lt["Site"].fields = [
        {"key": "address", "label": "Address", "type": "textarea", "required": False, "lookup": False, "list": False,
         "help": "", "unit": "", "options": [], "default": None},
        {"key": "contact", "label": "Contact", "type": "text", "required": False, "lookup": False, "list": False,
         "help": "", "unit": "", "options": [], "default": None},
    ]
    db.add_all(lt.values())

    # Statuses
    if preset == "lifecycle":
        statuses = [
            ("Received", "#2563eb", "package-down", True, False),
            ("Installed", "#16a34a", "check-circle", False, False),
            ("RMA", "#ea580c", "wrench", False, False),
            ("Shipped", "#7c3aed", "truck-delivery", False, True),
        ]
    else:
        statuses = [
            ("In stock", "#2563eb", "package-variant", True, False),
            ("In use", "#16a34a", "check-circle", False, False),
            ("In repair", "#ea580c", "wrench", False, False),
            ("Retired", "#64748b", "archive", False, True),
        ]
    st = {}
    for i, (name, color, icon, default, closed) in enumerate(statuses):
        st[name] = Status(name=name, color=color, icon=icon, sort_order=i, is_default=default, is_closed=closed)
    db.add_all(st.values())

    # Categories & item types
    cat_eq = Category(name="Equipment", icon="router-network", fields=[])
    cat_cons = Category(name="Consumables", icon="cable-data", fields=[])
    db.add_all([cat_eq, cat_cons])
    db.flush()

    def f(key, label, ftype="text", lookup=False, show=False, required=False):
        return {"key": key, "label": label, "type": ftype, "required": required, "lookup": lookup, "list": show,
                "help": "", "unit": "", "options": [], "default": None}

    device = ItemType(
        name="Device", icon="router-wireless", category_id=cat_eq.id, tracking="unit", unit="pcs",
        fields=[f("manufacturer", "Manufacturer", show=True), f("model", "Model", show=True),
                f("serial", "Serial number", "code", lookup=True, show=True), f("mac", "MAC address", "code", lookup=True)],
        name_template="{{f.manufacturer}} {{f.model}}", code_prefix="", code_mode="random", code_length=7,
        label_template_id=None,
    )
    consumable = ItemType(
        name="Consumable", icon="cable-data", category_id=cat_cons.id, tracking="bulk", unit="pcs",
        fields=[f("part_number", "Part number", "code", lookup=True, show=True)],
        code_prefix="C-", code_mode="random", code_length=6,
    )
    db.add_all([device, consumable])
    db.flush()

    first = list(st.values())
    received_or_stock = first[0]
    wf: list[Workflow] = []

    def add(name, kind, icon, color, options, description=""):
        wf.append(Workflow(name=name, kind=kind, icon=icon, color=color, description=description,
                           options=normalize_options(kind, options), sort_order=len(wf)))

    add("Receive", "receive", "package-down", "#2563eb",
        {"status_id": received_or_stock.id, "location": {"mode": "ask", "sticky": True}, "code": "ask",
         "print": {"mode": "auto", "copies": 1},
         "prompts": [_prompt("inbound_tracking", "Inbound tracking number", "code", "identifier", kind="tracking")]},
        "Register new items: scan or pick where they go, fill details, label prints automatically.")
    if preset == "lifecycle":
        add("Install", "transition", "check-circle", "#16a34a",
            {"status_id": st["Installed"].id, "location": {"mode": "ask", "sticky": True}, "note": "optional"},
            "Mark items as installed at a site: scan the site, then the items.")
        add("RMA", "transition", "wrench", "#ea580c",
            {"status_id": st["RMA"].id, "location": {"mode": "keep"}, "note": "optional",
             "prompts": [_prompt("rma_number", "RMA number", "text", "attribute", scope="batch"),
                         _prompt("rma_reason", "Fault / reason", "textarea", "attribute", scope="item"),
                         _prompt("rma_tracking", "Tracking number to vendor", "code", "identifier", kind="tracking")]},
            "Send faulty items back to the vendor.")
        add("Ship", "transition", "truck-delivery", "#7c3aed",
            {"status_id": st["Shipped"].id, "location": {"mode": "clear"}, "note": "optional",
             "prompts": [_prompt("tracking", "Tracking number", "code", "identifier", required=True, kind="tracking"),
                         _prompt("ship_to", "Ship to", "text", "attribute")]},
            "Ship items out: scan the parcel's tracking barcode, then the items in it.")
    add("Move", "move", "swap-horizontal", "#0891b2", {"location": {"mode": "ask"}},
        "Scan a destination (shelf, box, site), then everything you put there.")
    add("Check out", "transition", "account-arrow-right", "#db2777",
        {"assignee": "set", "location": {"mode": "keep"}, "note": "optional"},
        "Hand items to a person.")
    add("Check in", "transition", "account-arrow-left", "#65a30d",
        {"assignee": "clear", "location": {"mode": "ask", "sticky": True}, "note": "optional"},
        "Take items back and put them away.")
    add("Audit", "audit", "clipboard-check", "#475569", {"recursive": True, "move_unexpected": "ask"},
        "Count a shelf or box: scan everything there and see what is missing or misplaced.")
    add("Consume", "adjust", "minus-circle", "#b45309",
        {"mode": "remove", "location": {"mode": "ask", "sticky": True}, "item_type_ids": []},
        "Take consumables out of stock.")
    db.add_all(wf)
    # A device label with GS1 AI 21 is a device with that serial number (design F3a). Only fresh
    # databases get it: installs upgraded from earlier versions keep routing scans as before.
    db.add(ScanRule(**copy.deepcopy(GS1_SERIAL_RULE), sort_order=0))
    db.commit()
    log.info("Seeded starter data (preset '%s')", preset)
    return True
