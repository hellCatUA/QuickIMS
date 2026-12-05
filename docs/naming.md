# Automatic names

Each item type can have a rule that names new items, for example "the category's short name and the serial
number": an access point in category *Wi-Fi* (short name `AP`) with serial number `2236K0012345` is named
`AP-2236K0012345`. The rule is used when an item is saved without a name, and when someone presses
**Auto-name**. A name never changes by itself afterwards: printed labels keep matching the item.

Who can do what: administrators set the rules and the category short names; editors and administrators
create items, use Auto-name on one item and on many; viewers see names only.

## Setting up a rule

Administration → Item types → (edit a type) → **Auto-name**.

- **Off · On.** Off means new items saved without a name are called after their type (e.g. "Device").
  Turning a rule off asks first; the change is stored when you save the type.
- **Quick setup** replaces the rule with a ready one:
  - *Manufacturer + model* (offered when the type has the fields `manufacturer` and `model`): the
    seeded rule, e.g. `Ubiquiti U6-Lite`.
  - *Serial number*: the serial number alone.
  - *Prefix + serial number…*: a prefix, a separator (default `-`) and the serial number. The prefix is
    the category's short name, the category's name, a field of the item, a fixed text (e.g. `WH1`), or a
    value asked when scanning (e.g. a lot or batch prefix, see below). *Serial number from* picks the
    field the serial number comes from; the example line shows the result.
  The serial number part is *Required*: an item without one is named after its type, and the form
  warns "Serial number is empty – the name will be “Device”." Saving is never blocked.
- **Name parts.** The rule is shown as chips (fields) and boxes (fixed text). *+ Field* adds a field
  (chosen by source: Item, Fields, Codes, Type, Category, Status, Location, Other, Asked when scanning),
  *+ Text* adds text, *+ Ask when scanning* adds an asked value (at most three per type). Tap a chip
  for its options:
  - *Text before* and *Text after*: printed only when the field has a value, so a separator disappears
    together with an empty part;
  - *If empty, use*: another field, or a fixed text;
  - *Letters*: as is, UPPERCASE or lowercase;
  - *Required – without it, use the type name*;
  - ◀ ▶ move the part, *Remove* deletes it.
  Text boxes refuse `{`, `}` and `|`.
- **Preview** with *Sample values* or with *An item…* of this type (search by name, code or serial).
  **Test with a scan**: scan a device label (the COM scanner works too while the editor is open); the
  scan rules (Administration → Scan rules) read it as Receive will, and the preview shows the name with
  its values. A scan that no rule recognizes is used as the serial number.
- **Notes** under the rule say what happens with empty parts, e.g. "Category “Wi-Fi” has no short name,
  so this part is left out." or "Uses the QuickIMS code, which is known only after saving."
