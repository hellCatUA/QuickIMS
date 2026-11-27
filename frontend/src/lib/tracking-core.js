// Carrier tracking-number detection core (pure, no imports) - used by tracking.js and the
// Node test script. Mirrors backend/app/services/tracking.py.
const CARRIER_KEYS = { ups: 'ups', usps: 'usps', fedex: 'fedex', dhl: 'dhl' }
const STRENGTH = {
  ups: 'strong', usps_impb_n: 'strong', usps_impb_c: 'strong', usps_legacy: 'strong', fedex_34: 'strong',
  fedex_astra_32: 'strong', fedex_ground_gsn: 'strong', fedex_ground_96: 'strong', s10: 'strong',
  dhl_express_piece_id: 'medium', dhl_ecommerce: 'weak', dhl_ecommerce_14: 'weak',
}
const RANK = { strong: 0, medium: 1, weak: 2 }
// eslint-disable-next-line no-control-regex
const SEPARATORS = /[\x1c\x1d\x1e\x04]/

function buildFormats(couriers) {
  return couriers.flatMap((courier) =>
  courier.tracking_numbers.map((t) => {
    const rx = Array.isArray(t.regex) ? t.regex.join('') : t.regex
    return {
      courierCode: courier.courier_code,
      courierName: courier.name,
      id: t.id || t.name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, ''),
      name: t.name,
      regex: new RegExp(`^(?:${rx})$`),
      validation: t.validation || {},
      additional: t.additional || [],
      url: t.tracking_url || null,
    }
  }),
  )
}

function mod10(seq, check, { evens_multiplier: em, odds_multiplier: om, reverse } = {}) {
  const chars = reverse ? [...seq].reverse() : [...seq]
  let total = 0
  chars.forEach((c, i) => {
    let x = /\d/.test(c) ? Number(c) : (c.charCodeAt(0) - 3) % 10
    if (om !== undefined && om !== null && i % 2 === 1) x *= Number(om)
    else if (em !== undefined && em !== null && i % 2 === 0) x *= Number(em)
    total += x
  })
  let d = total % 10
  if (d) d = 10 - d
  return String(d) === check
}
const mod7 = (seq, check) => /^\d+$/.test(seq) && BigInt(seq) % 7n === BigInt(check)
function s10check(seq, check, { weightings = [8, 6, 4, 2, 3, 5, 9, 7] } = {}) {
  let total = 0
  ;[...seq].forEach((c, i) => {
    if (i < weightings.length && /\d/.test(c)) total += Number(c) * weightings[i]
  })
  const rem = total % 11
  const d = rem === 1 ? 0 : rem === 0 ? 5 : 11 - rem
  return String(d) === check
}
function sumProduct(seq, check, { weightings = [], modulo1 = 11, modulo2 = 10 } = {}) {
  let total = 0
  ;[...seq].forEach((c, i) => {
    if (i < weightings.length && /\d/.test(c)) total += Number(c) * weightings[i]
  })
  return String((total % modulo1) % modulo2) === check
}
function luhn(seq, check) {
  const digits = [...(seq + check)].filter((c) => /\d/.test(c)).map(Number)
  let total = 0
  digits.reverse().forEach((d, i) => {
    if (i % 2 === 1) {
      d *= 2
      if (d > 9) d -= 9
    }
    total += d
  })
  return total % 10 === 0
}
const CHECKSUMS = { mod10, mod7, s10: s10check, sum_product_with_weightings_and_modulo: sumProduct, luhn }

function lookupMatch(entry, value) {
  if ('matches' in entry) return value === entry.matches
  if ('matches_regex' in entry) return new RegExp(`^(?:${entry.matches_regex})`).test(value)
  return false
}

function matchFormat(fmt, text) {
  const m = fmt.regex.exec(text)
  if (!m) return null
  const groups = {}
  for (const [k, v] of Object.entries(m.groups || {})) if (v !== undefined) groups[k] = v.replace(/\s+/g, '')
  let serial = groups.SerialNumber || ''
  const check = groups.CheckDigit || ''
  const prepend = fmt.validation.serial_number_format?.prepend_if
  if (prepend && new RegExp(`^(?:${prepend.matches_regex})`).test(serial)) serial = prepend.content + serial
  let verified = false
  const cs = fmt.validation.checksum
  if (cs) {
    const fn = CHECKSUMS[cs.name]
    if (!fn || !check || !fn(serial, check, cs)) return null
    verified = true
  }
  const extra = {}
  for (const add of fmt.additional) {
    const value = groups[add.regex_group_name]
    if (value === undefined) continue
    const hit = (add.lookup || []).find((e) => lookupMatch(e, value))
    if (hit) extra[add.name] = hit
  }
  for (const needed of fmt.validation.additional?.exists || []) if (!extra[needed]) return null
  return { groups, extra, verified, cleaned: text.replace(/\s+/g, '') }
}

function trackingNumber(fmt, cleaned, g) {
  const sc = (g.SerialNumber || '') + (g.CheckDigit || '')
  if (fmt.id === 'fedex_34' || fmt.id === 'fedex_ground_gsn') return cleaned.slice(-12)
  if (fmt.id === 'fedex_astra_32') return sc
  if (g.RoutingApplicationId) return sc
  return cleaned
}

function urlFor(fmt, number, groups, templates) {
  let carrier = CARRIER_KEYS[fmt.courierCode]
  if (fmt.courierCode === 's10' && groups.CountryCode === 'US') carrier = 'usps'
  const tpl = carrier ? templates?.[`tracking_url_${carrier}`] : null
  if (tpl) return tpl.replace('{n}', encodeURIComponent(number))
  if (fmt.url) return fmt.url.replace('%s', encodeURIComponent(number)).replace('http://', 'https://')
  if (carrier === 'fedex') return `https://www.fedex.com/fedextrack/?trknbr=${encodeURIComponent(number)}`
  return null
}

function detectWith(FORMATS, raw, templates) {
  if (!raw) return []
  let text = raw.trim()
  if (text.startsWith(']') && text.length > 3) text = text.slice(3)
  const candidates = []
  if (SEPARATORS.test(text) || text.startsWith('[)>')) {
    candidates.push(...text.split(SEPARATORS).map((p) => p.trim()).filter(Boolean))
    candidates.push(text.split(SEPARATORS).join(''))
  } else candidates.push(text)
  const results = []
  const seen = new Set()
  for (let cand of candidates) {
    cand = cand.toUpperCase().slice(0, 200)
    if (cand.length < 8) continue
    for (const fmt of FORMATS) {
      const hit = matchFormat(fmt, cand)
      if (!hit) continue
      const number = trackingNumber(fmt, hit.cleaned, hit.groups)
      const key = `${fmt.courierCode}|${number}`
      if (seen.has(key)) continue
      seen.add(key)
      const courier = hit.extra.Courier || {}
      results.push({
        carrier: CARRIER_KEYS[fmt.courierCode] || (courier.matches === 'US' ? 'usps' : fmt.courierCode),
        carrier_name: courier.courier || fmt.courierName,
        format: fmt.id,
        format_name: fmt.name,
        tracking_number: number,
        service: hit.extra['Service Type']?.name || null,
        verified: hit.verified,
        strength: STRENGTH[fmt.id] || (hit.verified ? 'medium' : 'weak'),
        url: urlFor(fmt, number, hit.groups, templates),
      })
    }
  }
  return results.sort((a, b) => RANK[a.strength] - RANK[b.strength] || Number(b.verified) - Number(a.verified))
}


export function createTrackingDetector(couriers) {
  const formats = buildFormats(couriers)
  return (raw, templates) => detectWith(formats, raw, templates)
}
