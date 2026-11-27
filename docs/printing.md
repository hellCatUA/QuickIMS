# Labels and printers

## How labels are made

Templates are edited in Administration → Label templates: size in millimetres and a list of
elements - QR code, Code 128, text (wraps, shrinks to fit, ellipsis), lines and boxes.
Placeholders: `{{code}}`, `{{name}}`, `{{type}}`, `{{category}}`, `{{status}}`,
`{{location_path}}`, `{{f.<field>}}`, `{{ident.serial}}`, `{{date}}`, `{{org}}`… The QR code
encodes the item's or location's **QuickIMS code** (not a URL).

QuickIMS draws each label itself at the printer's resolution (203 or 300 dpi) with DejaVu fonts,
so Cyrillic and other scripts print correctly and no printer-resident fonts are needed. The live
preview in the template editor is the same image the printer receives.

Starter templates: *Item 50×25*, *Location 50×25*, *Blank QR 50×25*, *Small 30×20*. Adjust the
size to your label roll.

## BIXOLON over the network (recommended)

Administration → Printers → *Network (ZPL, port 9100)*: IP address, port 9100, 203/300 dpi, media
(gap / black mark / continuous). *Check* tests the TCP connection; *Test print* prints a sample.
Each device chooses its default printer under *This device*.

QuickIMS sends ZPL II: one `^GFA` bitmap per label, `^PW`/`^LL` from the template size, `^PQ` for
copies, optional `^MN` (media), `^MT` (direct/transfer), `^PR` (speed) and `~SD` (darkness).

- BIXOLON's spec pages list ZPL II emulation ("BPL-Z") for the XD3-40, XD5-40, XL5-40, XT5-40 and
  SLP-DX220; their network manuals for XD5-40d/t, XL5-40CT and XT5-40 list raw printing on TCP
  port 9100. I could not find a current spec page for the SLP-DX420. If your model only speaks
  SLCS, use PDF printing (below) or tell us the model.
- Make sure the printer's emulation is set to ZPL / BPL-Z (or auto-detect) in its configuration.
- If labels are offset, use *Shift X/Y* (in dots) or *Rotate* in the printer settings.

## USB printers and other printers: PDF

Choose *PDF in the browser*: QuickIMS creates a PDF whose page size equals the label size. Print it
with the printer driver at **100 % / actual size** with the driver's label size set to the same
dimensions.

## Pre-printed labels

Labels → *Pre-printed QR labels*: print a stack of labels with new codes (prefix and numbering
taken from an item or location type). The codes are reserved. Stick one on the item or box and scan
it while receiving (or on the *Scan* page → *New item / New location with this code*).

## Sources

- BIXOLON Europe product pages, e.g. https://bixoloneu.com/product/xd5-40-serie/
- BIXOLON network manuals: https://www.bixolon.com/_upload/manual/Manual_XD_XL_Series_Network_Connection_ENG_V2.01%5B0%5D.pdf