- **Edit as text** shows the rule as stored (see [The rule as text](#the-rule-as-text)) with a check
  line. A rule that does not parse is refused on Save ("Invalid automatic name").

On New item and Edit item, administrators open these settings with the ⚙ button next to the name, or with
*Set it up* when a type has no rule.

### Category short names

Administration → Categories → (edit) → **Short name** (at most 16 characters, e.g. `AP`, `SW`). Used in
automatic names and on labels (*Category → Category short name* in the
[label editor](printing.md#designing-labels)). A sub-category without its own short name uses the nearest parent's. There
is no automatic fallback to the long category name (it would not fit a 32 mm label); if you want one,
choose *If empty, use → Another field… → Category* on the chip.

## Values asked when scanning

A rule can contain a value that is asked when items are created, for example a *Name prefix* such as
`LOT7` (quick setup *Prefix + serial number… → Ask when scanning*, or *+ Ask when scanning*; the chip's
*Question* is what people are asked).

- **New item** asks it once per item, under the name.
- **Receive – One by one** asks it once in the setup card, for every item of the run.
- **Quick scan** asks it in the setup and shows it as a chip while scanning; one device can get its own
  value in the review.

It is **never filled in by itself**: a new batch must not silently get the previous batch's prefix. The
value used last for the type on this device is offered as a chip, e.g. **Last: LOT7**; one tap fills it.
The value is recorded in the item's history (not stored as a field), and Auto-name on that item later uses
the recorded value unless you give a new one.

## Creating items

New item (and the Receive forms): with a rule, the Name box stays empty and shows the name the item will
get, e.g. `Automatic: AP-2236K0012345`. It follows the form as you fill it in.

- Type in the box to use your own name; clear the box to go back to the automatic name. **Auto-name**
  also brings the automatic name back.
- A rule that uses the QuickIMS code shows `•••••••` until the item is saved ("The QuickIMS code is
  filled in when the item is saved.").
- The server makes the final name when the item is saved, after its code, codes and fields are stored,
  so the saved name equals the preview.
- **Offline** (also while QuickIMS restarts behind the proxy), the item is saved on this device and named
  when the queued change reaches the server. When the connection breaks while an item is being created,
  the form scrolls up to say so (a message at the bottom says it too) and keeps what you entered: the item
  may have been created. **Check the Items list** looks for it without leaving the form, and the answer
  shows under the message:
  - **Found:** the item, with a link to it. It is looked up by the codes that belong to one item only - the
    QuickIMS label code, the serial number, MAC address, IMEI, asset tag and fields marked unique - never
    by a part number or product barcode, which many items share. A form without such a code (a box of
    cables with its part number) finds the items of its type made since then with the same values (and
    the same name, if you typed one), each with the time it was made.
  - **Not found in the Items list - you can create it again.** The next **Create** makes it.
  - **Could not check the Items list: …** while QuickIMS still cannot be reached; try again later.

  Until the check has found nothing, **Create** asks first - "This item may already exist" with **Check
  the Items list** and **Create again**, or, once it was found, "This item is already in the Items list" -
  so a second tap never makes a second copy by mistake. If you open the item found (or another page) and
  come back with the browser's Back button, the form, the message and the question are still there.
- A field the server finds wrong ("Please check the fields", e.g. a required field left empty) shows its
  own message, and the form keeps that field in view with the cursor in it.
- Items created by the CSV/Excel import are named by the rule too (without asked values).

## Renaming items

- **One item:** Edit item → **Auto-name** → "New name: …" → **Use it** → **Save**. The rename is
  recorded in the item's history. Renaming needs a connection.
- **Many items:** Items → select items → **Auto-name**. The dialog asks for the values the selected types
  ask when scanning (leave one empty to keep each item's own recorded value), shows the new names first
  (*Code · Now · New*, with how many stay unchanged, and which types have no rule), and **Rename N items**
  renames all of them at once (all or nothing, at most 2000 items).
- A type without a rule: **Auto-name** explains "Device has no automatic name."; administrators get
  *Set it up*.

## The rule as text

The rule is stored as text with `{{…}}` parts (the chips write it for you). Each part is a path, then
optional filters separated by `|`:

| Path | Value |
|---|---|
| `f.<key>` | a field of the item, e.g. `f.manufacturer` |
| `ident.<kind>` | the first code of that kind: a scannable code field (e.g. `ident.serial`) or a code such as `ident.mac` |
| `category.short`, `category.name`, `category.path` | the category's short name (inherited), name, full path |
| `type.name`, `status.name` | the item type, the status |
| `location.name`, `location.path`, `location.code` | where the item is |
| `code` | the QuickIMS code |
| `quantity`, `unit`, `notes`, `assignee`, `item.created` | other item values (`assignee` = handed to) |
| `date` | the date the item is created |
| `input.<key>` | a value asked when scanning, e.g. `input.prefix` |

| Filter | Effect |
|---|---|
| `or:<path>` or `or:"text"` | use another field, or a text, when the value is empty |
| `upper`, `lower` | change the letters |
| `required` | when the value is empty, the whole name is empty, and the item is named after its type |
| `before:"text"`, `after:"text"` | add text before or after the value, only when there is a value |

Examples (sample values):

| Rule | Name |
|---|---|
| `{{f.manufacturer}} {{f.model}}` | `Ubiquiti U6-Lite` |
| `{{category.short\|after:"-"}}{{ident.serial\|required}}` | `AP-2236K0012345`; without a short name `2236K0012345`; without a serial number `Device` |
| `{{input.prefix\|after:"-"}}{{ident.serial\|required}}` | `LOT7-2236K0012345` |
| `WH1-{{ident.serial\|required}}` | `WH1-2236K0012345` |
| `{{f.site\|or:"WH1"\|after:"-"}}{{ident.serial}}` | `WH1-2236K0012345` when the item has no site |

Names are one line: runs of spaces become one space, and names are cut to 255 characters. Text between
parts is kept as written (`{{f.pre}}-{{f.serial}}` gives `-SN1` when `pre` is empty); the chips write
separators as *Text before/after* instead, so they disappear with their part. Filters in another order
than `or`, letters, `required`, `before`, `after` still work, but the chip shows a lock and can be changed
only as text.

## What stays the same after an upgrade

- Stored names never change unless someone uses Auto-name.
- Existing rules keep their meaning. Two small differences apply to names made from now on:
  `{{ident.<kind>}}` also sees scannable code fields (it was empty for a serial number kept in a field),
  and runs of spaces become one space.
- Types without a rule keep naming items after the type.

See also: [Receiving](receiving.md) (asked values in One by one and Quick scan, names in the review),
[Labels and printers](printing.md#designing-labels) (the same fields on labels), [Scanners](scanners.md).
