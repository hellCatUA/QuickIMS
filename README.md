# QuickIMS

Lightweight, self-hosted inventory for equipment and consumables, built around scanning:
QR labels you print yourself, manufacturer barcodes, serial numbers and parcel tracking numbers.
Runs as one Docker container (FastAPI + SQLite + a Vue web app), signs in with Nextcloud and can be
shown inside Nextcloud.

## What it does

- **Everything is data, not code.** Statuses, categories (with sub-categories), item types,
  location types, custom fields (on types, categories and location types, inherited down the
  category tree, plus ad-hoc fields per item), workflows and label templates are edited in the app.
- **Locations as a tree:** site → room → rack → shelf → box, any depth. Boxes can be moved with
  everything in them.
- **Items** per unit (serial numbers) or by quantity (consumables with low-stock threshold),
  hand-over to people (check out / check in), photos and documents, full history of every change.
- **Scanning everywhere**
  - keyboard-mode (HID) scanners such as the Honeywell Xenon Ultra 1960g - also while a
    Ukrainian/Russian keyboard layout is active (keys are mapped back by position);
  - phone/tablet camera (native BarcodeDetector or ZXing-C++ WebAssembly, served locally) with
    duplicate-read protection, two-read confirmation for 1D codes, torch, camera switch, sound;
  - USB-serial (COM port) scanners via Web Serial in Chrome/Edge. For the Honeywell 1960g in USB
    Serial mode QuickIMS also sets the scanner's sounds (volume, scan and error sound, tested on the
    scanner), scanning and code settings, plays its confirmations as scanner beeps, triggers scans
    and takes photos with the scanner for attachments; a Lab tests what the User Guide leaves open.
- **Lookup by anything:** our QR code (it encodes the item/location code), serial number, MAC,
  EAN/UPC/GTIN (UPC-A = EAN-13), GS1 (AI 01/21…), asset tags, part numbers. A product barcode
  can belong to an item *type*, so scanning the box picks the type while receiving.
- **Carrier tracking numbers** (USPS, UPS, FedEx, DHL, UPU S10) are recognized with their
  check digits - also inside UPS MaxiCode / FedEx PDF417 payloads - and get an *Open tracking* link.
  Store them on items (e.g. while shipping) and scan the parcel later to see what was in it.
- **Workflows** (configurable buttons): Receive, Install, RMA, Ship, Move, Check out/in, Audit
  (what is missing / what does not belong here), Consume. Each can ask extra questions (RMA number,
  tracking number…) and store answers as fields, searchable codes or history notes.
- **Quick scan in Receive**: scan a parcel's tracking label, the shelf and then every device's serial
  number without touching the screen, review the list (a category, type or status per device or for
  many at once) and confirm; the items are created and their labels print in scan order. Repeats,
  devices already in QuickIMS and duplicates from another phone are caught.
- **Scan rules** read device labels: the serial number after `S/N`, the MAC address, the part number,
  GS1 codes, QR codes with several named values - set up with buttons from a scanned sample label.
- **Automatic names** per item type, set up with buttons: e.g. the category's short name and the
  serial number (`AP-2236K0012345`), a fixed prefix, a field, or a value asked when scanning (a lot
  number). *Auto-name* renames one item or many selected items, showing the new names first.
- **"Already scanned"**: scanning the same device twice in one session plays its own sound (on the
  computer, or as beeps on the 1960g) and adds nothing twice.
- **Free mode**: scan anything, see each code once with a counter, known/new, type, category,
  status and location; export CSV or act on the list (move, status, labels, audit).
- **Offline queue**: workflow actions are stored on the device when the server is unreachable and
  sent later; scanning still resolves codes from a local copy. Every action has an id, so a retry
  never applies twice.
- **Labels**: templates in millimeters (QR, Code 128, text with auto-shrink, lines, boxes),
  rendered by the server - any language, no printer fonts needed. BIXOLON SRP-S300 linerless
  printers (40 mm roll) get ESC/POS images with a calibrated position and a cut after each label -
  over the network, USB on the server or USB on your computer (BIXOLON Web Print SDK); ZPL label
  printers get ZPL over TCP 9100 (BIXOLON BPL-Z emulation); other printers print a PDF sized to the
  label. Pre-printed blank labels reserve their codes. A status (e.g. RMA) or a category can have its
  own label template.
- **Import / export:** CSV or XLSX import with column mapping and a test run; CSV export;
  one-click backup (database + files).
- **Single sign-on** with Nextcloud (OIDC app or built-in OAuth2) or any OIDC provider, roles from
  groups, local accounts as fallback. First Setup wizard; all of it editable later in the app.
