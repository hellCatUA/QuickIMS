# Scanners

QuickIMS takes scans from three sources; every screen treats them the same way.

| Source | Works in | Notes |
| --- | --- | --- |
| Keyboard-mode scanner (USB HID keyboard) | every browser, also inside the Nextcloud frame | default; recognised by typing speed |
| Camera | phones, tablets, laptops; HTTPS; not inside the Nextcloud frame | BarcodeDetector or ZXing-C++ (WebAssembly, served by QuickIMS) |
| Serial scanner (USB "COM port") | Chrome / Edge on a computer, own tab | Web Serial API; connect once under *This device* |

## Honeywell Xenon Ultra 1960g: keyboard (HID) or COM port?

The 1960g supports, among others, *USB Keyboard (PC)* (the default), *USB HID Barcode Scanner*,
*USB Serial* ("emulates a regular RS232-based COM port"), RS-232 and keyboard wedge.

### Keyboard mode (recommended default)

- Works everywhere without drivers: any browser, the Nextcloud frame, other apps.
- QuickIMS detects the fast key burst, so scanning works on any page without clicking a field.
- **Keyboard layout:** the scanner sends key *positions* for the layout it is set to. QuickIMS
  rebuilds the characters from the physical keys, so scans stay correct while the computer's
  layout is Ukrainian or Russian, and with Caps Lock on. Keep the scanner's *Keyboard Country
  Layout* on **USA** (the guide lists many countries, including Ukrainian).
- Scans go to whatever window has focus; the dot in QuickIMS's top bar is green when QuickIMS
  receives them.
- Control characters (the GS separator in GS1 codes, the RS/GS structure of UPS MaxiCode and FedEx
  PDF417 labels) depend on the scanner's control-character output settings. QuickIMS understands
  them when they arrive as Ctrl+key; plain tracking numbers and 1D carrier barcodes are not
  affected.

### COM port (USB Serial) - what it adds

- **Exact bytes:** no keyboard-layout translation, no Caps Lock problems, control characters
  arrive intact - useful for GS1 and 2D carrier labels.
- **No focus problems:** scans cannot end up in another window or field.
- **Long codes arrive at once** (no per-key typing; the guide notes *Intercharacter Delay* is not
  used in USB serial emulation).
- **Two-way link:** the host can talk back, e.g. the scanner can beep when the computer sends a
  BEL character (*Beep on <BEL> Character*, default off). QuickIMS does not use this yet.

### …and what it costs

- Windows needs Honeywell's USB serial driver (macOS sees a USB CDC device; Linux shows
  `/dev/ttyACM*`).
- In the browser only **Chrome/Edge on a computer** can read it (Web Serial), over HTTPS, after you
  pick the port once. Not in Safari/iPhone, not in normal Firefox, **not inside the Nextcloud
  frame** (it does not grant `serial`).
- The port belongs to one program/tab at a time - Excel or other apps no longer receive scans.

**Recommendation:** keep keyboard mode. Use USB Serial on a fixed station that runs QuickIMS in its
own Chrome/Edge tab and scans many GS1 or 2D carrier labels.

### Useful 1960g settings (names as in the User Guide)

- *Suffix*: add **CR** (Enter) - QuickIMS then knows exactly where a scan ends.
- *Keyboard Country Layout*: **USA**.
- *Reread Delay*: only active in presentation mode; QuickIMS ignores an identical scan within
  350 ms anyway (adjustable under *This device*).
- *Code I.D.* / *AIM ID* prefixes are understood (`]C0…`, `]d2…`) and stripped.
- Program the scanner with the barcodes in the official **User Guide** or with **Honeywell
  EZConfig**. (Checked against User Guide revision E; Honeywell's current revision K is behind a
  login. Programming codes are not reproduced here - use the guide.)

## Camera

- Needs HTTPS. On phones, open QuickIMS directly (home-screen app), not inside Nextcloud.
- Aim the frame at the code; with several codes in view, the one nearest the centre wins.
- A code is accepted once and must leave the view (default 1.5 s) before it counts again - good
  for counting in Free mode. 1D barcodes must be read twice in a row (fewer misreads).
- Torch and camera switch appear when the device supports them; the chosen camera is remembered
  (useful on phones with several back cameras).
- Feedback: beep (all browsers once you tapped the page), vibration on Android (not iPhone, not in
  frames).

## Testing a scanner

*This device* → *Scan test* shows every scan with its source, length and control characters
(`⟨GS⟩`), and whether it looks like a carrier tracking number.

## Sources

- Honeywell Xenon Ultra 1960g data sheet and quick start (honeywell.com); User Guide rev. E as
  hosted by a distributor: https://ipsiscan.com/wp-content/uploads/2025/04/Honeywell-Xenon-Ultra-196X-User-Guide.pdf
- Web Serial support: MDN browser-compat-data `api/Serial.json`
