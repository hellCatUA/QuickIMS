# Scanners

QuickIMS takes scans from three sources; every screen treats them the same way.

| Source | Works in | Notes |
| --- | --- | --- |
| Keyboard-mode scanner (USB HID keyboard) | every browser, also inside the Nextcloud frame | default; recognized by typing speed |
| Camera | phones, tablets, laptops; HTTPS; not inside the Nextcloud frame | BarcodeDetector or ZXing-C++ (WebAssembly, served by QuickIMS) |
| Serial scanner (USB "COM port") | Chrome / Edge on a computer, own tab, HTTPS | Web Serial API; connect once on the *Scanner* page. A Honeywell 1960g can then also be set up from QuickIMS ([USB Serial mode](#the-1960g-in-usb-serial-mode)) |

## Honeywell Xenon Ultra 1960g: keyboard (HID) or COM port?

The 1960g supports, among others, *USB Keyboard (PC)* (the factory default, User Guide p. 3),
*USB HID Barcode Scanner*, *USB Serial* (it makes the scanner "emulate a regular RS232-based COM
Port", p. 12), RS-232 and keyboard wedge. Page numbers in this document are the printed page
numbers of the User Guide (see [Sources](#sources)).

### Keyboard mode (factory default)

- Works everywhere without drivers: any browser, the Nextcloud frame, other apps.
- QuickIMS detects the fast key burst, so scanning works on any page without clicking a field.
- **Keyboard layout:** the scanner sends key *positions* for the layout it is set to. QuickIMS
  rebuilds the characters from the physical keys, so scans stay correct while the computer's
  layout is Ukrainian or Russian, and with Caps Lock on. Keep the scanner's *Keyboard Country
  Layout* on **USA** (the default, p. 16; the guide lists many countries, including Ukrainian).
- Scans go to whatever window has focus; the dot in QuickIMS's top bar is green when QuickIMS
  receives them.
- Control characters (the GS separator in GS1 codes, the RS/GS structure of UPS MaxiCode and FedEx
  PDF417 labels) depend on the scanner's control-character output settings. QuickIMS understands
  them when they arrive as Ctrl+key; plain tracking numbers and 1D carrier barcodes are not
  affected.
- A 2D code with **several lines** arrives as one scan per line (the scanner presses Enter after each
  line) - see [Codes with several lines](#codes-with-several-lines).

### COM port (USB Serial) - what it adds

- **Exact bytes:** no keyboard-layout translation, no Caps Lock problems, control characters
  arrive intact - useful for GS1 and 2D carrier labels.
- **No focus problems:** scans cannot end up in another window or field.
- **Long codes arrive at once** (no per-key typing; "Intercharacter delays are not supported in USB
  serial emulation", p. 127), and a code with several lines reaches the scan rules as one scan - see
  [Codes with several lines](#codes-with-several-lines).
- **Two-way link:** QuickIMS talks to the scanner with Honeywell's serial commands (p. 239-243). It
  reads and changes the scanner's sounds and settings, plays its own confirmations as scanner beeps,
  starts scans and takes photos with the scanner - see
  [The 1960g in USB Serial mode](#the-1960g-in-usb-serial-mode).

### …and what it costs

- Windows needs Honeywell's USB serial driver, installed **before** the scanner is switched to USB
  Serial (p. 11-12). macOS uses its built-in USB CDC class driver (p. 11); Linux shows
  `/dev/ttyACM*`.
- In the browser only **Chrome/Edge on a computer** can read it (Web Serial), over HTTPS, after you
  pick the port once. Not in Safari or on iPhone/iPad, **not inside the Nextcloud frame** (it does
  not grant `serial`).
- The port belongs to one program/tab at a time - Excel or other apps no longer receive scans.

**Recommendation:** keyboard mode works everywhere and needs no setup. Use USB Serial on a fixed
station that runs QuickIMS in its own Chrome/Edge tab: GS1 and 2D carrier labels arrive byte-exact,
and QuickIMS can then also set the scanner's sounds and settings, beep on it, trigger it and take
photos with it.

### Useful 1960g settings (names as in the User Guide)

- *Suffix*: add **CR** (Enter) - QuickIMS then knows exactly where a scan ends (*Add CR Suffix All
  Symbologies*, p. 125; the *USB Keyboard* codes add it too, p. 11).
- *Keyboard Country Layout*: **USA** (keyboard mode).
- *Reread Delay* (p. 92): only active in presentation mode; QuickIMS ignores an identical scan
  within 350 ms anyway (adjustable under *This device*).
- *AIM ID* prefixes (`]C1…`, `]d2…`, p. 124) are understood and stripped: values that scans put into
  fields (Receive, New item) never contain them. Honeywell's own one-character *Code I.D.* is not - do
  not add it.
- *MaxiCode* is **off** from the factory (p. 205): turn it on to read UPS labels. *PDF417* (FedEx)
  is on (p. 194).
- *Prohibit QR Code with Web Link* is **on** from the factory (p. 201): QR codes that contain "http"
  or "https" are not read at all. QuickIMS's own labels contain no link; allow it if QR codes with a
  link (for example on devices) should scan.
- Program the scanner with the barcodes in the official **User Guide** or with **Honeywell
  EZConfig** (p. 237) - or, in USB Serial mode, from QuickIMS. (Checked against User Guide revision
  E; Honeywell's current revision K is behind a login. Programming codes are not reproduced here -
  use the guide.)

## The 1960g in USB Serial mode

In *USB Serial* mode the scanner is a COM port. QuickIMS reads it with Web Serial and controls it
with the serial menu commands of the User Guide (chapter 11, p. 239-243). Everything is on the
**Scanner** page (`/me/scanner`): sidebar → *You* → *Scanner* (in a narrow window: *More* →
*Scanner settings*), the *Scanner settings* button under *This device*, or the scanner indicator in
the top bar. The menu entry appears in browsers that have Web Serial, and at a plain `http://` address,
where the page explains that Web Serial needs HTTPS. While a COM scanner is connected, the top-bar dot
shows its state: green *Ready*, amber *Checking…* or *Connected — no replies to commands*, red *Error*.

### Set up

1. **Windows: install Honeywell's USB serial driver first.** Download it from the Honeywell
   Technical Support Downloads Portal (honeywell.com/PSSsoftware-downloads, p. 11); it takes the
   next free COM port number. Install it *before* you scan the *USB Serial* code: "If you scan the
   USB Serial barcode either with an older Honeywell serial driver, or no driver installed, you may
   no longer be able to scan barcodes" (p. 12). If that happens, uninstall the old driver and
   install the latest one, or delete the device entry in Device Manager (p. 12). macOS uses its
   class driver automatically (p. 11). Linux: `cdc_acm` (`/dev/ttyACM*`); on a new installation
   your user is usually not allowed to open it yet - see [Linux](#linux-access-to-the-serial-port).
2. **Scan the *USB Serial* code** in the User Guide (p. 12). "No extra configuration (e.g., baud
   rate) is necessary."
3. **Open QuickIMS in Chrome or Edge** on that computer, at its HTTPS address, **in its own tab** or
   window - not inside Nextcloud (inside the frame the page offers *Open QuickIMS in a new tab*). At
   a plain `http://` address (other than `http://localhost`) the browser hides Web Serial.
4. **Scanner → Connect…** and pick the scanner's port. The list shows Honeywell devices only (USB
   vendor ids 0x0C2E and 0x0536); *Show all ports…* on the Connection tab lists every serial port,
   for a scanner of another brand. QuickIMS remembers which port you picked (its USB ids, in this
   browser) and opens that one again - not another serial device the browser also allowed. The
   browser normally remembers the permission: with *Reconnect automatically* (on by default)
   QuickIMS connects by itself when it is opened or when the scanner is plugged in. If the port
   chooser appears again, pick the scanner again. *Choose another port…* (next to the port, at the
   top of the page and under *This device*) picks again; *Forget this port* closes it and takes back
   the browser's permission.
5. The status should turn **Ready**: on connect QuickIMS asks the scanner for its volume, then reads
   its model, serial number, firmware and sound settings, and then its USB Serial options *ACK/NAK
   mode* and *CTS/RTS emulation* (p. 12). With ACK/NAK mode on, the top of the Scanner page, *This
   device* and the top-bar indicator warn, with *Turn off*. *Check connection* (Connection tab)
   repeats the check and shows how fast the scanner answered.
6. **Prepare scanner for QuickIMS** (Connection tab): saves a CR suffix after every scan (*Add CR
   Suffix All Symbologies*, p. 125). It replaces any other suffix.
7. Recommended: run the tests on the **Lab** tab once (see [Lab](#lab)).

The Connection tab shows these steps as a checklist, troubleshooting tips, the port (with *Show all
ports…*), the scans received while the page is open (they do not open the scan page there), the
scanner's *ACK/NAK mode* and *CTS/RTS emulation* (both off from the factory, p. 12) and QuickIMS's own
options for this browser:
reconnect automatically, ask the scanner for its settings on connect, a trigger button in scan
fields, the text encoding of scans, how long a scan without CR may pause before it counts as
complete (100 ms) and how long to wait for an answer to a command (1500 ms).

### Linux: access to the serial port

The scanner shows up as `/dev/ttyACM0` (driver `cdc_acm`; a second such device is `/dev/ttyACM1`).
`ls -l /dev/serial/by-id/` shows which one it is: its name contains `Honeywell`. Chrome reports the
same error, "Failed to open serial port.", when your user may not open the port and when another
program has it open, so QuickIMS lists the causes in this order:

1. **Access rights** - the usual cause on a new installation. Serial ports belong to the group
   `dialout` (Debian, Ubuntu), and the user that runs Chrome must be in it. The port's owner and
   group:

   ```bash
   ls -l /dev/ttyACM0
   ```

   The groups of your current login (`dialout` must be among them):

   ```bash
   id
   ```

   Add your user to the group:

   ```bash
   sudo usermod -aG dialout "$USER"
   ```

   Then **log out and back in** (or restart the computer): the new group only applies to a new
   login, and `id` does not list it before. Then press *Connect*.
2. **Another program or tab has the port open** - a serial terminal, a second browser, another
   QuickIMS tab or window. The program that has it open (`fuser` is in the `psmisc` package):

   ```bash
   sudo fuser -v /dev/ttyACM0
   ```

   Close it and press *Connect*.
3. **ModemManager** may check a new serial port with modem commands for a few seconds after it
   appears, so the port can be busy right after plugging in: wait and press *Connect* again. If it
   happens every time, a udev rule makes ModemManager leave Honeywell devices (USB vendor id `0c2e`)
   alone. This rule is advice from research; it was not tested with the 1960g.

   ```bash
   echo 'SUBSYSTEM=="tty", ATTRS{idVendor}=="0c2e", ENV{ID_MM_DEVICE_IGNORE}="1"' | sudo tee /etc/udev/rules.d/99-honeywell-scanner.rules
   ```

   ```bash
   sudo udevadm control --reload-rules
   ```

   Then unplug the scanner and plug it in again.
4. **Chromium installed as a snap** (Ubuntu's `chromium`) needs access to USB devices, then a
   restart of Chromium:

   ```bash
   sudo snap connect chromium:raw-usb
   ```

   Google Chrome installed from its `.deb` package does not need this.
5. `about://device-log` in Chrome or Edge shows the exact error the system reported when a port
   does not open.

The Connection tab has the same tips (*Troubleshooting*), with copy buttons for the commands.

### How changes reach the scanner

- Changes on the *Sounds*, *Scanning* and *Codes* tabs are drafts, unless noted otherwise below. A
  dot on the tab marks unsaved changes, and a bar at the bottom lists them ("Volume: High → Low").
- **Test on the scanner** sends a draft **temporarily** (`!`, the volatile table: lost at power-off,
  p. 240). Closing the test, *Discard*, *Disconnect*, *Choose another port…*, *Forget this port* or
  leaving the page puts the previous values back.
- Drafts stay when you leave the page (a toast says so, with *Back to scanner settings*). They live
  in the open page only: a reload or closing the tab asks first.
- **Save to scanner** stores it **permanently** (`.`, the non-volatile table: kept through a power
  cycle, p. 240).
- If the scanner runs temporary values that differ from its saved ones (for example after a test
  that could not be undone), the bar says so and offers *Use saved* or *Save them*.
- A test value the scanner did not confirm putting back (no answer) is not forgotten: QuickIMS keeps
  it in the browser, says so (a toast, and a notice with *Try again now* - on the Sounds, Scanning or
  Photo tab next to the test, at the top of the other tabs and under *This device*; the top-bar
  indicator mentions it too) and sends it again - a few seconds later, after a late picture and at
  the next connection, where it first checks that the scanner still has the test value.
- Everything that clears prefixes or suffixes, changes the interface or resets the scanner asks
  first. A setting the scanner answers with ENQ ("invalid Tag or SubTag", p. 241) is grayed out.
- *Reload from scanner* (top of the page) reads everything again.

### Sounds

- **Volume** of the good-read beep: Off, Low, Medium, High (factory default High on the 1960g,
  p. 79).
- **Scan sound** (good read), as tiles with a preview button: *Standard beep (Honeywell default)*
  (1 beep, 2700 Hz, normal), **Double beep — closest to the setup-code sound** (2 beeps, 2700 Hz),
  *Short high chirp* (4200 Hz, short), *Low beep* (1600 Hz), *Three short beeps*, *Light only (no
  beep)* - or *Custom*: pitch 1600 / 2700 / 4200 Hz or your own value (400-9000 Hz), normal or short,
  1-9 beeps (p. 79-80). Plus the green good-read light on or off (p. 80).
  - The User Guide describes the sound of a programming (setup) code only for the cordless 1962:
    "2 Beeps" for a successful menu change (indicator table in the chapter *Cordless System
    Operation*, p. 42), without pitch or length. For the corded 1960g it gives no description. The
    closest documented setting is two good-read beeps (*Number of Beeps – Good Read*, p. 80), hence
    *Double beep*. Compare by ear with *Test on the scanner*.
  - Pitches other than the three presets are only hinted at by the command table ("min 400 Hz" /
    "max 9000 Hz", p. 254). The Lab test *Custom beep pitch* checks your scanner; if it refuses
    them, the own-value field is hidden.
- **Error sound** (bad read or error): *Razz (Honeywell default)* (250 Hz), *Double razz*, *Medium
  tone* (3250 Hz), *High tone* (4200 Hz), or your own pitch (200-9000 Hz) and 1-9 beeps (p. 79-81).
- **Other sounds:** power-up beep (p. 77), trigger click (p. 78; no effect when QuickIMS triggers
  the scanner), beep when a photo is taken (a QuickIMS photo option).
- **Preview** plays an approximation on the computer - the guide documents only pitch, length,
  number of beeps and volume, so it is not a recording. **Test on the scanner** puts the sound on the
  scanner temporarily and shows a test QR code: scan it, then *Keep (save to scanner)*, *Try
  another* or *Close* (the previous sound comes back). Scans made while the test is open do not open
  other pages.
- **The error sound test is experimental.** The guide has no command that plays the error sound.
  For 20 seconds QuickIMS requires a data format (*Data Format Required, Keep Prefix/Suffix*,
  temporary); data that does not match "generates an error tone and the data in that barcode is not
  transmitted" (p. 145-146). That a scan counts as not matching when no data format is defined at
  all is an assumption - the Lab test *Error sound test* checks it. For the test QuickIMS also turns
  *Data Format Non-Match Error Tone* on (p. 146-147), and it puts both settings back, at the latest
  after 20 seconds (*Start again* repeats the test). The panel says *back to normal* only once the
  scanner confirmed that; otherwise it says *Not ended* with *Try again now*, and QuickIMS keeps
  sending it (see [How changes reach the scanner](#how-changes-reach-the-scanner)). If the scanner
  ever keeps rejecting every scan with the error sound, unplug it and plug it in again - the test
  values are temporary. The panel also shows the good-read volume: the guide names the volume for the
  good-read beep only (p. 79), so whether it changes the error sound is not documented.
- *Light only (no beep)* turns the good-read beep off and the good-read light on: "All error and
  menu beeps are still audible" (p. 78). With both the beep and the light off the tab says *No beep ·
  no light*.
- **Restore Honeywell defaults** saves the factory sounds right away (*Beep on BEL* is not changed).

### QuickIMS confirmations on the scanner

QuickIMS confirms what happened with a scan - accepted, needs attention, rejected (for example in
workflows and Free mode). At the bottom of the Sounds tab, *Play confirmations on* chooses
*Computer speaker only*, *Scanner beeps from QuickIMS* or *Both*.

- The scanner beeps because QuickIMS sends it BEL characters: with *Beep on BEL* on, "the scanner
  will beep every time a BEL character is received from the host" (p. 78). Choosing a scanner mode
  turns *Beep on BEL* on (saved).
- Beeps per event (0-5 each, with a *Test* button): *Scan accepted* 1, *Needs attention* 2, *Scan
  rejected* 3, *Every scan* 0, *Already scanned* 4, fast (50 ms apart; its *Pause* can also be *Same as
  the others*); 150 ms between the other beeps. In the scanner modes each event also has *On scanner*,
  which plays its beeps on the scanner only.
- *Already scanned* plays when something is scanned again in the same session: the same Quick scan
  batch or workflow run, the item form, the Free mode list (see [Receiving](receiving.md) for what
  counts as the same device). Its computer sound and the places it plays
  in are set under *This device* → *Feedback* → *Already scanned (double scan)*. Patterns of
  consecutive scans never mix: each starts at least twice the pause after the last beep of the one
  before (300 ms with 150 ms). Whether 4 fast beeps sound clearly different from the 3 of *Scan
  rejected* on the 1960g is not verified (the BEL tone and length are not documented) - try it with
  *On scanner*.
- Without a ready COM scanner, or while the scanner's *Beep on BEL* is off as far as QuickIMS last
  read it (for example after a factory reset), QuickIMS plays its confirmations on the computer
  speaker; while it has not read *Beep on BEL* yet, it plays them on both. With *Ask the scanner for
  its settings on connect* off, a scanner mode still reads *Beep on BEL* at connect.
- *Every scan* concerns codes the COM scanner read. A code from somewhere else - the camera, a
  keyboard-mode scanner, or typed into a scan field - gets the computer's read sound, in every mode
  (also with *Scanner beeps from QuickIMS*, whose help on the tab says so), also in workflows and
  under *This device*.
- *Computer sounds* under *This device* → *Feedback* (All / Errors only / Off) concerns the computer
  speaker only, not these scanner beeps - set those here (0 beeps = none). Both pages say so. Its
  *Test* button plays the computer sound at that level, also while the scanner plays the
  confirmations.
- *Turn off the scanner's own good-read beep* (saved, `BEPBEP0`) leaves the confirmations to
  QuickIMS. Error and menu beeps stay; when QuickIMS is not open, good reads are silent.
- Which tone a BEL plays, and whether it still sounds with the good-read beep off, is not
  documented - run the Lab tests *Beep on BEL* and *BEL with the good-read beep off* first.

### Scanning

- **Trigger mode:** *Manual trigger – Normal* (factory default) or *– Enhanced* (p. 82),
  *Presentation* (hands-free; needs enough room light, p. 85), *Streaming presentation – Normal* or
  *– Enhanced* (p. 91). QuickIMS can trigger the scanner in either manual trigger mode (p. 242).
  The guide documents no way to read the mode back (its query list only names a `>` query, "What is
  the PAP sub command", without an example, p. 240), so QuickIMS shows the mode it set last (*Last
  set by QuickIMS*). The Lab test *Trigger mode query* tries the `>` query; where it reports the
  mode, the tab reads it too (*Reported by the scanner*, *Ask the scanner*).
- With the in-stand sensor on (factory default, p. 89), choosing a streaming mode and then a manual
  mode makes the scanner stream while it is in the stand and use the manual trigger out of it
  (*Streaming Presentation In-Stand*, p. 91). *Last set by QuickIMS* shows only the last mode sent.
- **Reading:** illumination lights (p. 95), aimer (p. 96), poor-quality 1D reading (p. 89),
  centering window (p. 98) and *Single code centering* - the scanner reads the code closest to the
  center of the image, useful when codes are close together, e.g. on a sheet of labels (p. 97).
- **Timing:** good read delay (p. 81), reread delay and hands-free time-out (p. 92), 2D reread delay
  (p. 93), read time-out of scans started by QuickIMS (p. 84).
- **Stand and hands-free:** in-stand sensor (p. 89), presentation lights after a read (p. 86).
- *Trigger a scan now* / *Stop* - see [Remote trigger](#remote-trigger).

### Codes

- **Symbologies** (2D codes): QR Code (p. 199), Data Matrix (p. 202), PDF417 - FedEx labels
  (p. 194), Aztec (p. 206), **MaxiCode - UPS labels, off from the factory** (p. 205), MicroPDF417
  (p. 195), GS1 Composite (p. 196), DotCode (p. 201). *Carrier labels preset* turns MaxiCode and
  PDF417 on (then *Save to scanner*).
- **Special codes and data:** QR codes with a web link (blocked from the factory, p. 201), direct
  part marking (p. 204), 2D postal codes (p. 208), control characters in data (p. 126) - keep
  *Transmit*: QuickIMS needs the GS/RS separators of GS1 codes and carrier labels.
- **Data format** (sent right away, after a confirmation, because they clear other prefixes or
  suffixes): *Add CR suffix* (p. 125), *Remove all suffixes* (p. 126), *AIM ID prefix on* (p. 124;
  the AIM ID tells QuickIMS the symbology, which helps to recognize GS1 data, and QuickIMS removes it
  from the scanned text) and *AIM ID prefix off* (removes all prefixes, p. 125). QuickIMS does not
  read the prefix or suffix back (the guide shows no example for it), so the tab shows the result of
  the last command.

### Codes with several lines

A QR code or Data Matrix on a device label often holds several values, one per line (`SN:FOC123`,
`MAC:00:11:22:33:44:55`). The 1960g sends each line with its own suffix, so in USB Serial mode the lines of
one code arrive a few milliseconds apart.

- In Receive (both modes), New and Edit item, on the Scan rules page and in the test box of an automatic
  name, QuickIMS joins lines from the COM scanner that arrive less than 60 ms apart into one scan, so a
  [scan rule](receiving.md#scan-rules) sees the whole code and fills every value of one device. Nobody
  pulls the trigger twice within 60 ms, and the wait is not noticeable.
- A joined code that no rule fits is split into its lines again, and each line is handled as a scan of its
  own, in order - exactly as without rules.
- **Keyboard mode** cannot be joined this way (the lines arrive 100-300 ms apart, as the scanner types
  them): each line is a scan of its own. Rules with a *Named value* or *Text after* still put every value
  into the same device, but a *Part* rule that counts lines needs the COM scanner or the camera.
- The **camera** returns the whole code at once.
- Other pages (the Scan page, workflows other than Receive, Free mode) take each line as a scan, as
  before.

### Photos from the scanner

- On an item or location, *Photos & documents* → **From scanner** (shown while the COM scanner is
  *Ready* and you may edit). With *Wait for the trigger* on, aim at the label from 10-15 cm (4-6 in,
  p. 216) and pull the trigger. Then *Attach* (uploaded like any photo, as
  `scanner-YYYYMMDD-HHMMSS.jpg`), *Retake* or *Save to this device*. Codes read while the window is
  open are ignored.
- The **Photo** tab holds the options. They are stored in this browser and sent with each photo
  command; imaging options apply to one picture only (p. 215), and the command ends with `!`, the
  volatile table (p. 240), so the scanner's saved settings are not written. Wait for the trigger (at
  most 1 minute by default; off = the picture is taken at once, p. 217, and QuickIMS waits at most
  10 seconds for it by default - *Wait for the picture at most*), scanner lights (p. 217), beep
  (p. 217), JPEG quality (QuickIMS 80, scanner default 50, p. 224), size full / half / third
  (p. 225-226), rotate (p. 223), auto contrast (p. 222), sharpen edges (p. 221). A picture that is
  still arriving is not cut off at these times: it ends after 4 seconds without data. If the rest of
  such a picture comes after all (within 30 seconds), QuickIMS drops it too, so it never turns into
  scans; codes read and replies to commands in the meantime still arrive (a code once the scanner has
  been quiet for 0.4 seconds, in one piece also when QuickIMS sends a command while it is arriving).
- *Command sent to the scanner* shows the command, by default `IMGSNP1P1T1L1B;IMGSHP6F80J2P` (sent
  with `!`). It always names the transfer protocol: 2P = none, "the default for USB" (p. 225). The
  guide gives 3P (Hmodem, which QuickIMS cannot read) as the RS232 default and does not say which
  default applies in USB Serial mode, which emulates an RS232 port. *Take a test photo* shows the
  picture with its format (grayscale or color as the JPEG itself says), size in pixels, file size
  and time.
- In a stand "you must set the In-Stand Sensor Mode to Off in order to take images" (p. 215):
  QuickIMS turns it off temporarily for each photo and back on afterwards. If the scanner does not
  confirm that (for example while it still waits for the trigger of a canceled photo), the Photo and
  Scanning tabs show a notice and QuickIMS turns it back on once the scanner answers.

### Remote trigger

- *Scanning* → **Trigger a scan now** starts a scan as if the trigger were pulled (`SYN T CR`,
  p. 242); *Stop* ends it (`SYN U CR`). The scanner scans until a code is read, until *Stop*, or
  until the read time-out (default 30 s, p. 84, 243). It must be in a manual trigger mode (p. 242).
- With *Show a trigger button in scan fields* (Connection tab, on by default), scan fields get a
  trigger button while the scanner is ready; the code read goes into that field (in the top-bar
  search it is handled like any scan). Pressing the button again stops the scan.

### Lab

The User Guide leaves several things open. The Lab finds them out on your scanner and puts back
everything it changes. Results are stored in this browser per scanner serial number, and the other
tabs use them (for example to hide the own-pitch field). *Run automatic tests* runs the five
automatic tests; the others ask you what you heard or saw, and the experimental *Trigger mode
query* runs only on its own. *Copy report* / *Download report* collect the scanner's identity, the
results, its settings and the last log lines for support.

| Test | Kind | Finds out |
| --- | --- | --- |
| Commands and replies | automatic | whether the scanner answers commands, and how its replies are framed |
| Scanner information | automatic | model, serial number and firmware (*Show Software Revision*, p. 235) |
| Custom beep pitch | automatic | whether pitches other than the presets are accepted (tried temporarily) |
| Host acknowledgment | automatic | whether the scanner knows the Host ACK command (it is never turned on) |
| Beep on BEL | asks you | whether a BEL beeps, and whether it sounds like a scan |
| BEL with the good-read beep off | asks you | whether BEL still beeps then |
| Setup-code sound on commands | asks you | whether serial commands play the setup-code sound |
| Error sound test (experimental) | asks you | whether the data-format trick plays the error sound |
| Photo | automatic | format, size, transfer time and first/last bytes of a small photo |
| Trigger from QuickIMS | asks you | whether `SYN T CR` makes the scanner light up |
| Trigger mode query (experimental) | automatic, on its own | whether the `>` query (p. 240, no example) reports the trigger mode; sent alone (the guide: "When using the >, all other commands will return NAK"), then a normal query checks that commands work |

The tab also has *Photo command (troubleshooting)* - storage character (`!` by default, `.` or
none), transfer protocol (`2P` by default, `0P`, or no P modifier, p. 225) and the `SYN M CR`
prefix, for when the photo test fails - and a **Console** that sends one menu command and shows the
raw reply and a live log (hex view, download). Queries: `?` current value, `^` default, `*` range
(p. 240); ending with `!` reads the active settings, with `.` the saved ones. What a command changes
is read back, so the other tabs show it. These ask first: resets (`DEFALT`, `DEFOVR`, `PAPDFT`,
`PAPDFT&`), every interface code of the menu command table (*Program the Interface*, p. 244, such as
`PAP_AT`, `PAP124`, `PAPSPH` or `TRMUSB134`; not the trigger modes), *High Speed USB* (`USBSPD1`,
which needs a special cable, p. 12), Host ACK and ACK/NAK mode.

### Advanced: profiles and maintenance

- **Settings profiles:** *Export QuickIMS-managed settings* saves the scanner's saved sound,
  scanning and code settings (and the test menu) as a JSON file. *Import and apply…* shows what
  would change and saves it after you confirm; settings this scanner does not know are skipped.
  *Apply recommended for QuickIMS…* = CR suffix + MaxiCode on. A profile does not contain the trigger
  mode or prefixes and suffixes.
- **Full settings dump:** every setting the scanner reports (saved or active table) as a text file -
  for support, not for restoring: it also lists commands such as the factory reset.
- **Scanner information:** *Show software revision* (p. 235), *List apps* (p. 236), and the settings
  this scanner does not know.
- **Maintenance:** *Test menu* (when on, scanning a programming code also sends its content,
  p. 235-236; saved - turn it off again). In the *Danger zone*: **Keyboard mode…** (p. 11) and
  **Factory reset…** (p. 238), each behind a confirmation with a check box; the reset offers to
  export a profile first.
- *Reset QuickIMS scanner settings…* resets only QuickIMS's options in this browser.

### Documented in the User Guide vs. tested in the Lab

QuickIMS uses what the guide documents. Where the guide is silent, QuickIMS accepts every plausible
variant, the app marks the behavior *not documented — test in Lab*, and the Lab records what your
scanner really does. This handling was tested against a simulated scanner; the Lab confirms it on
your real one.

| Question | User Guide | QuickIMS |
| --- | --- | --- |
| Do menu commands work over USB Serial? | The serial-command chapter asks for an RS232 interface (p. 239); USB Serial emulates an RS232 COM port (p. 12); serial triggering is allowed in USB Serial (p. 84) | *Check connection*; Lab *Commands and replies* |
| How is a reply framed? | The command is echoed with ACK/ENQ/NAK before each punctuation mark (p. 241). Not said: whether `SYN M CR` is repeated or CR/LF follows; the one-item examples show no final "." (p. 241-242) | Accepts every variant; Lab *Commands and replies* |
| What does *Show Software Revision* print? | "the current software revision, unit serial number, and other product information" (p. 235), no example; whether the text comes before or after the echo is not said | Reads "Name: value" lines in either order; Lab *Scanner information* |
| Other pitches than the presets? | Only "min 400 Hz" / "max 9000 Hz" (error: "min 200 Hz") in the command table (p. 254) | Lab *Custom beep pitch* |
| What does a programming code sound like? | Only for the cordless 1962: "2 Beeps" for a successful menu change (p. 42, chapter *Cordless System Operation*); no pitch or length; nothing for the corded 1960g | Preset *Double beep*; Lab *Setup-code sound on commands* |
| Which tone does a BEL play? Also with the good-read beep off? | Beeps on every BEL (p. 78), tone not described; with the good-read beep off: "All error and menu beeps are still audible" (p. 78) | Lab *Beep on BEL* and *BEL with the good-read beep off* |
| Can the computer play the error sound? | No command; *Data Format Required* rejects non-matching data with the error tone (p. 145-146) | Experimental error test; Lab *Error sound test* |
| Can the trigger mode be read back? | No example; only a `>` query, "What is the PAP sub command" (p. 240) | Shows the mode QuickIMS set last; Lab *Trigger mode query* tries `>` |
| How is a picture sent? | Commands and options (p. 215-226); the byte layout of the reply is not described | Asks for JPEG and finds it in any framing; Lab *Photo* |
| Which transfer protocol in USB Serial mode? | 2P "default for USB", 3P (Hmodem) "default for RS232" (p. 225) | Sends 2P by default (the Lab's *Photo command* can change it) |
| Does the scanner answer other commands while a photo waits for its trigger? | Not described: 1T "waits for a trigger press" (p. 217) | A restore without an answer is kept and sent again |
| Host ACK on a corded 1960g? | Documented for cordless systems only (p. 73-75) | Lab *Host acknowledgment*; never turned on |
| Text encoding of scans over USB Serial? | Not described | Automatic (UTF-8, else Windows-1252), selectable |
| ACK/NAK mode over USB? | Only the On/Off codes (p. 12) | Read on connect (and on the Connection tab); when it is on, every tab of the Scanner page, *This device* and the top bar warn, with *Turn off* |

### Limitations

- **Photos: grayscale is what the guide documents.** It names only 8-bit grayscale or 1-bit
  black-and-white pictures (p. 220-221); QuickIMS shows grayscale or color as the JPEG itself says.
  Image size: 1280 × 1080 pixels (p. 278); take a test photo to see what your scanner really sends.
- **Host ACK is documented only for cordless systems** (chapter *Cordless System Operation*,
  p. 73-75). In Host ACK mode the scanner gives no feedback and stops scanning until the computer
  answers each scan, and sounds an error tone after a 10-second time-out (p. 74). QuickIMS never
  turns it on: the Lab only checks whether the scanner knows the command, and the console asks
  before `HSTACK1`.
- **Not inside the Nextcloud frame:** the frame does not grant `serial` (see
  [Nextcloud](nextcloud.md#camera-and-serial-scanners-do-not-work-inside-the-frame)). The Scanner
  page then offers *Open QuickIMS in a new tab*; keyboard mode keeps working in the frame.
- **Chrome or Edge on a computer** (Windows, macOS, Linux, ChromeOS). Safari, iPhone and iPad have no
  Web Serial. (MDN's compatibility data lists Web Serial in Firefox from version 151; QuickIMS has
  not been tried with it.)
- **One program or tab at a time** owns the port; close EZConfig or a terminal program first.
- **The trigger mode is not read back** (see above), except where the Lab found that the `>` query
  reports it.
- **A photo that waits for the trigger cannot be canceled on the scanner** - the guide documents no
  way to. After *Cancel* the scanner may still take a picture at the next trigger pull; QuickIMS
  ignores it - pull the trigger again to read the code. Until then the scanner may not answer
  commands either (not documented): QuickIMS turns the in-stand sensor back on once it answers.
- **Scans during a long transfer can be lost:** a scan that arrives while a photo or a long reply
  (full settings dump, software revision) is coming in cannot be told apart from it. Scan again.
- **Temporary values last until power-off.** If the browser is closed during a test, QuickIMS tries
  to put the previous values back, and what the scanner did not confirm is checked again at the next
  connection; unplugging the scanner always clears them, and the save bar shows *The scanner is using
  temporary values* when QuickIMS finds some.
- **The full settings dump is not a backup** - use a settings profile.

### Troubleshooting

- **"Connected — no replies to commands":** scans arrive, but the scanner does not answer commands.
  Scan the *USB Serial* code again (p. 12) - the scanner may be in another serial mode. On Windows,
  check the Honeywell driver. Scanners of other brands do not understand Honeywell commands (they
  still scan). Then press *Check connection*.
- **"Could not open the serial port":** the notice at the top of the Scanner page (and under *This
  device*) lists the likely causes for the computer's system, with the browser's own message. Linux:
  usually your user is not in the group `dialout` - see [Linux](#linux-access-to-the-serial-port).
  Everywhere: another program or browser tab (also another QuickIMS tab) has the port open - close
  it and press *Connect*. Windows: the Honeywell USB serial driver.
- **"Not available over plain http://":** the browser hides Web Serial at addresses without HTTPS
  (`http://localhost` excepted). Open QuickIMS at its `https://` address.
- **The scanner is not in the port list:** *Connect…* and *Choose another port…* list Honeywell
  devices only; *Show all ports…* (Connection tab, and the notice after the list was closed without
  a pick) lists every serial port. In no list at all, the scanner is still in keyboard mode, or
  (Windows) the driver is missing.
- **Wrong device** (*Connected — no replies to commands*, and the port shown is not the scanner):
  QuickIMS opens the port picked last, else a Honeywell one. *Choose another port…* (top of the
  Scanner page, the "no replies" notice, or *This device*) picks again; *Forget this port* closes it
  and takes back the browser's permission for it.
- **Linux, the port is busy for a few seconds after plugging in:** ModemManager - see
  [Linux](#linux-access-to-the-serial-port). **Chromium as a snap:** `sudo snap connect
  chromium:raw-usb` (not needed for Google Chrome from its `.deb` package).
- **Scans are split or joined:** the scanner sends no suffix - *Prepare scanner for QuickIMS*.
- **Scans stop or repeat:** *ACK/NAK mode* is on - the warning at the top of the Scanner page →
  *Turn off*.
- **Every scan gets the error sound and does not arrive:** an error-sound test the scanner did not
  confirm ending - the notice on the Scanner page or under *This device* → *Try again now*, or unplug
  the scanner and plug it in again (test values last until power-off).
- **Odd characters in scans:** change *Text encoding of scans* (Connection tab).
- `about://device-log` in Chrome or Edge lists serial devices and the exact error when a port does
  not open.
- **Managed computers:** the Chrome policy `SerialAllowUsbDevicesForUrls` (Chrome 94+) allows USB
  serial devices for a site without asking, e.g.
  `[{"devices":[{"vendor_id":3118}],"urls":["https://inventory.example.com"]}]` - 3118 is the USB
  vendor id 0x0C2E used by Honeywell scanners. QuickIMS shows the port's vendor and product id after
  connecting (*Port* on the Connection tab).

### Back to keyboard mode

- **From QuickIMS:** *Scanner* → *Advanced* → *Danger zone* → *Keyboard mode…*, tick the check box
  and confirm. QuickIMS sends *USB Keyboard (PC)* (`PAP124`, p. 11), which also adds a CR suffix.
  The serial port disappears at once.
- **Without QuickIMS:** scan the *USB Keyboard (PC)* code in the User Guide (p. 11).
- A **factory reset** (*Advanced* → *Factory reset…*, or *Remove Custom Defaults* and then *Activate
  Defaults*, p. 238) also ends in keyboard mode, because the factory default is a USB PC keyboard
  (p. 3) - and it erases every other setting.
- Afterwards QuickIMS reads the scanner as a keyboard-mode scanner (*This device* → *Barcode scanner
  (keyboard mode / HID)*). Its confirmations go back to the computer speaker; the COM options stay
  stored in the browser for next time.
- **Back to USB Serial:** Windows driver first, then the *USB Serial* code (p. 12), *Connect* and
  *Prepare scanner for QuickIMS*. A factory reset also turns *Beep on BEL* off: choosing *Scanner
  beeps from QuickIMS* or *Both* again turns it back on.

## Camera

- Needs HTTPS. On phones, open QuickIMS directly (home-screen app), not inside Nextcloud.
- Aim the frame at the code; with several codes in view, the one nearest the center wins.
- A code is accepted once and must leave the view (default 1.5 s) before it counts again - good
  for counting in Free mode. 1D barcodes must be read twice in a row (fewer misreads).
- Torch and camera switch appear when the device supports them; the chosen camera is remembered
  (useful on phones with several back cameras).
- Feedback: beep (all browsers once you tapped the page), vibration on Android (not iPhone, not in
  frames).

## Testing a scanner

*This device* → *Scan test* shows every scan with its source, length and control characters
(`⟨GS⟩`), and whether it looks like a carrier tracking number. The *Scanner* page (USB Serial mode)
lists the scans that arrive while it is open, on the Connection tab. Administration → *Scan rules* →
*Test a scan* shows what the scan rules read from a device label (see [Receiving](receiving.md#scan-rules)).

`frontend/e2e/scanner.cjs` drives the Scanner pages with the simulated 1960g of `e2e/honeywell-sim.js`,
`frontend/e2e/quick-receive.cjs` runs Quick scan in Receive with it, and `frontend/e2e/label-editor.cjs`
previews a label with an item whose QuickIMS label it scans in the label editor
([Designing labels](printing.md#designing-labels)); see the README.

## Sources

- Honeywell Xenon Ultra 1960g data sheet and quick start (honeywell.com); *Xenon Ultra 196X Series
  User Guide*, XEN196X-EN-UG-01 rev. E (8/24), as hosted by a distributor:
  https://ipsiscan.com/wp-content/uploads/2025/04/Honeywell-Xenon-Ultra-196X-User-Guide.pdf - page
  numbers in this document are its printed page numbers
- Honeywell USB serial driver: Honeywell Technical Support Downloads Portal,
  honeywell.com/PSSsoftware-downloads (as given in the User Guide, p. 11)
- Web Serial: https://serial.spec.whatwg.org/; support: MDN browser-compat-data `api/Serial.json`
- Chrome policy `SerialAllowUsbDevicesForUrls`: Chromium policy definition
  `SerialAllowUsbDevicesForUrls.yaml` (supported on Chrome 94+)
- USB vendor ids: http://www.linux-usb.org/usb.ids (`0c2e` Metrologic Instruments, `0536` Hand Held
  Products (Welch Allyn, Inc.))