- Light and dark theme, works on phones (installable as an app).

## Quick start

```bash
git clone <this repository> quickims && cd quickims
```

```bash
docker compose up -d --build
```

```bash
docker compose logs quickims | grep -A1 "setup token"
```

Point a proxy host in Nginx Proxy Manager at `http://127.0.0.1:8000` (see
[docs/deployment.md](docs/deployment.md)), open it over HTTPS and follow the wizard: it asks for the
setup token, creates the administrator, then the Nextcloud address, single sign-on and the label
printer.

Data lives in `./data` (SQLite database, attachments, `secret_key`). Back it up, or use
Administration → Backup.

## Documentation

- [Deployment: Docker, Nginx Proxy Manager, Tailscale](docs/deployment.md)
- [Nextcloud: sign-in and showing QuickIMS inside Nextcloud](docs/nextcloud.md)
- [Scanners: keyboard mode vs. COM port, the Honeywell 1960g in USB Serial mode, camera](docs/scanners.md)
- [Receiving: One by one, Quick scan, scan rules](docs/receiving.md)
- [Automatic names: rules per item type, prefixes, values asked when scanning, Auto-name](docs/naming.md)
- [Labels and printers: BIXOLON SRP-S300 (ESC/POS), ZPL label printers, PDF](docs/printing.md)

## Development

Backend (Python 3.12+):

```bash
cd backend && pip install -r requirements.txt pytest zxing-cpp
```

```bash
DATA_DIR=./data uvicorn app.main:get_app --factory --reload
```

```bash
python -m pytest tests
```

Frontend (Node 22):

```bash
cd frontend && npm ci && npm run dev
```

```bash
node scripts/test-tracking.mjs
```

Honeywell USB Serial tests (no browser, no network): the protocol and device layer (and US spelling
in the app and the docs), the simulated scanner in `e2e/honeywell-sim.js`, and the core against that
simulator through a mock Web Serial port (also the port choice and the open errors):

```bash
node scripts/test-honeywell.mjs
```

```bash
node scripts/test-honeywell-sim.mjs
```

```bash
node scripts/test-honeywell-integration.mjs
```

Label printing in the browser (no network, no printer): the BIXOLON Web Print SDK client against a
fake SDK on 127.0.0.1 (a free port in 8850-8899; `PORTS=9205-9209` picks other ports), with a
Chromium part when Playwright is installed, and the print dialog's rotation notes (also which printer
edits keep a calibration):

```bash
node scripts/test-webprint.mjs
```

```bash
node scripts/test-rollfit.mjs
```

The address checks of First Setup and Administration → System (an https:// name, "different sites"
by the Public Suffix List):

```bash
node scripts/test-site.mjs
```

The sign-in page's helpers (the secret of a sign-in through the window inside Nextcloud, what the frame
says about that window, and `?next=` staying on this site):

```bash
node scripts/test-signin.mjs
```

The field model of names and labels in the browser: the template renderer and the context builders
against the same test vectors as the server's (`backend/tests/data/template_cases.json` and
`context_cases.json`), and the field catalog:

```bash
node scripts/test-fields.mjs
```

Automatic names in the browser (the name preview, values asked when scanning and the "Last:" chip, the
Name field's states, the name-mode vectors shared with the server) and the Escape order of sheets
opened over dialogs:

```bash
node scripts/test-naming.mjs
```

The item form's check of the Items list after a Create whose answer was lost (what it looks up - only
codes that identify one item - what it searches for, and how it compares the items of the type made
since then when the form has no such code):

```bash
node scripts/test-lostcreate.mjs
```

Printing from the browser (`printLabels()` against a fake server and a fake Web Print SDK: the
fallback template, labels left out of a job with `skip_errors`):

```bash
node scripts/test-printing.mjs
```

The label editor's geometry (element boxes as the server computes them, snapping to the grid and to guides,
moving, resizing and nudging on the label, the elements the add buttons insert, Undo):

```bash
node scripts/test-labelgeom.mjs
```

Scan rules (every way a rule finds, checks and cleans up a value), what scanned values become (fields,
codes, the identity values that count as repeats) and the joining of multi-line COM scans:

```bash
node scripts/test-scanrules.mjs
```

Scanning sessions and the "Already scanned" sound: the computer tones, the scanner beeps and the queue
that keeps beep patterns apart:

```bash
node scripts/test-scansession.mjs
```

