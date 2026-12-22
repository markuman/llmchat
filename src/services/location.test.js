/** Run: node --test src/services/location.test.js */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { getPosition } from './location.js'

const TIMESTAMP = Date.UTC(2026, 11, 22, 4, 20)

/**
 * @param {object} coords what the device measured
 * @return {object} fake geolocation that records its options
 */
function locatedAt(coords) {
	return {
		getCurrentPosition(success, error, options) {
			this.options = options
			success({ coords, timestamp: TIMESTAMP })
		},
	}
}

test('position is rounded and leaves out what was not measured', async () => {
	const geolocation = locatedAt({ latitude: 52.5200066, longitude: 13.4049540, accuracy: 23.7, altitude: null, heading: NaN, speed: null })
	const position = await getPosition({ geolocation })
	assert.deepEqual(JSON.parse(JSON.stringify(position)), {
		latitude: 52.52001,
		longitude: 13.40495,
		accuracy_m: 24,
		measured_at: '2026-12-22T04:20:00.000Z',
	})
	assert.equal(geolocation.options.enableHighAccuracy, false)
	assert.ok(geolocation.options.timeout > 0)
})

test('precise asks for a fresh fix', async () => {
	const geolocation = locatedAt({ latitude: 0, longitude: 0, accuracy: 4, altitude: 12.4, heading: 271.6, speed: 3.14 })
	const position = await getPosition({ precise: true, geolocation })
	assert.equal(position.latitude, 0)
	assert.equal(position.altitude_m, 12)
	assert.equal(position.heading_deg, 272)
	assert.equal(position.speed_m_s, 3.1)
	assert.equal(geolocation.options.enableHighAccuracy, true)
	assert.equal(geolocation.options.maximumAge, 0)
})

test('browser errors are told apart', async () => {
	for (const [code, reason] of [[1, 'denied'], [2, 'unavailable'], [3, 'timeout']]) {
		const geolocation = { getCurrentPosition: (success, error) => error({ code }) }
		await assert.rejects(getPosition({ geolocation }), { name: 'LocationError', reason })
	}
	await assert.rejects(getPosition({ geolocation: null }), { reason: 'unsupported' })
})

test('stop does not wait for an open permission dialog', async () => {
	const controller = new AbortController()
	const waiting = getPosition({ signal: controller.signal, geolocation: { getCurrentPosition() {} } })
	controller.abort()
	await assert.rejects(waiting, { name: 'AbortError' })
	await assert.rejects(getPosition({ signal: controller.signal, geolocation: { getCurrentPosition: () => assert.fail('asked after stop') } }), { name: 'AbortError' })
})
