/**
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/** Starts once the browser has permission, not while its dialog is open. */
const TIMEOUT_MS = 20000

/** A position this old is still "current" and saves a second fix. */
const MAX_AGE_MS = 60000

/**
 * Why there is no position. `reason` is for the UI, the message for the model
 * — hence not translated, like every other tool result.
 */
export class LocationError extends Error {
	/**
	 * @param {'unsupported'|'denied'|'unavailable'|'timeout'} reason machine-readable cause
	 * @param {string} message explanation for the model
	 */
	constructor(reason, message) {
		super(message)
		this.name = 'LocationError'
		this.reason = reason
	}
}

/**
 * @param {GeolocationPositionError} error what the browser reported
 * @return {LocationError} the same, classified
 */
function toLocationError(error) {
	switch (error?.code) {
		case 1:
			return new LocationError('denied', 'the user or the browser does not allow access to the position')
		case 3:
			return new LocationError('timeout', 'the device did not find its position in time')
		default:
			return new LocationError('unavailable', 'the device cannot determine its position right now')
	}
}

/**
 * @param {number|null|undefined} value measured value
 * @param {number} digits decimals to keep
 * @return {number|undefined} rounded value, undefined (left out of the JSON) if not measured
 */
function round(value, digits) {
	return Number.isFinite(value) ? Number(value.toFixed(digits)) : undefined
}

/**
 * Asks the browser for the position. The first call per site opens the
 * browser's own permission dialog.
 *
 * @param {object} [options] request options
 * @param {boolean} [options.precise] use GPS where there is one; slower
 * @param {AbortSignal} [options.signal] stops waiting, also for the dialog
 * @param {Geolocation} [options.geolocation] injectable for the tests
 * @return {Promise<object>} plain position, unmeasured values left out
 */
export function getPosition({ precise = false, signal, geolocation = globalThis.navigator?.geolocation } = {}) {
	return new Promise((resolve, reject) => {
		if (!geolocation) {
			reject(new LocationError('unsupported', 'this browser offers no position, it needs https'))
			return
		}

		const onAbort = () => reject(new DOMException('aborted', 'AbortError'))
		if (signal?.aborted) {
			onAbort()
			return
		}
		signal?.addEventListener('abort', onAbort, { once: true })
		const done = (settle, value) => {
			signal?.removeEventListener('abort', onAbort)
			settle(value)
		}

		geolocation.getCurrentPosition(
			({ coords, timestamp }) => done(resolve, {
				// five decimals are about one metre
				latitude: round(coords.latitude, 5),
				longitude: round(coords.longitude, 5),
				accuracy_m: round(coords.accuracy, 0),
				altitude_m: round(coords.altitude, 0),
				heading_deg: round(coords.heading, 0),
				speed_m_s: round(coords.speed, 1),
				measured_at: new Date(timestamp).toISOString(),
			}),
			(error) => done(reject, toLocationError(error)),
			{ enableHighAccuracy: precise, timeout: TIMEOUT_MS, maximumAge: precise ? 0 : MAX_AGE_MS },
		)
	})
}
