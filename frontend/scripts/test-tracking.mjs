// node scripts/test-tracking.mjs - checks the JS tracking detector against the dataset samples
// and against the Python implementation's expectations (same JSON files).
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createTrackingDetector } from '../src/lib/tracking-core.js'
import { scanCandidates, identifierVariants, gtinOk } from '../src/lib/codes.js'

const dir = fileURLToPath(new URL('../../backend/app/data/couriers/', import.meta.url))
const couriers = ['ups', 'usps', 'fedex', 'dhl', 's10'].map((c) => JSON.parse(readFileSync(dir + c + '.json', 'utf8')))
const detect = createTrackingDetector(couriers)
let total = 0
const fails = []
for (const c of couriers) {
  for (const t of c.tracking_numbers) {
    const id = t.id || t.name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '')
    for (const v of t.test_numbers?.valid || []) { total++; if (!detect(v).some((r) => r.format === id)) fails.push(['valid', id, v]) }
    for (const v of t.test_numbers?.invalid || []) { total++; if (detect(v).some((r) => r.format === id)) fails.push(['invalid', id, v]) }
  }
}
const checks = [
  [detect('420787459400111206206406260787')[0].tracking_number, '9400111206206406260787'],
  [detect('1001921334250001000300779017972697')[0].tracking_number, '779017972697'],
  [detect('[)>\x1e01\x1d96841706672\x1d840\x1d003\x1d1Z5R89390357567127\x1dUPSN\x1d')[0].tracking_number, '1Z5R89390357567127'],
  [detect('RB123456785US', { tracking_url_usps: 'https://u/{n}' })[0].url, 'https://u/RB123456785US'],
  [identifierVariants('036000291452').join(','), '00036000291452,036000291452'],
  [identifierVariants('aa:bb:cc:dd:ee:0f')[0], 'AABBCCDDEE0F'],
  [scanCandidates(']d2010003600029145221SN-77\x1d10LOT1').values.join(','), '010003600029145221SN-7710LOT1,00036000291452,SN-77'],
  [String(gtinOk('036000291452')), 'true'],
]
for (const [got, want] of checks) if (got !== want) fails.push(['check', want, got])
console.log(`tracking samples: ${total}, failures: ${fails.length}`)
if (fails.length) { console.log(fails); process.exit(1) }
