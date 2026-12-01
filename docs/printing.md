# Labels and printers

QuickIMS draws every label itself and sends it to the printer as an image. Three kinds of printers:

- **BIXOLON SRP receipt/linerless printers** such as the SRP-S300 with a 40 mm roll: each label is an
  ESC/POS raster image followed by a cut - over the network, over USB on the QuickIMS server, or over
  USB on the computer you print from (BIXOLON Web Print SDK). See
  [BIXOLON SRP-S300](#bixolon-srp-s300-linerless-escpos).
- **ZPL label printers** on the network (BIXOLON BPL-Z emulation, Zebra): see
  [ZPL label printers](#zpl-label-printers-over-the-network).
- **Any other printer**: a PDF sized to the label, printed from the browser.

Each device chooses its default printer under *This device*.

Contents: [How labels are made](#how-labels-are-made) · [Designing labels](#designing-labels) ·
[A label per status or category](#a-label-per-status-or-category) ·
[BIXOLON SRP-S300](#bixolon-srp-s300-linerless-escpos) · [ZPL label printers](#zpl-label-printers-over-the-network) ·
[PDF](#other-printers-pdf) · [Pre-printed labels](#pre-printed-labels)

## How labels are made

Templates are edited in Administration → Label templates on a canvas (see
[Designing labels](#designing-labels)): a size in millimeters and a list of elements - QR code, Code 128,
text (wraps, shrinks to fit, ellipsis), lines and boxes. What an element prints is chosen with a field
picker (source, then field: *Category → Category short name*, *Codes → Serial number*, *Status → Status*),
never typed as `{{…}}`. Underneath, the template stores placeholders, which *Edit as text* shows and API
users can write: `{{code}}`, `{{name}}`, `{{type}}`, `{{category}}`, `{{status}}`, `{{location_path}}`,
`{{f.<field>}}`, `{{ident.serial}}`, `{{ident_new.tracking}}` (the newest tracking number),
`{{category.short}}` (the category's [short name](naming.md#category-short-names)), `{{date}}`, `{{org}}`… with options such as `{{ident.serial|before:"S/N "}}` (the
text before it is printed only when the value is there); [Automatic names](naming.md#the-rule-as-text)
describes the syntax. The QR code encodes the item's or location's **QuickIMS code** (not a URL).

QuickIMS draws each label itself at the printer's resolution (203 or 300 dpi; the SRP-S300 prints
203 dpi) with DejaVu fonts, so Cyrillic and other scripts print correctly and no printer-resident
fonts are needed. The live preview in the template editor is the drawing the printer receives
(BIXOLON SRP printers turn it black and white with their own *Black threshold*).

Starter templates:

- *Item 50x25*, *Location 50x25*, *Blank QR 50x25* (the defaults), *Small 30x20*;
- 32 mm wide for a 40 mm roll: *Item 32x20 - 40 mm roll*, *Location 32x20 - 40 mm roll*,
  *Blank QR 32x20 - 40 mm roll* and *Item 32x40 - 40 mm roll* (QR code on top, text below). The
  setup wizard can make them the defaults; later, Administration → Label templates →
  *Add 40 mm roll templates* adds missing ones (matched by name) and can make them the defaults.

Adjust the size to your label roll.

## Designing labels

Administration → Label templates → the pencil of a template (or *Template* for a new one). The label is
shown at scale, and its background is QuickIMS's own drawing of it - the image the printer gets (BIXOLON
SRP printers turn it black and white with their *Black threshold*, so a thin gray stroke can differ by a
dot). Each element has a box over the drawing.

- **The printer line** (under the template's name and size) checks the template against this device's
  printer (*This device* → printer): *Printer: SRP-S300 (this device) · 203 dpi · Fits the 32 mm print
  width ✓*, *Turned 90° to fit*, *Prints upright (the printer's Rotate setting would make it too wide)*,
  or in red *Too wide for SRP-S300 – make it at most 32 mm wide, or at most 32 mm tall to be turned*. The
  32 mm come from the printer's saved printable width (256 dots at 203 dpi), not from a fixed number. A
  label that is too wide also gets a dashed red line where the print width ends. Without a BIXOLON SRP
  printer on this device the line is a *Preview at 203 / 300 dpi* choice.
- **Select** an element by tapping or clicking it, or with its chip under the label (*QR code*, *Name*,
  *Serial number*, …) - the easy way to reach a tiny element on a phone.
- **Move** it by dragging; **resize** it with the handles of the selected element: four corners (with a
  mouse also the four edges), one corner on a QR code (it stays square), the two ends of a line. An
  element cannot be dragged off the label; numbers typed in the inspector can place it anywhere.
- **Snap**: *0.5 mm* (the default), *1 dot* (one printer dot: 0.125 mm at 203 dpi) or *Off*. Edges and
  centers also snap to guides - the label's edges and center lines and the other elements' edges and
  centers - within 1 mm (1.5 mm with a finger), drawn as lines while you drag. A direction snaps only once
  you drag along it, so a drag straight to the side keeps the element's height on the label (and its
  margin to the edge). The choice is kept on this device.
- **Keyboard** (click the label first): arrows move the selected element by the snap step (0.5 mm while
  snapping is off), Shift+arrows by 2 mm; Delete removes it; Ctrl+D (Cmd+D) duplicates it; Ctrl+Z undoes,
  Ctrl+Shift+Z or Ctrl+Y redoes; Escape deselects (it does not close the editor).
- **Undo / Redo**: the last 50 changes of the size and the elements.
- **Add**: *+ Field* opens the field picker; the field is added as text (with an optional *Text before*,
  e.g. `S/N `, printed only when the field has a value), as a QR code or as a barcode. *+ Text*, *+ QR
  code*, *+ Barcode*, *+ Line* and *+ Box* add an element sized to this template; new elements go below
  the lowest one, or to the top left when there is no room.
- **The inspector** (beside the label on a computer, below it on a phone) changes the selected element:
  - text: the content as chips (tap one for *Text before*, *Text after*, *If empty, use*, *Letters*,
    *Hide this text when the field is empty* and, for codes, *Use the newest code of this kind*), size,
    bold, font (*Sans*, *Condensed*, *Mono*), alignment, *Lines* (1, 2, 3, *Any*), *Shrink long text down
    to (pt)* (6 pt for new elements), position and size, *To the right edge*, *To the bottom edge*;
  - QR code: the content (the QuickIMS code unless you pick another field), size, error correction,
    quiet zone;
  - barcode (Code 128): the content and its box; line and box: thickness, *Filled* for boxes;
  - *Duplicate*, *Forward* and *Back* (which element is drawn on top), *Delete*.
- **Warnings**: after each change QuickIMS checks every element and marks problems in red on the label,
  on the element's chip and in the inspector: *Text is cut off*, *Outside the label - 1.5 mm past the
  right edge*, *QR code too small for 23 characters - make it bigger*, *QR code modules are 1 dot wide …*,
  *Bars are 1 dot wide and may not scan - make it wider or use a QR code*, *Cannot encode … as Code 128*.
  Fix them before printing. A text that shrinks to fit - down to its *Shrink long text down to* size -
  prints whole: the inspector only notes it (*Text shrunk to 6.5 pt to fit - it prints whole*).
- **Preview with**: *Sample data* fills every field the template uses (code fields `SN123456789`, MAC
  fields `78:45:58:AA:BB:CC`, other fields their default or their name), or *Item…* (*Location…* for
  location templates): scan or type an item's code (the box has a camera button), or search by name. While
  the editor is open, scanning an item's QuickIMS label with a keyboard-mode scanner or the
  [COM scanner](scanners.md#the-1960g-in-usb-serial-mode) previews the label with that item too.
- **Used by** lists what prints the template: statuses, categories, item and location types, workflows and
  printers (as their default), or *nothing yet*.
- **Closing** with changes that are not saved asks *Discard changes to this template?* (*Discard* · *Keep
  editing*).

On a phone the name, target and size sit in a *Template* section you open by tapping it, and *Close* and
*Save* stay at the bottom. Elements move with a finger; swipe outside them to scroll.

### Code 128 on a 32 mm label

Code 128 can be used on the 32 mm labels of the 40 mm roll, but a serial number of about 11 characters
across 32 mm leaves bars of 1 dot at 203 dpi, and the editor warns *Bars are 1 dot wide and may not scan*.
**Not tested yet**: whether such bars printed by the SRP-S300 scan reliably has not been tried. QR codes
are the default for codes for this reason. To try it, print a template with a Code 128 of a real serial
number and scan it with the 1960g (and a phone); please note the result here.

## A label per status or category

An item that becomes RMA can print its RMA label, and the switches of a category their own: a template
can be chosen per status and per category.

- Administration → Statuses → (edit) → **Label template**: *Automatic (category or type)* or a template.
  *Add the RMA 32×40 template* adds *Item RMA 32x40 - 40 mm roll* (status, QuickIMS code, RMA number,
  fault and `To vendor` with the newest tracking number) and chooses it.
- Administration → Categories → (edit) → **Label template**: *Inherit (now: …)* or a template. A category
  without one uses its parent's.
- Only templates for items (or *Anything*) can be chosen. Deleting a template removes these links.

Which template a label gets, first match wins:

1. a template chosen in the print dialog, or set in a workflow (*Label template*);
2. the item's status template;
3. its category's template (the category itself, then its parents);
4. this device's default: the template saved with *Use as default on this device* in the print dialog;
5. the printer's default template (Administration → Printers, *Default template*) - only when the
   printer prints by itself, not for PDFs;
6. the item type's template;
7. the default template for items (*Default for this kind*), then the first one.

Locations: a chosen template, this device's default, the printer's default, the location type's, the
default, the first. Existing installations print as before: no status or category has a template until
you choose one, and the device default keeps its place above the printer's and the type's templates.

The print dialog opens on **Automatic** and says what the server chose for the first label and why, e.g.
*Automatic – Item RMA 32x40 (status RMA)*, *… (category Switches)*, *… (this device's default)*, *…
(printer default)*, *… (type Device)*; with several labels *Automatic (each label by its status, category
or type)*. Its preview is the label that prints. A template picked in the dialog wins over everything.
When a workflow opens the dialog (its print option *Ask*, or *Automatically* without a printer that prints
by itself), the dialog starts on the workflow's *Label template* and *Copies* instead - on *Automatic* when
the workflow's template is *Automatic*.

Status changes can print by themselves: Administration → Workflows → a status workflow (Install, RMA,
Ship, …) → *Print label after the change*: *No* (the default), *Automatically (on the device's label
printer)* or *Ask*, with *Label template* *Automatic (status, category or type)* or a template. Receive
has the same choice (*Print label after saving*): after each item in *One by one*, after *Confirm* in *Quick
scan* (see [Receiving](receiving.md#4-confirm-and-labels)). Prints started by a workflow do not use this
device's default template.

The RMA template prints an RMA number of up to 11 characters after `RMA ` (on a second line when needed),
a fault of about 50 characters on two lines, and `To vendor` with a tracking number of up to 22 characters
(UPS 18, USPS 22) on the line below. A longer value is cut, and the editor marks it *Text is cut off*: make
its box larger or its text smaller in the editor.

## BIXOLON SRP-S300 (linerless, ESC/POS)

The SRP-S300 is a 3-inch (80 mm) direct-thermal printer for linerless labels and receipts. It
speaks BIXOLON's ESC/POS command set ("BXL/POS"). QuickIMS **never sends ZPL** to it: ZPL ("BPL-Z")
appears only on BIXOLON's December 2025 spec sheet for the whole SRP-S300 series, not in the
SRP-S300 manuals, so do not set it up as a ZPL label printer.

### What QuickIMS sends

One job per print, always the same commands (BIXOLON Thermal POS Printer Command Manual V1.02):

| Bytes | Command | What it does | Manual |
| --- | --- | --- | --- |
| `10 04 02`, `10 04 03`, `10 04 04` | DLE EOT n | network printers with *Check the printer status* on: real-time status before the job (cover, paper, cutter) | p.13-15 |
| `1B 40` | ESC @ | initialize: empty print buffer, default settings | p.31 |
| `1D 61 00` | GS a 0 | no automatic status back during the job | p.105 |
| `1D 76 30 00 48 00 yL yH` + data | GS v 0 | one label as a raster image, 72 bytes (576 dots) per row | p.115-116 |
| `1D 56 41 n` | GS V 65 n | feed to the cutter + n × 0.0625 mm, **partial** cut | p.102 |
| `08 56 42 n` | BS V 66 n | feed to the cutter + n × 0.0625 mm, **full** cut | p.120-121 |
| `1B 4A n` | ESC J n | feed n × 0.0625 mm (no cut; also for feeds longer than 255 units) | p.35 |

- Every raster row covers the whole print line (576 dots = 72 mm, the printing area "when 80 mm
  width of paper used", p.103). The label sits inside the **printable window** (256 dots = 32 mm on a
  40 mm roll), and every dot outside the window is 0, so the head never heats the bare platen roller
  beside the paper.
- 1 bit = 1 dot, 1 = printed, the leftmost dot in the most significant bit. BIXOLON states
  "1 = printed" for ESC * (p.24); the bit order is the usual ESC/POS convention and is not restated
  for GS v 0. The first test print shows it: the text must read normally, not mirrored.
- Black and white by a fixed threshold, never dithered: text and codes stay crisp.
- Copies are separate images (there is no copy count for raster images), at most 1000 labels per job.
- The cut always comes with its own feed (GS V 65 / BS V 66 "feeds paper to the cutting position"):
  an immediate cut (GS V 0, ESC i, ESC m) would cut through the label, because the cutter is further
  along the paper path than the print head (at the paper exit on top, User's Manual V2.01 p.12), so
  the last printed rows have not reached it yet (inference from that wording).

### Which connection does your printer have?

The SRP-S300 has no Ethernet on board; network printing needs an interface card (Network Connection
Manual V1.04 p.7: IFJ-E or IFJ-EL for Ethernet, IFJ-WDa for Wi-Fi). Every unit has a USB socket; the
slot beside it holds one optional interface card or a blank cover (User's Manual V2.01, 2-2
p.13-19). Look at the back of the printer:

- a network socket (RJ45) and a *Function* key on the card: Ethernet card IFJ-E (User's Manual p.14,
  Network manual p.9);
- a network socket and a USB / Ethernet switch on the card: IFJ-EL (Network manual p.10). Switch it
  only while the printer is off. Set to Ethernet, the printer's own USB port is disabled; set to USB,
  the card's Ethernet is off;
- a card with no socket: the Wi-Fi card IFJ-WDa (Network manual p.11, User's Manual p.17) or a
  Bluetooth card (p.18). A printer with USB only has a blank cover in that place (p.13), so compare
  with those drawings. The Wi-Fi card works as *Network (port 9100)* once the printer is on your Wi-Fi
  (setup step 8). QuickIMS has no Bluetooth connection: use USB;
- a wide 25-pin socket: serial (RS-232) card (p.15); a 36-pin socket: parallel card (p.16). QuickIMS
  cannot send to these: use the printer's USB socket. On Windows, Web Print SDK can also add a printer
  on a serial (COM) or parallel (LPT) port (Web Print SDK for Windows manual V1.27, 2-4 p.5 and 3-3-1
  p.15; API Reference Guide V1.31, 2-4-1 p.8), so *USB on this computer* should work there through
  the serial card as well - not tested with QuickIMS;
- a Powered USB card: the normal USB socket then does not work, USB goes only through the Powered USB
  socket (p.19);
- the small 6-pin socket marked *DK* right of the USB socket is the cash drawer kick-out port, on
  every SRP-S300 (p.20; it is in every rear view, p.13-19). It is not a network socket: pin 4 carries
  +24 V, and BIXOLON warns never to connect a telephone line to it (p.20);
- only USB (and DK): no network card.

Then choose in Administration → Printers → *Printer* → *Connection*, group *BIXOLON SRP
receipt/linerless printer (ESC/POS)*:

| Connection | When | Who sends the job |
| --- | --- | --- |
| *Network (port 9100)* | Ethernet or Wi-Fi card | the QuickIMS server, raw TCP |
| *USB on the QuickIMS server* | USB cable to the machine that runs QuickIMS | the QuickIMS server, device file `/dev/usb/lp0` |
| *USB on this computer (Web Print SDK)* | USB cable to a Windows or macOS computer (on Windows the SDK can also use a serial COM port; not tested) | the browser, through BIXOLON Web Print SDK on that computer |

The model code on the printer's model label tells the variant (spec sheet, Dec 2025): L or T =
linerless restick, LX or TX = linerless extreme ("linerless permanent"), R = receipt paper only. T
models (and TX, per BIXOLON's 2017 brochure) have a taken sensor, which works in partial cut mode
only (User's Manual V2.01 p.30).

### Setup on the printer (QuickIMS cannot change these)

The Command Manual has no command for density, speed or sounds; these are DIP switches, the
printer's own menu (VMSM: switch on while holding FEED, then hold FEED for 1 second after the
self-test printout; User's Manual p.35-37) or BIXOLON Utility. The *SRP-S300 setup* box in
Administration → Printers has the short version of this list.

1. **40 mm roll:** mount both partitions at **Positions #1 and #2** (User's Manual p.27). After
   narrower paper do not go back to wider paper: the platen roller wears unevenly. No firmware
   paper width setting is documented for the original SRP-S300 (the SRP-S300II has one); the
   partitions set it mechanically.
2. **Loading a roll:** the printer feeds about 70 mm, detects black marks or plain paper and cuts
   (p.25). That piece stays blank. A roll with black marks on the back puts the printer in black mark
   mode (p.25). Then *Black Mark Cut Position* decides whether the printer cuts "after feeding the
   paper to the default cutting position or black-mark position" (Unified POS Utility Manual Rev 1.11
   p.8): VMSM item 7 (for sticky, re-stick and linerless extreme models, p.37), *Black Mark cut
   position* in Unified POS Utility or BIXOLON Utility for Android (V1.35 p.13). For QuickIMS labels
   choose the default cutting position, or switch the black mark sensor off with DIP switch 2-2 ON
   (SRP-S300L/T, p.33; read at power-on, p.34). Which position is the factory setting is not
   documented, and the Command Manual has no black mark command, so QuickIMS cannot change this.
3. **Linerless paper:** turn on **Head-lock Auto-Release** (VMSM item 9, p.37) if your printer has
   it: the VMSM list the printer prints when you enter VMSM shows *9: Head-lock Auto-Release*. Older
   firmware may not have it - the Oracle SRP-S300 Thermal Printer Installation Guide (G25957-02)
   prints a VMSM list that ends at *7* - and choosing an item that is not listed only prints the list
   again (p.37). Select it with 9 short presses of FEED, then hold FEED for 1 second or longer; the
   settings are stored only when you leave with *0: Exit and Reboot Printer* (p.37). BIXOLON
   recommends it so the paper does not stick to the platen roller; if the printer was off for more
   than a day, open the cover and put the paper in again (p.42). Clean the printer after every 30
   rolls of sticky paper (p.40).
4. **Darkness:** DIP switches 2-5 to 2-7, 6 levels, level 1 is the default and level 6 the darkest
   (p.33), or 18 memory switch levels (6 speeds × 3 densities, p.34) through VMSM (items 2 and 3,
   p.37) or a BIXOLON utility. The printer takes speed and density from one or the other: Unified POS
   Utility (*Printer Setting* tab, *Print Speed & Density* → *Setting method*: *Memory Switch* or *DIP
   Switch*, manual Rev 1.11 p.7) and BIXOLON Utility for Android (*Switch setting*, V1.35 p.13) choose
   which. If a change has no effect, check that setting. Darker levels print more slowly (p.34). DIP
   switches are read only when the printer is switched on or reset through the interface (p.34).
5. **Blank paper at the top of each label:** *Back-Feeding Mode* in BIXOLON Utility feeds the paper
   back before printing and shortens it (BIXOLON Utility for Windows manual V1.10 p.33).
6. **Labels shorter than designed:** turn off *Paper Save Mode* in BIXOLON Utility. (BIXOLON
   documents it only for receipts; that it shortens raster labels is an inference.)
7. **Print line:** if BIXOLON Utility offers *Printing Width Selection* for your printer and it is
   not 72 mm (576 dots), set the same value as *Print line width* in QuickIMS (Utility manual
   V1.10 p.32-33; BIXOLON does not say which models have it).
8. **Network:**
   - Print the network settings. IFJ-E: press the *Function* key after the printer has started; in
     DHCP mode without an address, hold it about 10 seconds after switching on (Network manual p.14).
     IFJ-EL and Wi-Fi: open the cover after start-up, hold FEED for 5 seconds, close the cover
     (5 beeps), then press FEED once short and once long for *1: LAN Information Print*
     (p.15-17; Wi-Fi: three short and one long for *3: WLAN Information Print*).
   - Factory settings (the values after a factory reset) differ per card:
     - IFJ-EL: DHCP, port 9100, *Inactivity Time* 0 (p.51). With card firmware V01.02 or older the
       reset sets the fixed address 192.168.192.123 (subnet 255.255.255.0, gateway 192.168.192.254)
       instead (p.51): give it an address in your network with Net Configuration Tool.
     - IFJ-E: a factory reset always turns DHCP on (p.43); BIXOLON's sample printout shows port 9100
       (p.14).
     - Wi-Fi card IFJ-WDa: *Soft AP* mode - the printer is its own access point, with the network
       name `PRINTER_` plus part of its MAC address, the address 192.168.1.1 and *Inactivity Time* 10
       (p.18, p.51) - so it is not on your Wi-Fi. "Network mode must be set to Infrastructure to
       connect to AP" (p.52): set *Infrastructure* mode with your Wi-Fi's name and password over a USB
       cable with Net Configuration Tool or BIXOLON Utility (p.13), or join the printer's network and
       open its web page at **https://192.168.1.1**: *Wireless* → *infrastructure*, applied after a
       restart (Wi-Fi Connection Manual EU RED Rev 1.00 p.7-8). Include `https://` in the address: the
       page uses HTTPS with the printer's own self-signed certificate, so the browser shows a security
       warning first - *Advanced*, then proceed (Network manual p.6; EU RED manual p.3, p.7). The
       factory login is admin / password (p.51, EU RED manual p.7). The EU RED manual, which describes
       the web page of units sold in Europe (p.3), adds that this login first leads to a page that asks
       for a new password (p.7); BIXOLON does not say whether other units do the same.
   - Then reserve the printer's address in your router (DHCP reservation) so the address in QuickIMS
     stays right.
   - The printer serves one computer at a time: while one keeps its connection open, the others
     cannot print (p.55). The factory *Inactivity Time* is 0 on the IFJ-EL, i.e. no time limit, and 10
     seconds on the Wi-Fi card (p.51; in seconds, 0 = off: BIXOLON Utility manual V1.10 p.21, p.26);
     BIXOLON does not state it for the IFJ-E. If anything else prints to it (a Windows driver, another
     program), set *Inactivity Time*, for example 5 seconds, with Net Configuration Tool or the
     printer's web page. QuickIMS closes its connection after every job.
9. **Sounds:** internal bell on/off with DIP switch 2-3 (p.33), alarms with VMSM items 5 and 6
   (p.37), volume with the screw under the bottom plate, fully counter-clockwise = mute (p.29).
   BIXOLON Utility also has a setting for the buzzer after each cut (Utility manual V1.10 p.33; it
   does not say which models have it) - relevant because QuickIMS cuts after every label.

The printer's own printouts (self-test, VMSM menu, network settings, hex dump) do not know about
the partitions, so part of them may print beside a 40 mm roll (inference: the original SRP-S300 has
no paper width setting). QuickIMS itself never prints outside the printable width set below.

### QuickIMS settings

Administration → Printers → *Printer*. A new printer starts as *BIXOLON SRP-S300*, network, 40 mm
roll. The setup wizard (*Bixolon label printer* step → *BIXOLON SRP-S300 (40 mm roll)*) creates the
same printer, can make the 40 mm roll templates the defaults (*Use the 40 mm roll templates as
defaults*) and prints the alignment frame.

| Setting | Default | Meaning |
| --- | --- | --- |
| *Paper width (roll)* | 40 mm | 40 / 58 / 62 / 80 / 83 mm; sets the printable width from User's Manual p.41: 40 → 32 mm (256 dots), 58 → 48 mm (384), 62 → 60 mm (480), 80 and 83 → 72 mm (576). A new paper width centers the window again: calibrate afterwards. |
| *Printable width (dots)* | 256 | a multiple of 8, never more than the paper allows |
| *Horizontal offset (dots)* | 160 | left edge of the printable window in the print line; *−1 mm* / *+1 mm* move it 8 dots. *Calibrate* measures it. |
| *Print line width (dots)* | 576 | dots per raster row (72 mm): the printer's own print line (BIXOLON Utility *Printing Width Selection*), not the paper width. Changing it keeps the calibrated offset where the window still fits, restores it when you go back, and otherwise warns how far the labels move: calibrate again after saving |
| *Label position* | center | where a narrower label sits in the window: center, left, right |
| *Rotate* | 0° | 0 / 90 / 180 / 270°, clockwise |
| *Rotate labels that are too wide* | on | a label wider than the window that fits when turned gets a quarter turn: 90° clockwise with *Rotate* 0° (270° with 180°); with *Rotate* 90° or 270°, a label that fits as designed prints upright (never upside down). The print dialog says which (*turned to fit*, *prints upright*) |
| *Cut* | partial | *Partial cut* (GS V 65 n, one small uncut point), *Full cut* (BS V 66 n), *No cut (tear off)* |
| *Several labels* | cut after each label | or *One strip, cut after the last label*, with *Gap between labels* (3 mm, a dashed line to cut along) |
| *Feed before cut (mm)* | 1 | blank paper after each label, in 0.0625 mm steps (16 per mm) |
| *Tear-off feed (mm)* | 15 | *No cut* only: after the last label, so it passes the tear bar |
| *Measured top margin (mm)* | not measured | the blank at the top of each piece; only for the length estimate |
| *Blank rows before each label* | 0 | extra blank dot rows above every label |
| *Timeout (seconds)* | 15 | how long QuickIMS waits for the printer to connect or to take more data |
| *Black threshold (1-255)* | 128 | gray darker than this prints black |
| *Check the printer status before printing* | on | network: DLE EOT first; Web Print SDK: its *checkPrinterStatus*. With the cover open, no paper or a cutter error nothing is sent |

*Preview on the roll* draws the real job across the whole print line: gray = no paper, cream = the
expected paper strip (39.5 mm, User's Manual p.41), blue lines = the printable window, red = cuts
(dashed = partial), orange = end of the tear-off feed. Below it QuickIMS estimates the paper length
for the chosen template: per piece, per label in a strip, or per label without a cut. Settings are
previewed before they are saved.

A new BIXOLON SRP printer is marked *not calibrated* in the list (and the form offers *Calibrate*
right after the first save) until the calibration wizard has saved a measured offset. The wizard
measures where the paper lies on the print line, so a new paper width, print line width or resolution
marks the printer again; fine-tuning the offset afterwards (*−1 mm* / *+1 mm* or a typed value) or a
new printable width keeps it calibrated. A printer whose *Active* box is off stays in the list, marked
*inactive*: it is not offered in print dialogs or as a device's default, and *Edit* switches it on
again.

Buttons in the printer list:

- *Check*: network - connects, asks DLE EOT and GS I (model, firmware) and shows *Model · Firmware ·
  Status*; USB on the server - the device file exists and is writable; Web Print SDK - asks the SDK
  for the printer's status. Nothing is printed.
- *Test print*: one label of the printer's default template (or the default item template).
- *Alignment print*: a frame exactly on the printable window, a millimeter scale (0 on the left),
  a center line and the current offset, width and paper; about 24 mm long.
- *Feed & cut*: feeds to the cutter and cuts with the current cut setting; prints nothing. Try a
  *Full cut* this way once before you use it.
- *Calibrate*: the wizard below.

A label wider than the printable window is refused with the reason, for example *This label is 50.0
mm wide (400 dots) but the printer prints 32.0 mm (256 dots) on a 40 mm roll. Turn on 'Rotate
labels that are too wide', set Rotate to 90°, or use a 32 mm template.* The print dialog marks such
templates (*turned to fit*, *too wide for this printer*).

### Calibration

Where a 40 mm roll sits across the 576-dot print line is not documented (User's Manual p.27 only says
where the partitions go), so the offset is measured. The first alignment print uses the centered
default (160 dots); if the roll is far off center, part of that frame may land beside the paper.
Calibrate before printing labels:

1. Administration → Printers → *Calibrate* → *Alignment print*.
2. Hold the strip so you can read the text (the scale starts with 0 on the left). Measure the blank
   paper left of the frame (L) and right of the frame (R) in millimeters. QuickIMS proposes
   **new offset = offset + round((R − L) / 2 × 8) dots**: more paper on the right moves the print to
   the right. If a side of the frame is missing, press *Left side missing* or *Right side missing*:
   the print moves 3 mm toward the other side; print again and measure. If the text is mirrored, stop:
   the bit order assumption above is wrong for your printer - please report it.
3. Optionally measure the blank from the cut edge to the frame's top line: *Measured top margin*.
4. *Save & print again*. When L and R are about the same (within 0.5 mm), the position is right.

Calibrate again after a new paper width or partition position.

### Cutting and piece length

Each piece is about **top blank + label length + feed before cut**:

- The top blank is the distance from the print head to the cutter. BIXOLON does not document it; a
  BIXOLON brochure graphic suggests about 14.6 mm without and 4.6 mm with back-feeding (illustrative
  only). Measure it with the calibration wizard; *Back-Feeding Mode* shortens it.
- The label length is the template's height as printed (after rotation), plus *Blank rows before
  each label*.
- The feed before cut is the n of GS V 65 n / BS V 66 n (16 per mm, at most 255 = 15.9 mm per
  command; QuickIMS adds ESC J for more).
- *One strip*: top blank + all labels + the gaps between them + the feed before cut.
- *No cut (tear off)*: labels are separated by the feed only; after the last one the tear-off feed
  moves it past the tear bar.

This assumes the printer cuts at its default cutting position. With a black mark roll and *Black Mark
Cut Position* at the mark (setup step 2) the printer feeds to the black mark before it cuts, so the
pieces follow the marks and can be longer than this (inference: BIXOLON documents only that one
sentence).

Partial cut leaves the label hanging by one point; models with a taken sensor (T, TX) need it
(User's Manual p.30). A full cut separates the pieces completely; check once with *Feed & cut*
that your unit does it.

### USB on the QuickIMS server (Docker)

Plug the printer into the machine that runs QuickIMS. Linux's `usblp` driver normally creates
`/dev/usb/lp0` while the printer is switched on and plugged in (not tested with this printer;
BIXOLON's CUPS driver lists it as USB device 1504:0052). On the host, with the printer on:

```bash
ls -l /dev/usb/lp*
```

The line for the printer starts like `crw-rw---- 1 root lp 180, 0`: character device 180, number
0 for `lp0` (1 for `lp1`, ...). In `docker-compose.yml` (see [Deployment](deployment.md#docker-compose)),
uncomment `USB_PRINTER` and `device_cgroup_rules`:

```yaml
services:
  quickims:
    environment:
      USB_PRINTER: /dev/usb/lp0
    device_cgroup_rules:
      - "c 180:0 rmw"
```

```bash
docker compose up -d
```

The container's start script creates `/dev/usb/lp0` inside the container as character device 180, 0
(`lpN` = 180, N: the numbers Linux gives USB printers), and `device_cgroup_rules` lets the container
use that one device (`c 180:1 rmw` for `lp1`, and so on). So QuickIMS starts while the printer is
switched off or unplugged and reaches it as soon as it is on, without a restart. Then add the
printer with *USB on the QuickIMS server*, device `/dev/usb/lp0` (only `/dev/usb/lpN` and
`/dev/lpN` are accepted), and press *Check*. Not tested with an SRP-S300 yet: if *Check* or a
test print fails, compare the numbers from `ls -l` above with 180 and the N of `lpN`.

Do not pass the printer in with `devices: ["/dev/usb/lp0:/dev/usb/lp0"]`: Docker looks up that
path every time the container starts, and when the printer is switched off or unplugged at that
moment (host boot, `docker compose up`), QuickIMS does not start at all:

```
Error response from daemon: error gathering device information while adding custom device "/dev/usb/lp0": no such file or directory
```

If you use it anyway, switch the printer on before `docker compose up -d`, set `EXTRA_GIDS` to the
device's group (`stat -c %g /dev/usb/lp0`, often 7, the `lp` group; the start script keeps only the
groups listed there, so `group_add` alone does not reach QuickIMS), and remove the entry when the
printer is moved elsewhere.

- *No printer is connected at /dev/usb/lp0*: the printer is off or unplugged, or it came back as
  `/dev/usb/lp1` (`ls -l /dev/usb/lp*` on the host; then use that name for `USB_PRINTER` and in the
  printer settings).
- *The container may not use /dev/usb/lp0*: `device_cgroup_rules` is missing or names another
  number.
- *No printer at /dev/usb/lp0 - ... passed into the container*: `USB_PRINTER` is not set (or names
  another device).
- *No permission to write to /dev/usb/lp0*: with `devices:`, `EXTRA_GIDS` is not the device's group.
- */dev/usb/lp0 is busy*: another program on the host, for example CUPS, uses the printer.
- *The printer at /dev/usb/lp0 stopped taking data*: out of paper or cover open. USB gives QuickIMS
  no status, so it cannot check before printing.

### USB on this computer: BIXOLON Web Print SDK

For a printer on the USB port of a Windows or macOS computer. On Windows the SDK also drives printers
on a serial (COM) or parallel (LPT) port (API Reference Guide V1.31, 2-4-1 p.8; Web Print SDK for
Windows manual V1.27, 2-4 p.5 and 3-3-1 p.15), for example an SRP-S300 with a serial card; that is not
tested with QuickIMS. BIXOLON Web Print SDK is a service on that computer, listening on
`http://127.0.0.1:18080/WebPrintSDK/` (API Reference Guide 2-7-1 p.13 and 3-3 p.15); the SRP-S300 is
one of its supported printers (2-6-1 p.10).
The QuickIMS server only builds the job; the browser posts it to the SDK, which passes it to the
printer.

1. Install Web Print SDK on every computer that prints (BIXOLON download center) and add the printer
   there with a **Logical name** (Windows manual V1.27, 3-3-1 p.14-15). Leave *Check duplicated
   request* off (the default, 3-4-3 p.18).
2. In QuickIMS add the printer with *USB on this computer (Web Print SDK)*: the *Web Print SDK
   address* and the *Logical name*, the same on every computer (case-sensitive; the SDK address is
   case-sensitive too, API reference 3-3 p.15). The address must be on the computer that prints
   (`127.0.0.1`, `localhost` or `[::1]`): QuickIMS adds it to the Content-Security-Policy of every
   page, so it accepts no other host.
3. **Reload the page** after saving: the browser only lets the page reach the Web Print SDK addresses
   that were saved when the page was loaded (QuickIMS adds them to its Content-Security-Policy). Pages
   that were already open elsewhere say *This printer was set up after this page was opened. Reload
   the page and try again.*
4. *Check*, then *Alignment print* and *Calibrate* as above.

Browser requirements:

- Open QuickIMS over **HTTPS**. Chrome and Edge ask once whether QuickIMS may access this computer's
  local services (local network access, Chrome 142 and Edge 143 and later): choose *Allow*. If it
  was blocked, allow it in the site settings (the icon left of the address bar) and reload.
- macOS: the SDK uses HTTPS by default (macOS manual V1.06, 3-3-4 p.14), so the address is
  `https://127.0.0.1:18080/WebPrintSDK/`, and the *BIXOLON Self-signed Certificate* must be trusted
  in Keychain Access (4-1-2 p.16). On Windows, *Use Certificate* (3-4-5 p.18) also means an
  `https://` address.
- Safari blocks `http://127.0.0.1` from HTTPS pages: use the SDK's HTTPS address there, or Chrome,
  Edge or Firefox.
- Inside Nextcloud (QuickIMS shown in an iframe) the browser may block the SDK unless the embedding
  page allows local network access; open QuickIMS in its own tab to print this way (not tested).

Good to know:

- Each request starts with the SDK's *checkPrinterStatus* (API reference 4-2-3 p.20): with the cover
  open or no paper the SDK sends nothing and QuickIMS shows its answer. *Check* sends only that.
- QuickIMS never adds the SDK's *cutPaper* (its bytes are not documented, 4-2-6 p.23): the job
  already ends with the documented feed-and-cut command.
- After a timeout QuickIMS does not retry: check the printer first, the label may have printed.
- The item history records *... via this computer* only after the SDK has answered *success*; a print
  that failed or was refused leaves no entry.
- If a print was interrupted (cable pulled, paper ran out in the middle of a label), switch the
  printer off and on before printing again.

### Troubleshooting

- **Text like `^XA^FO...` or other garbage:** the printer probably got ZPL (it was set up as *Label
  printer - network (ZPL, port 9100)*) - choose a *BIXOLON SRP* connection. Garbage can also follow an
  interrupted job: GS v 0 only works with an empty print buffer, otherwise the image bytes print as
  text (Command Manual p.116). Switch the printer off and on.
- **Nothing prints over the network:**
  - *Check* says it cannot connect: wrong address (DHCP gave the printer a new one - print the
    network settings, reserve the address), wrong port, or another computer holds the connection
    (one host at a time; set *Inactivity Time*). QuickIMS tries again after 1 and 2 seconds, so a
    printer that does not answer at all can take up to about 20 seconds (*no answer*: is it switched
    on, does it have a network card, is the address right?).
  - *The printer ... closed the connection before the whole job arrived* or *stopped taking data*:
    QuickIMS waits until the printer has taken every byte of the job; this one hung up or stopped
    reading in the middle. Check what was printed (switch the printer off and on after a broken
    label) before printing again.
  - The first job after a pause gets lost: the printer goes to power saving after 20 seconds by
    default, and BIXOLON lists serial, parallel, USB, the cover and FEED - not Ethernet - as wake-up
    sources (Command Manual p.122-123). Whether that matters for the network cards is not
    documented; press FEED and try again.
- **"The printer cover is open", "out of paper", "cutter error":** the printer answered the status
  request and QuickIMS sent nothing. For a cutter error switch the printer off and on; if paper is
  jammed, remove it as described under *Paper Jam* (User's Manual p.39) and do not force the cover.
- **"Connected ... status is unknown":** the network card does not pass status replies back (BIXOLON
  does not document that it does). Printing still works; QuickIMS just cannot check first.
- **Print shifted or cut off at a side:** calibrate. Check the partitions and the *Paper width*.
- **Labels shorter than designed:** Paper Save Mode (setup step 6).
- **Long blank at the top of each label:** that is the head-to-cutter distance; Back-Feeding Mode
  (setup step 5). Make templates no longer than needed.
- **Labels longer than designed, or cut at the black marks:** a roll with black marks and *Black Mark
  Cut Position* at the mark: set the default cutting position (VMSM item 7), or switch the black mark
  sensor off with DIP switch 2-2 ON and switch the printer off and on (setup step 2).
- **Text mirrored:** please report it (bit order). **Upside down:** set *Rotate* to 180°.
- **Full cut does nothing or the label stays in the printer:** use *Partial cut*; the taken sensor
  of T and TX models works in partial cut mode only (User's Manual p.30). Try it with *Feed & cut*.

### Testing without a printer

`frontend/e2e/printer.cjs` drives Administration → Printers, the calibration wizard and the print
dialog against a fake SRP-S300 (a small TCP server that answers like the printer) and checks every
byte that reaches it. At the end it deletes every printer that points at the fake printer's address,
also ones it did not create. `frontend/e2e/label-editor.cjs` drives the label editor and prints the RMA
label of a status change on such a fake printer, and `frontend/e2e/quick-receive.cjs` the labels of a
Quick scan batch in scan order. `frontend/scripts/test-webprint.mjs` tests the Web Print SDK client
against a fake SDK, `frontend/scripts/test-rollfit.mjs` the print dialog's rotation notes and
`frontend/scripts/test-labelgeom.mjs` the label editor's snapping, moving and resizing. The commands
are in the README (*Development*); details in each file's header.

## ZPL label printers over the network

Administration → Printers → *Label printer - network (ZPL, port 9100)*: IP address, port 9100,
203/300 dpi, media (gap / black mark / continuous). *Check* tests the TCP connection; *Test print*
prints a sample.

QuickIMS sends ZPL II: one `^GFA` bitmap per label, `^PW`/`^LL` from the template size, `^PQ` for
copies, optional `^MN` (media), `^MT` (direct/transfer), `^PR` (speed) and `~SD` (darkness).

- BIXOLON's spec pages list ZPL II emulation ("BPL-Z") for the XD3-40, XD5-40, XL5-40, XT5-40 and
  SLP-DX220; their network manuals for XD5-40d/t, XL5-40CT and XT5-40 list raw printing on TCP
  port 9100. I could not find a current spec page for the SLP-DX420. If your model only speaks
  SLCS, use PDF printing (below) or tell us the model.
- Make sure the printer's emulation is set to ZPL / BPL-Z (or auto-detect) in its configuration.
- If labels are offset, use *Shift X/Y* (in dots) or *Rotate* in the printer settings.

## Other printers: PDF

Choose *PDF in the browser*: QuickIMS creates a PDF whose page size equals the label size. Print it
with the printer driver at **100 % / actual size** with the driver's label size set to the same
dimensions.

## Pre-printed labels

Labels → *Pre-printed QR labels*: print a stack of labels with new codes (prefix and numbering
taken from an item or location type) on any printer above. The codes are reserved. Stick one on the
item or box and scan it while receiving (or on the *Scan* page → *New item / New location with this
code*). In Receive, pair them *One by one*: *Quick scan* makes new codes and prints the labels of the
whole batch after *Confirm*, in scan order (see [Receiving](receiving.md#4-confirm-and-labels)).

## Sources

BIXOLON SRP-S300 (BIXOLON download center, product SRP-S300); page numbers as printed in the
manuals:

- Thermal POS Printer Command Manual Ver. 1.02 (lists the SRP-S300 under 203 dpi, p.4): DLE EOT
  p.13-15, ESC * p.24, ESC @ p.31, ESC J p.35, GS I p.99-100, GS L p.101, GS V p.102, GS W p.103,
  GS a p.105-106, GS v 0 p.115-116, BS V p.120-121, BS ^ P p.122-123.
- SRP-S300 User's Manual Ver. 2.01: part names (cutter on top) p.12, the back of the printer with
  each interface card p.13-19 (USB only p.13, Ethernet p.14, serial p.15, parallel p.16, WLAN p.17,
  Bluetooth p.18, Powered USB p.19), drawer kick-out port p.20, loading paper and black mark mode
  p.25, partitions p.27, volume p.29, taken sensor p.30, DIP switch 2 (black mark sensor 2-2) and
  print density p.33-34, self-test and VMSM (items 2, 3, 7, 9) p.35-37, hex dump p.38, paper jam
  p.39, cleaning p.40, specifications (paper and printing width) p.41, linerless note p.42.
- Network Connection Manual Ver. 1.04: web page over HTTPS with a self-signed certificate (browser
  warning) p.6, supported models and interface cards p.7-11, Infrastructure and Soft AP p.13, network
  settings printout p.14-18, factory reset p.43, factory values (LAN: DHCP, port 9100, Inactivity
  Time 0; IFJ-EL V01.02 or older: 192.168.192.123; WLAN: Soft AP, 192.168.1.1, Inactivity Time 10)
  p.51, Infrastructure mode for an access point p.52, Inactivity Time p.55.
- Wi-Fi Connection Manual EU RED Rev 1.00 (on the SRP-S300 download page): HTTPS by default on the
  web page of units sold in Europe p.3, Soft AP by default p.5-6, `https://` with the browser warning
  and the factory login (then a new password) p.7, *Wireless* → *infrastructure* p.8.
- Unified POS Utility Manual Rev 1.11: *Setting method* (Memory Switch / DIP Switch) p.7, *Black
  Mark cut position* p.8. BIXOLON Utility for Android V1.35: *Switch setting*, *Black Mark cut
  position* p.13.
- Oracle SRP-S300 Thermal Printer Installation Guide G25957-02: a VMSM list that ends at item 7.
- SRP-S300 Series spec sheet (December 2025): media types per model, 2-inch partitions, emulations.
- Web Print SDK API Reference Guide V1.31 (interfaces per OS 2-4 p.8, supported printers 2-6-1
  p.10, port 2-7-1 p.13, request URL 3-2 p.14 and 3-3 p.15); Web Print SDK for Windows manual V1.27
  (interfaces 2-4 p.5, adding a printer and its port 3-3-1 p.14-15); macOS Web Print SDK manual V1.06; BIXOLON's Web Print SDK sample code (bxlcommon.js, bxlpos.js), whose request
  format `frontend/src/lib/webprint.js` reproduces.
- BIXOLON Utility for Windows manual V1.10: Inactivity Time p.21, p.26; Back-Feeding Mode, Printing
  Width Selection, buzzer after cutting p.32-33.
- SRP-S300 brochure 2017: top blank with and without back-feeding (illustrative), taken sensor on
  S300T/TX.
- BIXOLON CUPS driver for Linux V1.5.9, `SRPS300_v1.0.2.ppd` (USB device ID).

ZPL label printers:

- BIXOLON Europe product pages, e.g. https://bixoloneu.com/product/xd5-40-serie/
- BIXOLON network manuals: https://www.bixolon.com/_upload/manual/Manual_XD_XL_Series_Network_Connection_ENG_V2.01%5B0%5D.pdf
