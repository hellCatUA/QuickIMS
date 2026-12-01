# Receiving

**Workflows → Receive** registers new items. It has two modes, chosen with the toggle at the top of its setup
card and remembered for each workflow on each device:

- **One by one** - a form per item: scan or type its codes, check the fields, *Save item*. The label prints
  after each item.
- **Quick scan** - scan a whole parcel of devices one after another without touching the screen, review the
  list, set a category (or type, status, location, a field) per device or for many at once, then confirm.
  The items are created together and their labels print in scan order.

What a scanned code fills in is decided by the **scan rules** (Administration → Scan rules): which part of a
device label is the serial number, the MAC address or the part number. Both modes, and New item, use them.

Who can do what: editors and administrators run Receive, Quick scan included; administrators change the
workflow's options and the scan rules, and only they can receive a second item with a serial number that is
already in QuickIMS (*Receive anyway*).

## Choosing the mode

The toggle **One by one · Quick scan** is shown when the workflow offers Quick scan (Administration →
Workflows → Receive → *Quick scan* → *Offer Quick scan*, on by default) and receives at least one type that
is counted per unit (Quick scan does not take types counted by quantity: receive those one by one).

- A workflow whose *QuickIMS label* is *Always scan a pre-printed label* shows "Quick scan generates QuickIMS
  codes – this workflow needs pre-printed labels." instead: Quick scan always makes new codes.
- The mode used last on a device is kept for that workflow; a device that never used Receive starts in the
  workflow's *Start in* (*One by one* unless an administrator chose *Quick scan*).

## One by one

The setup card asks once per run: the *Item type* (or scan the product's barcode, if the type has that
code), where the items go (*Scan the location label or choose…*), the workflow's questions (for example
*Inbound tracking number*) and the values the type's automatic name asks (see [Automatic names](naming.md)).
*Start receiving* opens the form; every *Save item* creates one item and prints its label when the
workflow says so.

Where a scan goes, in this order:

1. **A focused scan field** (a code field, a text, link or e-mail field, a code question, the QuickIMS label)
   takes the scan - also a scan from the COM scanner - and replaces its value.
2. **A known code:** a location label sets the location; a product barcode (exactly the barcode of a type)
   sets the type; a pre-printed QuickIMS label from *Labels → Pre-printed QR labels* goes into *QuickIMS
   label*; the code of an item already in QuickIMS is refused ("… already belongs to …").
   - A GS1 code with a serial number (AI 21) is a device, not a product barcode.
   - A parcel's tracking number is not "an item already in QuickIMS": scanning the parcel label again fills
     the tracking question. A part number or product barcode is not either (every device of a model has
     the same); it goes on to the scan rules.
3. **Scan rules:** the values of the first rule that fits go into their fields, also while the QuickIMS label
   is highlighted. A filled field is never overwritten: "Serial number is already filled (FOC111). Save this
   item first, or clear the field."
4. **No rule fits:** a tracking number goes to the tracking question.
5. **The highlighted field**, as before. When the workflow can scan a pre-printed QuickIMS label (*Scan a
   pre-printed label, or generate*) and this device knows which codes are pre-printed (online, or offline
   once it has synced with this version of QuickIMS), the QuickIMS label takes only those codes and codes that start with the
   type's code prefix; a plain serial number goes to the first empty code field instead. Focus the QuickIMS
   label field to put any code into it.