Quick scan in Receive: the operation queue (the caller's operation ids, discarded operations), the
offline index (reserved codes, codes learned from receive results), `lookupMany()`, the batch logic
(scan classification, devices, Undo, review, the receive operations, resuming) and printing in chunks:

```bash
node scripts/test-quickbatch.mjs
```

Database changes: edit `backend/app/models.py`, then
`alembic -c alembic.ini revision --autogenerate -m "…"` in `backend/`. Migrations run at start-up.
Add columns with plain `op.add_column` (nullable or with a server default) and no database foreign key;
never recreate a table that other tables reference. `PRAGMA foreign_keys` cannot change inside the
transaction `run_migrations` opens.

### End-to-end tests

They drive QuickIMS in Chromium with [Playwright](https://playwright.dev) (once, in `frontend/`:
`npm i --no-save playwright` and `npx playwright install chromium`). They need QuickIMS with its built
web app: the Docker container, or a test server on a new data directory:

```bash
cd frontend && npm run build
```

```bash
cd backend && DATA_DIR=/tmp/quickims-e2e STATIC_DIR=../frontend/dist uvicorn app.main:get_app --factory --port 8000
```

Run the scripts in `frontend/`. The scripts that sign in use `QUICKIMS_USER` (default `admin`) and
`PASS` (default `correct-horse-1`, the administrator the smoke test creates); they ignore `$USER`, which
shells set to your own login name.

Smoke test of an instance that is **not set up yet** (a new data directory, and the server started
without `ADMIN_USERNAME`/`ADMIN_PASSWORD`): First Setup, locations, items, a scanner typing with a
Ukrainian keyboard layout, tracking numbers, the offline queue and Free mode. The setup token is in
the data directory (with Docker: `./data/setup_token`):

```bash
BASE=http://127.0.0.1:8000 TOKEN=$(cat /tmp/quickims-e2e/setup_token) node e2e/smoke.cjs
```

With `QR_VIDEO=<an empty directory>` it also scans a QR code with Chromium's fake camera; that needs
`ffmpeg` and a Python with `segno` (in the backend requirements) as `python3` or in `PYTHON`.

Then, on that instance:

```bash
BASE=http://127.0.0.1:8000 QUICKIMS_USER=admin PASS=correct-horse-1 node e2e/tour.cjs
```

```bash
BASE=http://127.0.0.1:8000 QUICKIMS_USER=admin PASS=correct-horse-1 PRINTER_PORT=8891 node e2e/printer.cjs
```

```bash
BASE=http://127.0.0.1:8000 QUICKIMS_USER=admin PASS=correct-horse-1 node e2e/scanner.cjs
```

```bash
BASE=http://127.0.0.1:8000 QUICKIMS_USER=admin PASS=correct-horse-1 node e2e/proxy-down.cjs
```

```bash
BASE=http://127.0.0.1:8000 QUICKIMS_USER=admin PASS=correct-horse-1 PRINTER_PORT=8896 node e2e/quick-receive.cjs
```

```bash
BASE=http://127.0.0.1:8000 QUICKIMS_USER=admin PASS=correct-horse-1 PRINTER_PORT=8897 node e2e/label-editor.cjs
```

```bash
BASE=http://127.0.0.1:8000 QUICKIMS_USER=admin PASS=correct-horse-1 node e2e/naming.cjs
```

- `tour.cjs` opens every page and runs Receive, Audit, Consume and a CSV import. It names what it adds
  (a location, items, an unreachable printer, which it deletes again) anew on every run, so it can run
  again on the same instance.
- `printer.cjs` runs a fake BIXOLON SRP-S300 on `PRINTER_HOST:PRINTER_PORT` (default
  127.0.0.1:8891, on the machine that runs the server), a stub Web Print SDK on `PRINTER_PORT + 1`
  and expects nothing on `PRINTER_PORT + 2`. At the end it deletes **every printer that points at
  `PRINTER_HOST:PRINTER_PORT`**, also ones it did not create. On an instance that is not set up yet,
  give `TOKEN=<setup token>` as well: it then runs First Setup with the SRP-S300 itself.
- `proxy-down.cjs` checks QuickIMS being down behind a reverse proxy that answers 502 itself: scans
  are looked up on the device and queued, then sent once QuickIMS is back; a reload opens the saved
  app; errors without a JSON detail get readable messages. It imitates the proxy in the browser, or,
  with `DOWN_CMD` and `UP_CMD` (shell commands that stop and start QuickIMS), uses a real one at an
  `https://` `BASE` whose certificate the browser trusts (`CHROME_ARGS` adds Chromium arguments).
- `scanner.cjs` drives the scanner pages with the simulated Honeywell scanner of
  `e2e/honeywell-sim.js`: `SECTIONS=sounds,photo` runs only some sections (the list is in the file's
  header; `ports` covers another serial device allowed before the scanner, `open-error` a port the
  system does not open, `insecure` a plain `http://` address, for which a second Chromium maps
  `inv.test` to a `BASE` on 127.0.0.1, `fixes` texts and controls checked against the User Guide),
  `VARIANT=0` skips the second run with the other reply framing, `SIM_OPTS='{"chunkSize":1}'` passes
  simulator options.
- `quick-receive.cjs` runs Quick scan in Receive from setup to printed labels with COM scans from the
  simulated 1960g (its beeps counted) and a fake SRP-S300 on `PRINTER_HOST:PRINTER_PORT` (default
  127.0.0.1:8896, on the machine that runs the server) that decodes every label: repeats, a device
  already in QuickIMS, a reload, the review, Confirm with labels in scan order, offline and back, two
  browsers confirming the same serial number, a phone (each screen opening at its top; a refused device
  fixed and sent again without the results jumping to their top), and a reload while saving. It names
  what it adds anew on every run and puts back the settings it changes, so it can run again on the same
  instance; `SIM_OPTS` as for `scanner.cjs`, `COLOR_SCHEME=dark` for the dark theme, `SHOTS=<folder>` for
  screenshots.
- `label-editor.cjs` drives the label editor with a mouse and, at phone width, with a finger: dragging
  onto the snap grid and guides, resizing, Undo and Redo, `+ Field`, a preview with an item picked by a
  COM scan of its QuickIMS label, warnings and the question about unsaved changes. Then the RMA status
  gets the RMA 32×40 template, and an RMA change prints that label by itself on a fake SRP-S300 on
  `PRINTER_HOST:PRINTER_PORT` (default 127.0.0.1:8897, on the machine that runs the server); the print
  dialog names the template it chose and why. It puts the template, the RMA status and the RMA workflow
  back and removes what it added (its printer, and the RMA template when it added it), so it can run
  again on the same instance; `SHOTS=<folder>` for screenshots.
- `naming.cjs` sets up an automatic name with a prefix asked when scanning, creates items with it (the
  preview, the `Last:` chip), renames one item and several items with Auto-name, checks on a phone and a
  desktop that a Create whose answer is lost is shown in view, that "Check the Items list" finds the item
  (or not) in place with the form kept - also after Back from the item found - and that the next Create
  asks first (and that a proxy 502 still waits in the queue), checks on a phone that a field's own error
  ("Please check the fields") keeps the view and the focus on that field, and puts the Device type's rule
  back at the end.

`scanner.cjs`, `quick-receive.cjs`, `label-editor.cjs` and `naming.cjs` also run on a new data directory
without the smoke test when the server was started with `ADMIN_USERNAME` and `ADMIN_PASSWORD`: they then
mark First Setup as complete themselves.

The fake SRP-S300 that `quick-receive.cjs` and `label-editor.cjs` use (`e2e/fake-srp.cjs`) tests itself
when run alone (it listens on `PRINTER_PORT`, default 8891):

```bash
PRINTER_PORT=8896 node e2e/fake-srp.cjs
```

Sign-in and First Setup paths that must not be a dead end (an administrator that already exists,
Sign out with "Sign in automatically", the local account during automatic sign-in), on another
instance that is **not set up yet**, opened at an http:// address:

```bash
BASE=http://127.0.0.1:8001 TOKEN=$(cat /tmp/quickims-e2e-2/setup_token) node e2e/signin.cjs
```

QuickIMS inside a frame on another origin, as in Nextcloud's External sites (on a set-up instance; it
serves the framing page on `FRAME_PORT` and allows that origin to embed QuickIMS for the run):

```bash
BASE=http://127.0.0.1:8000 QUICKIMS_USER=admin PASS=correct-horse-1 FRAME_PORT=8895 node e2e/embed.cjs
```

- `embed.cjs` checks that the app starts when the browser denies storage (and shows a notice when
  starting fails anyway), that only a frame is in embedded mode and "Open in new tab" drops
  `?embedded=1`, and that Copy works inside the frame. Single sign-on inside Nextcloud on another
  site (the sign-in window) needs HTTPS and an identity provider; it is not covered here.

## Licenses

Carrier tracking definitions in `backend/app/data/couriers` are from
[jkeen/tracking_number_data](https://github.com/jkeen/tracking_number_data) (MIT).
Icons: [Material Design Icons](https://pictogrammers.com/library/mdi/) (Apache 2.0).
Camera decoding: [barcode-detector](https://github.com/Sec-ant/barcode-detector) /
[zxing-wasm](https://github.com/Sec-ant/zxing-wasm) (MIT, ZXing-C++ Apache 2.0).
