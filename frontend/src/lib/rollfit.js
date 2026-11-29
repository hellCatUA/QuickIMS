// How a label template fits the printable width of a BIXOLON SRP (ESC/POS) printer, decided exactly as the
// server does it (backend/app/labels/escpos.py orientation()): Rotate first; a label that is then wider than
// the printable width but fits turned gets one quarter turn more, the one that ends closer to upright
// (clockwise on a tie). So Rotate 0/180 turn a wide label 90° clockwise, and Rotate 90/270 print a label that
// fits as designed upright - never upside down. Also stillCalibrated(): whether an edit keeps the calibration.
// Pure functions, no imports (tested by scripts/test-rollfit.mjs).

const norm = (deg) => (((Number(deg) || 0) % 360) + 360) % 360

/** How far a rotation is from upright: 0, 90 or 180 degrees. */
export const tilt = (deg) => Math.min(norm(deg), 360 - norm(deg))

/** Dots for millimeters at a resolution, rounded like backend render.mm2px. */
export const mmToDots = (mm, dpi = 203) => Math.round((Number(mm) * dpi) / 25.4)

/**
 * Total clockwise rotation in degrees for a label of width x height dots, or null when it does not fit.
 * @param {{rotate?: number, autoRotate?: boolean, printable?: number}} o
 */
export function orientation(width, height, { rotate = 0, autoRotate = true, printable = 256 } = {}) {
  const deg = norm(rotate)
  const [w, h] = deg % 180 ? [height, width] : [width, height]
  if (w <= printable) return deg
  if (autoRotate && h <= printable) {
    const cw = (deg + 90) % 360
    const ccw = (deg + 270) % 360
    return tilt(cw) <= tilt(ccw) ? cw : ccw
  }
  return null
}

/**
 * How a template prints on an ESC/POS printer (null for other printers or without a template):
 *   {fit: 'fits', rotation}      as the printer's Rotate says
 *   {fit: 'turned', rotation}    wider than the printable width, turned a quarter turn to fit
 *   {fit: 'upright', rotation}   fits as designed, but the printer's Rotate (90°/270°) would make it too wide,
 *                                so it prints upright (rotation 0)
 *   {fit: 'too_wide', sideways}  does not fit; sideways: only the printer's Rotate makes it too wide
 * Also: rotate (the printer's setting), printableMm, paperMm.
 */
export function rollLayout(template, printer) {
  if (!template || !printer || !['escpos_tcp', 'escpos_usb', 'escpos_sdk'].includes(printer.kind)) return null
  const o = printer.options || {}
  const dpi = printer.dpi || 203
  const printable = Number(o.print_width_dots) || 256
  const rotate = norm(o.rotate)
  const width = mmToDots(template.width_mm, dpi)
  const height = mmToDots(template.height_mm, dpi)
  const base = { rotate, printableMm: Math.round((printable / (dpi === 203 ? 8 : dpi / 25.4)) * 10) / 10, paperMm: Number(o.paper_mm) || 40 }
  const rotation = orientation(width, height, { rotate, autoRotate: o.auto_rotate !== false, printable })
  if (rotation === null) return { ...base, fit: 'too_wide', rotation: null, sideways: width <= printable }
  if (rotation === rotate) return { ...base, fit: 'fits', rotation }
  return { ...base, fit: width <= printable ? 'upright' : 'turned', rotation }
}

/** 'fits' | 'turned' | 'upright' | 'too_wide' (null for other printers): see rollLayout(). */
export const rollFit = (template, printer) => rollLayout(template, printer)?.fit ?? null

/**
 * Whether an ESC/POS printer is still calibrated after its settings were edited (before: as saved, after: as it
 * will be saved). The calibration wizard measured where the paper lies on the print line, so it holds while the
 * paper width, the print line width and the resolution stay the same. Fine-tuning the offset afterwards (−1 mm /
 * +1 mm or a typed value) or a new printable width keeps it; a new paper width, print line or resolution does not.
 * The settings form also clears after.options.calibrated when it puts the window back to a default position
 * (another paper preset, resolution or connection type), so going back and forth there does not count either.
 */
export function stillCalibrated(before, after) {
  const a = before?.options
  const b = after?.options
  if (!a?.calibrated || !b?.calibrated) return false
  return Number(before.dpi) === Number(after.dpi) && Number(a.paper_mm) === Number(b.paper_mm) && Number(a.head_dots) === Number(b.head_dots)
}
