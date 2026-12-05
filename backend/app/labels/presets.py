"""Ready-made label template sets.

"roll40": BIXOLON SRP-S300 (or similar) with a 40 mm roll. The printer prints 32 mm of it
(User's Manual V2.01 p.41), so every template is 32 mm wide; the length is free because the
cutter ends each piece. QR codes are at least 12 mm, text at least 6 pt. Fresh databases get
these four (seed.py), so this set stays as it is.

"rma40": one 32 x 40 mm label for items in RMA, added on demand (Administration -> Statuses ->
"Add the RMA 32x40 template"). It reads what the seeded RMA workflow stores: the fields rma_number
and rma_reason, and the newest tracking number (the one to the vendor).
"""

from __future__ import annotations

# Text never shrinks below 6 pt ("min_size"); codes may shrink further rather than lose characters.
ITEM_32x20 = [
    {"type": "qr", "x": 0.6, "y": 0.6, "size": 14.6, "data": "{{qr}}", "ecc": "M", "quiet": 1},
    {"type": "text", "x": 15.6, "y": 0.9, "w": 16, "h": 8.8, "text": "{{name}}", "size": 7, "bold": True,
     "max_lines": 3, "min_size": 6},
    {"type": "text", "x": 15.6, "y": 9.9, "w": 16, "h": 3.6, "text": "{{code}}", "size": 8.5, "bold": True,
     "font": "mono", "max_lines": 1},
    {"type": "text", "x": 15.6, "y": 13.8, "w": 16, "h": 5.4, "text": "{{ident.serial}}", "size": 6, "font": "mono",
     "max_lines": 2, "min_size": 6},
    {"type": "text", "x": 0.6, "y": 15.7, "w": 14.6, "h": 3.2, "text": "{{type}}", "size": 6, "align": "center",
     "max_lines": 1, "min_size": 6},
]
LOCATION_32x20 = [
    {"type": "qr", "x": 0.6, "y": 0.6, "size": 14.6, "data": "{{qr}}", "ecc": "M", "quiet": 1},
    {"type": "text", "x": 15.6, "y": 0.9, "w": 16, "h": 10.2, "text": "{{name}}", "size": 10, "bold": True,
     "max_lines": 3, "min_size": 6},
    {"type": "text", "x": 15.6, "y": 11.6, "w": 16, "h": 3.6, "text": "{{code}}", "size": 8, "bold": True,
     "font": "mono", "max_lines": 1},
    {"type": "text", "x": 0.6, "y": 15.7, "w": 31, "h": 3.8, "text": "{{path}}", "size": 6, "max_lines": 1,
     "min_size": 6},
]
BLANK_32x20 = [
    {"type": "qr", "x": 0.6, "y": 0.6, "size": 14.6, "data": "{{qr}}", "ecc": "M", "quiet": 1},
    {"type": "text", "x": 15.6, "y": 3.2, "w": 16, "h": 7.5, "text": "{{code}}", "size": 10, "bold": True,
     "font": "mono", "valign": "middle", "max_lines": 1},
    {"type": "text", "x": 15.6, "y": 11.4, "w": 16, "h": 3.4, "text": "{{org}}", "size": 6, "max_lines": 1,
     "min_size": 6},
]
ITEM_32x40 = [
    {"type": "qr", "x": 6, "y": 0.8, "size": 20, "data": "{{qr}}", "ecc": "M", "quiet": 1},
    {"type": "text", "x": 0.8, "y": 21.4, "w": 30.4, "h": 4.4, "text": "{{code}}", "size": 11, "bold": True,
     "font": "mono", "align": "center", "max_lines": 1},
    {"type": "text", "x": 0.8, "y": 26.2, "w": 30.4, "h": 6.6, "text": "{{name}}", "size": 7.5, "bold": True,
     "max_lines": 2, "align": "center", "min_size": 6},
    {"type": "text", "x": 0.8, "y": 33.1, "w": 30.4, "h": 2.9, "text": "{{type}}", "size": 6.5, "align": "center",
     "max_lines": 1, "min_size": 6},
    {"type": "text", "x": 0.8, "y": 36.2, "w": 30.4, "h": 3.0, "text": "{{ident.serial}}", "size": 6.5, "font": "mono",
     "align": "center", "max_lines": 1, "min_size": 6},
]

