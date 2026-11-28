// Carrier tracking-number detection, offline. Uses the same vendored definitions as the
// backend (jkeen/tracking_number_data, MIT licence).
import ups from '@couriers/ups.json'
import usps from '@couriers/usps.json'
import fedex from '@couriers/fedex.json'
import dhl from '@couriers/dhl.json'
import s10 from '@couriers/s10.json'
import { createTrackingDetector } from './tracking-core'
import { store } from './store'

const detect = createTrackingDetector([ups, usps, fedex, dhl, s10])

export function detectTracking(raw) {
  return detect(raw, store.config)
}

export const CARRIER_LABEL = { ups: 'UPS', usps: 'USPS', fedex: 'FedEx', dhl: 'DHL' }
