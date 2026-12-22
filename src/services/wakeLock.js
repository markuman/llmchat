/**
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * Keeps the screen on while an answer is running. A phone that locks itself
 * suspends the page, and the browser holds the only connection to the model.
 *
 * Purely best effort: browsers without the API, a denied request (battery
 * saver) or a hidden page just mean the screen turns off as usual.
 *
 * @param {object} [env] browser objects, injectable for the tests
 * @param {Navigator} [env.navigator] provides wakeLock
 * @param {Document} [env.document] provides visibilityState and its event
 * @return {{acquire: () => void, release: () => void}} wake lock handle
 */
export function createWakeLock({ navigator = globalThis.navigator, document = globalThis.document } = {}) {
	let wanted = false
	let sentinel = null
	let requesting = false

	/** Requests the lock if it is wanted, possible and not held already. */
	async function request() {
		if (!wanted || requesting || sentinel || !navigator?.wakeLock || document.visibilityState !== 'visible') {
			return
		}

		requesting = true
		try {
			const lock = await navigator.wakeLock.request('screen')
			if (wanted) {
				sentinel = lock
				// the browser drops the lock itself when the page is hidden
				lock.addEventListener('release', () => {
					if (sentinel === lock) {
						sentinel = null
					}
				})
			} else {
				// the answer was finished before the lock arrived
				await lock.release()
			}
		} catch {
			// denied, nothing to do about it
		} finally {
			requesting = false
		}
	}

	return {
		acquire() {
			if (wanted) {
				return
			}
			wanted = true
			document.addEventListener('visibilitychange', request)
			request()
		},

		release() {
			wanted = false
			document.removeEventListener('visibilitychange', request)
			const lock = sentinel
			sentinel = null
			lock?.release().catch(() => {})
		},
	}
}