6. **The same value twice** is not used again: a value that is already in another code field of the form
   gives "Already scanned: Serial number of this item", one that was saved earlier in this run "Already
   received in this run: #2 Ubiquiti U6-Lite" - with the *Already scanned* sound (see
   [Scanners](scanners.md#quickims-confirmations-on-the-scanner)).

Values stored from scans have no AIM ID (`]C0`, `]Q1`, …) and no control characters. A keyboard-mode scan
typed into a focused field stays in that field (no rules) and is only checked for doubles.

## Quick scan

### 1. Set up: "What are you receiving?"

Everything here is optional - each device can be changed in the review:

| Control | What it does |
|---|---|
| *Type / model* | The type of the devices, or *Set later (per device)*. The only unit type of the workflow, or the one used last here, is chosen already. Scanning a product barcode chooses its type. |
| *Category* | *Type default (…)* or any category. |
| *Put into* | Scan the location label or choose. With the workflow's location *Ask*, a location is needed by *Confirm* at the latest. |
| *Status* | *Workflow default (…)* or any status. |
| *Name prefix* (and other asked values) | Only when the type's automatic name asks for them. Never filled in by itself; **Last: LOT7** fills in the value used last. |
| *Same for every device (optional)* | The type's fields that are not codes, e.g. *Manufacturer* and *Model*: copied into every device. |
| Batch questions | The workflow's questions, e.g. *Inbound tracking number*. |

**Start scanning** - or just scan the first serial number. On this screen a scan goes into the focused
input; a location label sets *Put into*; a product barcode sets the type; a tracking number fills the
tracking question; a required code question that is still empty takes it; anything else starts the batch
as its first device ("Started scanning").

### 2. Scan

Scan the parcel's tracking label and the shelf label (they count for the devices scanned after them), then
every serial number, without touching the screen. Each scan gets a sound and a colored line (the banner);
the most important ones:

| Banner | Color | Meaning |
|---|---|---|
| `#12 · 2236K0012345` | green | a new device |
| `#12 · MAC address added` | green | a code added to the device scanned last |
| `Already scanned · #4` | amber | a repeat: nothing is added, row #4 flashes and counts ×2 (*Already scanned* sound) |
| `Already in QuickIMS · AP-2236K0012345 (7K3M9QX)` | red | a device that is already in QuickIMS: listed, but not created |
| `Already received – waiting to be sent` | red | received on this device earlier and not sent yet |
| `New parcel · UPS 1Z999AA1… – for the next devices` | blue | the tracking number for the next devices; *Undo – add as a device* when it was a serial number |
| `Location: Main / Rack A / Shelf A-3 – for the next devices` | blue | where the next devices go; *Undo* |
| `Type: U6-Lite – for the next devices` | blue | a product barcode: the type of the next devices; *Undo* |
| `#13 · 0817882021345 looks like a product barcode` | amber | kept as a device (a numeric serial number is never dropped); *Undo* |
| `#13 · MAC 00:11:22:AA:BB:CC – scan its serial number` | amber | a code without a serial number |
| `#12 has another MAC address – not changed` | amber | the code conflicts with the device scanned last |
| `Matches #3 and #7 – not added` | amber | the scan has codes of two different devices |
| `Not saved: UAP-AC-PRO` | gray | a scan rule says *Ignore* |
| `Pre-printed QuickIMS label – use One by one to pair it` | amber | Quick scan makes new codes; pre-printed labels are paired one by one |
| `This batch is full – review and confirm it` | red | 500 devices |

- **The counter** shows the devices and chips: *need attention*, *repeats ignored*, *in QuickIMS*,
  *waiting to be sent*.
- **The chips** under the banner are what the next devices get: type, category, location, status, tracking
  number, prefix. Tap one to change it, then **Change for all N** (every device of the batch) or **Only for
  new scans** (the devices scanned from now on; a line in the list marks the change). Nothing changes
  earlier devices without one of these two.
- **The list** shows the newest device first. Lines such as `Parcel 2 · UPS 1Z…`, `From here: Shelf B-1` or
  `From here: U6-Lite` mark where the context changed. Tap a device to edit it.
- **Type a serial number and press Enter** adds a device without a scanner.
- **Undo** takes back the last scan or change (up to 20); **Review (24)** goes on.
- While scanning and reviewing the screen stays on, where the browser allows it.

How one device is put together:

- A scan that a rule reads gives all its values at once (`SN:…;MAC:…;PN:…` → serial number, MAC address and
  part number of one device). A scan that no rule reads is the device's serial number - or the field the
  workflow names in *In Quick scan, a scan that no rule recognizes is saved as*.
- A serial number starts a new device, unless the device scanned last has no serial number yet and none of
  these values: then it completes that device. So *MAC first, serial number second* is one device.
- Other codes (a MAC address, a part number) go into the device scanned last when it has a serial number and
  no such value yet; otherwise they start a new device marked *Needs serial* ("… – scan its serial number").
- A GS1 code with a serial number (`(01)…(21)…`) is a device; when its GTIN is the product barcode of a type
  the workflow receives, the device gets that type.
- Repeats count by the codes that identify a device - serial number, MAC address, IMEI, asset tag, fields
  marked *Unique*, and the batch's serial number field - never by part numbers or product barcodes, so two
  devices of one model are never a repeat.
- Online, QuickIMS also checks every device with the server right after the scan: a device found there turns
  red late ("#13 is already in QuickIMS · …"), and a scan that was a location or product label after all
  becomes that context change ("That was the location label Shelf B-1 – removed #13").

### 3. Review

*Review 24 devices* with `21 ready · 2 need attention · 1 skipped · 3 repeats ignored`, the filters *All ·
Ready · Attention · Skipped*, and "Checked with QuickIMS 10:42" with *Check again* ("Not checked –
offline" without a connection).

- **On a phone** every device is a card. Its chips change one device in two taps: the category chip opens
  the category list (the type's own categories first, under *Suggested*); the type, status and location
  chips work the same way. Tap the card for the device editor.
- **On a computer** the list is a table with a select for the type, category and status of each device and a
  button for its location.
- **Select** puts check boxes on the devices and a bar with *Category…*, *Type…*, *Status…*, *Location…*,
  *Set field…* (choose a field, enter the value; empty clears it), *Remove* and *Select all*. Each change is
  one step for **Undo**. Which devices are selected never decides which are created.
- **The device editor** (*Device #12*): its serial number and other codes, the name (automatic until you type
  one, see [Automatic names](naming.md)), the asked values for this device only, type, category, status,
  location, the fields (required ones always; the others under *More fields*), *Remove from batch*, and for
  an administrator on a device that is already in QuickIMS: *Receive anyway (creates a second item with
  this serial number)*.
- **Scanning on this screen** finds the device: its row scrolls into view and flashes. A code that is not in
  the batch shows "… is not in this batch" with *Add to batch*.

What the chips on the devices mean:

- Must be fixed first (red): *Type needed*, *Fill in: Model, …* (required fields of the device's type and
  category, and required item questions), *Choose a location* (when the workflow asks for one). **Confirm**
  then reads *Fix 2 devices first*; tapping it shows the first one.
- Warnings (amber, they do not stop Confirm): *Needs serial*, *Looks like a product barcode*.
- Not created (skipped): *In QuickIMS: …* (unless an administrator ticked *Receive anyway*), *Waiting to be
  sent*.

### 4. Confirm and labels

**Confirm 21 devices** creates one item per device, each with its own operation: one bad device does not stop
the others. Every device shows *Saving…*, then ✓ with its name and QuickIMS code (a link), *Waiting for
connection*, or why it failed with **Fix** (the editor; saving sends it again) and **Skip**. One sound sums
up the batch: accepted when all were created, *Needs attention* when some wait, *Scan rejected* when some
failed.

The labels follow the workflow's *Print label after saving*:

- **Automatically**, when this device's printer (*This device* → *Printing*, else the default printer)
  prints by itself - a network printer, a USB printer on the server, or one on this computer through the
  Web Print SDK - and there is a connection: the labels of the created devices print in scan order, 100 per
  print job. A label that cannot print does not stop the others: "1 label not printed: AP-2236K… – …" with
  **Print alone** (the print dialog for that item). A Web Print SDK printer may need a tap before the
  browser lets it print; labels it refused stay under *Print N labels*.
- **Ask**, or *Automatically* without such a printer (none, or a PDF printer): the print dialog opens with
  all the labels, on the workflow's *Label template* and *Copies*.
- **No**: a *Print N labels* button.
- Devices still waiting for the connection get their labels when they are created, while this screen is
  open; otherwise *Print N labels* is offered the next time. Printed labels are remembered, so nothing
  prints twice. *Print labels again* prints them all again.

The template is the workflow's *Label template*; *Automatic (status, category or type)* uses the template of
the item's status, else its category's, else the printer's default template, else the type's (see
[A label per status or category](printing.md#a-label-per-status-or-category)).

**New batch** keeps the type, category, location, status and the *Same for every device* fields, and clears
the devices, the asked values and the parcel. **Done** clears the batch and goes back to Workflows.

### Kept on this device

The batch is saved in this browser after every scan, for each workflow, until *Done*, *New batch* or
*Discard*. Closing the tab or reloading loses nothing: Receive offers "A batch from 10:42 is not finished (24
devices)." with **Continue** and **Discard** ("Discard 24 scanned devices? Nothing has been created yet.";
after Confirm: "Clear the list? Created items stay in QuickIMS."). A batch someone else scanned on this
device can only be discarded ("This batch was scanned by Anna.").

A reload while saving never creates a device twice: each device's operation id is stored before it is sent,
and a device sent again with the same id is answered "duplicate" by the server. An operation discarded under
*Sync* is not sent again: its device shows *Discarded under Sync* with **Send again** and **Skip**.

A browser that cannot keep data (some private windows) shows "This browser does not keep the list if the page
reloads – finish the batch before you leave the page."

### Offline

Scanning, the repeats, the review and Confirm work without a connection: the scan rules and the codes of
QuickIMS's items are kept on this device. The review says "Not checked – offline"; confirmed devices show
*Waiting for connection* and are created when the connection is back (also when QuickIMS was only down behind
the reverse proxy), and their labels print then if the screen is open. Names are made by the server when the
devices arrive. Once created, the new serial numbers are found on this device at once, also offline.

### Duplicates

- In the batch: a repeat never becomes a second device (*Already scanned*).
- Already in QuickIMS, or waiting on this device: listed and skipped.
- On the server: a device whose serial number, MAC address, IMEI, asset tag, *Unique* field or batch serial
  number field is already on another item (not archived) is refused - also when two phones receive the same
  box, or a queued device arrives late: "Serial number 2236K0012345 is already on AP-2236K0012345
  (7K3M9QX)". *Receive anyway* is honored for administrators only.
- A field can count as such a code: Administration → Item types (or Categories) → the field → *Unique – warn
  when another item has the same value* (code and text fields with *Find by scanning*).

### Limits

- 500 devices per batch (from 200 the counter shows how many are left).
- Types counted by quantity are received one by one.
- Pre-printed QuickIMS labels are not used: Quick scan makes new codes and prints the labels after Confirm.

## Scan rules

Administration → **Scan rules** (administrators). "Scan rules read the labels on devices: which part of a
scanned code is the serial number, the MAC address or the part number. QuickIMS tries them in order; the
first rule that fits a scan fills its fields. A scan that no rule fits goes to the highlighted field, as
before."

- **+ Rule** opens the rule editor.
- **Add common rules** adds ready rules; tick the labels your devices carry:
  - *Serial number in GS1 codes (AI 21)*
  - *Part number in GS1 codes (AI 240)*
  - *“S/N”, “SN” or “Serial” before the serial number*
  - *“MAC” before the MAC address*
  - *A bare MAC address (12 hex digits)* - some makers use the MAC address as the serial number; then add a
    rule that saves the same value into both
  - *“P/N”, “PN” or “Part” before the part number*
  - *Several values with names (SN:…;MAC:…;PN:…)*
  The ticked ones are added at the end of the list, in an order that works: *Several values with names*
  before the *“S/N” …* rule, which would otherwise read `SN:FOC1;MAC:…` as one long serial number. A rule
  added later also goes to the end - move it with ▲ ▼.
- **Learn from a device label**: scan each barcode of one device label; every scan suggests a rule (a GS1
  serial number, named values, parts separated by `;` `,` `|`, a known label text such as `S/N`, a MAC
  address, the whole scan - or *Ignore* for a product barcode), with *Add rule*, *Change…* (the rule
  editor) and *Ignore*.
- **Test a scan** ("Scan a device label to test the rules", *For type*) shows the scan as it arrived -
  control characters as ⟨GS⟩ ⟨CR⟩ ⟨LF⟩ ⟨TAB⟩, and the AIM ID that was removed - and the rule that fits with
  its values, or "No rule fits. Receive puts it into the highlighted field; Quick scan saves it as the serial
  number." Nothing is saved.
- The list: each rule with a summary such as "Text after “S/N” → Serial number · all types", *On*/*Off*,
  ▲ ▼ (the order), edit and delete.

While this page is open, scans from the COM scanner go to its test box, the open rule editor or *Learn*.

### The rule editor

| Part | Controls |
|---|---|
| *Name* | suggested from the first value, e.g. "Serial number after S/N" |
| *Scan a sample label (optional)* | "Found in the sample:" chips (*Whole scan*, *Text after “S/N:”*, *GS1 21: FOC123*, *SN = FOC123*, *Line 2: MAC:…*, *Part 2: …*); tapping one sets *Where it is* |
| Per value: *Save into* | a field of the item types, a code (*Serial number*, *MAC address*, *Part number*, …) or *Ignore (do not store)* |
| *Where it is* | *Whole scan* · *Text after* (one or more texts; *Stop at the first space*) · *GS1 element* (21 serial number, 01 GTIN, 240 part number, …) · *Named value* (`SN`, `MAC`, `PN`; `S/N` = `SN`) · *Part* (number, from the start or the end, separator) · under *More…*: *Pattern (advanced)* (a regular expression; *Match case*) |
| *It must look like* | *Anything* · *MAC address* · *Digits* · *Letters and digits* · *Starts with*; *Length from … to …* |
| *Clean up* | *Remove spaces* · *UPPERCASE* · *Remove - : .* · for MAC addresses the format (`AA:BB:CC:DD:EE:FF`, `AABBCCDDEEFF`, `aabb.ccdd.eeff` or as scanned) |
| *Required* | off: the rule also fits without this value |
| | the live line "From the sample: FOC1234X0YZ" or "Not found in the sample"; *Another value from the same scan* (up to 10) |
| *Use for* | *All item types* or *Only:* some types; *On* |

How rules are used:

- The first rule (from the top) that fits wins. A rule fits when every required value is found and looks
  right; a rule whose values are all optional fits when one of them is found. Rules that are off, and rules
  for other types, are skipped; while the type is not known yet (Quick scan, *Set later*) every rule that is
  on is tried. Put specific rules above general ones.
- *Ignore* values are dropped: a rule with only *Ignore* values silences noise such as part numbers in Quick
  scan ("Not saved: …").
- Rules work in Receive (both modes), New item and Edit item, and the test boxes (this page, and *Test with a
  scan* of an automatic name). They travel with the app's saved data, so they work offline too.
- Without rules everything routes as before; Quick scan then takes every scan that is not a known label or a
  tracking number as a serial number.
- New installations start with *Serial number in GS1 codes (AI 21)*; an upgraded installation starts with no
  rules, so nothing changes until you add some.

### Codes with several lines

A 2D code can hold several lines (`SN:FOC123` and `MAC:00:11:22:33:44:55` on separate lines):

- **COM scanner (USB Serial):** the scanner sends each line on its own, a few milliseconds apart. In
  Receive, New and Edit item, on the Scan rules page and in the automatic name's test box QuickIMS joins lines
  that arrive within 60 ms into one scan, so a rule sees the whole code. When no rule fits the joined code, it
  is split into its lines again and each line is handled as before.
- **Keyboard mode:** each line arrives as a scan of its own (the scanner types it and presses Enter). Rules
  with *Named value* or *Text after* still put every value into the same device, but a *Part* rule that counts
  lines needs the COM scanner or the camera.
- **Camera:** the whole code arrives at once.

See [Scanners](scanners.md) for the COM scanner.

## Workflow options

Administration → Workflows → **Receive**:

| Option | Choices |
|---|---|
| *Status of new items* | *Type default* or a status |
| *Location* | *Ask (scan or choose)* · *Always the same location* · *Do not ask* |
| *QuickIMS label* | *Scan a pre-printed label, or generate* · *Always scan a pre-printed label* (no Quick scan) · *Always generate* |
| *Type fields in the form* | *All* · *Only required* · *None* (Quick scan's device editor always shows the required ones) |
| *Print label after saving* | *Automatically (on the device's label printer)* · *Ask* · *No* |
| *Label template* | *Automatic (status, category or type)* or a template |
| *Quick scan* → *Offer Quick scan* | on by default |
| *Start in* | *One by one* · *Quick scan*; each device then remembers the mode it used last |
| *In Quick scan, a scan that no rule recognizes is saved as* | *Automatic (the type's serial number field)* or another field or code |
| *Questions* | *Once* (for the whole batch) or *Per item*; in Quick scan the parcel's tracking label goes to the first question asked *Once* that is stored as a *Searchable code (tracking no…)* of the code kind `tracking` (or none) |

## Trying it without the hardware

`frontend/e2e/quick-receive.cjs` runs Quick scan from setup to printed labels against the simulated 1960g
(COM scans, its BEL beeps counted) and a fake SRP-S300 that decodes every label, on a test server (see
*End-to-end tests* in the README), from the `frontend` folder:

```bash
cd frontend
```

```bash
BASE=http://127.0.0.1:8000 QUICKIMS_USER=admin PASS=correct-horse-1 PRINTER_PORT=8896 node e2e/quick-receive.cjs
```

It needs nothing on port 8896 (the fake printer listens there), puts back the settings it changes, and can
run again on the same instance.

See also: [Automatic names](naming.md), [Scanners](scanners.md), [Labels and printers](printing.md).
