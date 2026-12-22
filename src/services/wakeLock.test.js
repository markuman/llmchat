/** Run: node --test src/services/wakeLock.test.js */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createWakeLock } from './wakeLock.js'

const flush = () => new Promise((resolve) => setImmediate(resolve))

/** @return {object} fake browser objects plus everything they recorded */
function fakeBrowser() {
	const document = new EventTarget()
	document.visibilityState = 'visible'
	const locks = []
	const browser = {
		document,
		locks,
		gate: null,
		error: null,
		held: () => locks.filter((lock) => !lock.released).length,
		show(state) {
			document.visibilityState = state
			if (state === 'hidden') {
				// what a real browser does on its own
				locks.filter((lock) => !lock.released).forEach((lock) => lock.release())
			}
			document.dispatchEvent(new Event('visibilitychange'))
		},
	}
	browser.navigator = {
		wakeLock: {
			async request(type) {
				assert.equal(type, 'screen')
				await browser.gate
				if (browser.error) {
					throw browser.error
				}
				const lock = new EventTarget()
				lock.released = false
				lock.release = async () => {
					lock.released = true
					lock.dispatchEvent(new Event('release'))
				}
				locks.push(lock)
				return lock
			},
		},
	}
	return browser
}

test('lock is held from acquire to release', async () => {
	const browser = fakeBrowser()
	const wakeLock = createWakeLock(browser)
	wakeLock.acquire()
	wakeLock.acquire()
	await flush()
	assert.equal(browser.locks.length, 1)
	assert.equal(browser.held(), 1)
	wakeLock.release()
	assert.equal(browser.held(), 0)
})

test('lock comes back with the page, but only while it is wanted', async () => {
	const browser = fakeBrowser()
	const wakeLock = createWakeLock(browser)
	wakeLock.acquire()
	await flush()
	browser.show('hidden')
	await flush()
	assert.equal(browser.held(), 0)
	browser.show('visible')
	await flush()
	assert.equal(browser.held(), 1)

	wakeLock.release()
	browser.show('hidden')
	browser.show('visible')
	await flush()
	assert.equal(browser.held(), 0)
	assert.equal(browser.locks.length, 2)
})

test('a lock that arrives after the release is given back', async () => {
	const browser = fakeBrowser()
	let open
	browser.gate = new Promise((resolve) => {
		open = resolve
	})
	const wakeLock = createWakeLock(browser)
	wakeLock.acquire()
	wakeLock.release()
	open()
	await flush()
	assert.equal(browser.locks.length, 1)
	assert.equal(browser.held(), 0)
})

test('missing api and denied requests are ignored', async () => {
	const browser = fakeBrowser()
	const without = createWakeLock({ navigator: {}, document: browser.document })
	without.acquire()
	without.release()

	browser.error = new DOMException('denied', 'NotAllowedError')
	const denied = createWakeLock(browser)
	denied.acquire()
	await flush()
	denied.release()
	assert.equal(browser.locks.length, 0)
})