ITEM_RMA_32x40 = [
    {"type": "qr", "x": 0.6, "y": 0.6, "size": 14.6, "data": "{{qr}}", "ecc": "M", "quiet": 1},
    {"type": "text", "x": 15.8, "y": 0.8, "w": 15.6, "h": 5, "text": "{{status}}", "size": 11, "bold": True,
     "max_lines": 1, "min_size": 6},
    {"type": "text", "x": 15.8, "y": 6, "w": 15.6, "h": 3.6, "text": "{{code}}", "size": 8, "font": "mono",
     "max_lines": 1, "min_size": 6},
    # 5.5 mm tall, so the number can take a second line (up to 11 characters after "RMA "); 5 mm held one line
    {"type": "text", "x": 15.8, "y": 10.2, "w": 15.6, "h": 5.5, "text": '{{f.rma_number|before:"RMA "}}', "size": 7,
     "max_lines": 2, "min_size": 6},
    {"type": "line", "x": 0.6, "y": 15.8, "w": 30.8, "h": 0, "thickness": 0.3},
    {"type": "text", "x": 0.6, "y": 16.4, "w": 30.8, "h": 7, "text": "{{name}}", "size": 8, "bold": True,
     "max_lines": 2, "min_size": 6},
    {"type": "text", "x": 0.6, "y": 23.8, "w": 30.8, "h": 3.6, "text": '{{ident.serial|before:"S/N "}}', "size": 7,
     "font": "mono", "max_lines": 1, "min_size": 6},
    {"type": "text", "x": 0.6, "y": 27.8, "w": 30.8, "h": 6.8, "text": "{{f.rma_reason}}", "size": 7, "max_lines": 2,
     "min_size": 6},
    # two lines: "To vendor" and a tracking number of up to 22 characters (one 6 pt line held 14, no UPS or USPS number)
    {"type": "text", "x": 0.6, "y": 34.7, "w": 30.8, "h": 5.2, "text": '{{ident_new.tracking|before:"To vendor "}}',
     "size": 6, "max_lines": 2, "min_size": 6},
]

PRESETS: dict[str, dict] = {
    "roll40": {
        "name": "40 mm roll (BIXOLON SRP-S300, 32 mm printable)",
        "description": "Templates 32 mm wide for a 40 mm linerless roll; the cutter ends each label.",
        "templates": [
            {"name": "Item 32x20 - 40 mm roll", "target": "item", "width_mm": 32, "height_mm": 20,
             "elements": ITEM_32x20, "default_for": "item"},
            {"name": "Location 32x20 - 40 mm roll", "target": "location", "width_mm": 32, "height_mm": 20,
             "elements": LOCATION_32x20, "default_for": "location"},
            {"name": "Blank QR 32x20 - 40 mm roll", "target": "blank", "width_mm": 32, "height_mm": 20,
             "elements": BLANK_32x20, "default_for": "blank"},
            {"name": "Item 32x40 - 40 mm roll", "target": "item", "width_mm": 32, "height_mm": 40,
             "elements": ITEM_32x40, "default_for": None},
        ],
    },
    "rma40": {
        "name": "RMA label for the 40 mm roll",
        "description": ("A 32 \u00d7 40 mm label for items in RMA: status, QuickIMS code, RMA number, fault and the "
                        "tracking number to the vendor."),
        "templates": [
            {"name": "Item RMA 32x40 - 40 mm roll", "target": "item", "width_mm": 32, "height_mm": 40,
             "elements": ITEM_RMA_32x40, "default_for": None},
        ],
    },
}
